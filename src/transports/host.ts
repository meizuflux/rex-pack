import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, uptime } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { callControl, RejectedOperation, recordedSocketIdentity, socketIdentity, UnknownDelivery, type ControlOperation } from "../host/control.ts";
import { readEvents } from "../host/eventlog.ts";
import {
  claimedEpochs, eventsForEpoch, hostAlive, hostDirectory, hostLiveness, readHostLease, reapGroup, snapshot, snapshotPath, validateState,
  within, writeFileAtomic, type ProcessIdentity,
} from "../host/hoststate.ts";
import {
  HostSpec, PANE_SHUTDOWN_CODE, PendingRequest, SHUTDOWN_CODE, type InterruptionReason, type LogEvent,
} from "../host/protocol.ts";
import { chainForRootTurn } from "../host/retry.ts";
import { renderEvents } from "../host/render.ts";
import { transportFailure, type Decision, type Failure } from "../host/session.ts";
import { providers } from "../providers/index.ts";
import { paneState, type Rex } from "../rex.ts";
import { saveScreen } from "../jobfiles.ts";
import type { Job } from "../store.ts";
import type { LaunchOutcome, LaunchSpec, Transport, TurnOutcome } from "../transport.ts";
import { hasProjectHooks, recordsFolderTrust } from "../trust.ts";
import { resolveCommand } from "../workers.ts";

type AcceptedEvent = Extract<LogEvent, { type: "turn.accepted" }>;
type WaitingEvent = Extract<LogEvent, { type: "turn.waiting" }>;
/** Whether the host is running. Only "dead" is proof; "unknown" means it could not be checked. */
export type Liveness = "alive" | "dead" | "unknown";
const UNCONFIRMED = "host liveness could not be confirmed";
const Acceptance = z.object({ turn: z.int().positive(), sentAt: z.number(), steered: z.literal(true).exactOptional() });

/**
 * The longest one send may take across its attempts. The pane lock is held for the whole send and a
 * lock older than 30 s counts as abandoned, so this stays well under that. The host answers a
 * steer within its own 15 s deadline.
 */
export const SEND_BUDGET_MS = 20_000;

interface HostOptions {
  cliDecisions?: (provider: HostSpec["provider"]) => boolean;
  sendBudgetMs?: number;
}

function requestsFrom(events: LogEvent[]): PendingRequest[] {
  const pending = new Map<string, PendingRequest>();
  for (const event of events) {
    if (event.type === "request.opened") pending.set(event.request.id, event.request);
    else if (event.type === "request.resolved") pending.delete(event.id);
  }
  return [...pending.values()];
}

function acceptance(event: AcceptedEvent): z.infer<typeof Acceptance> {
  return { turn: event.turn, sentAt: Date.parse(event.at) };
}

/**
 * A wait outcome plus the host epoch it was observed under, to fence the job row update. An
 * interrupted turn says why (`interruptionReason`), and `heldForInspection` marks an outcome
 * rex-pack could not determine, which nothing resumes or closes by itself.
 */
export type HostTurnOutcome = TurnOutcome & { epoch?: number; interruptionReason?: InterruptionReason; heldForInspection?: true };

/** What a replacement host resumes: the decision from evaluateResume, as the host spec carries it. */
export type ResumePlan = NonNullable<HostSpec["resume"]>;

export type ResumeOutcome =
  | { ok: true; block: string; epoch: number }
  | {
    ok: false; block: string | null; epoch: number | null; status: "error" | "launching";
    /** The takeover must wait for a person: the earlier provider may still run, or the new one refused the session. */
    held: boolean; detail: string; failure?: Failure;
  };

/** The command line that runs a host from `specFile`. */
function hostArgs(specFile: string): string[] {
  const hostMain = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../host/main.ts" : "../host/main.js", import.meta.url));
  const args = [...(hostMain.endsWith(".ts") ? ["--experimental-strip-types"] : []), hostMain, "--spec", specFile];
  if (process.env.REX_PACK_FAKE_PROVIDER) args.push("--fake", realpathSync(process.env.REX_PACK_FAKE_PROVIDER));
  return args;
}

/** Where and how to open a replacement host's pane. */
export interface ResumeOpen {
  anchor: string;
  split: "right" | "below";
  opened: (block: string, epoch: number) => void;
  timeoutMs?: number;
  /** An absolute deadline (ms since the epoch) shared with the caller's wait; wins over timeoutMs. */
  deadline?: number;
  /** Stop waiting for readiness when this aborts; the replacement keeps starting by itself. */
  signal?: AbortSignal;
}

/** Interruptions that came from the host or provider going away, which rex-pack may resume. */
const CRASHES: ReadonlySet<string> = new Set(["host_stopped", "provider_exited", "machine_restarted"]);

/**
 * Why a host proven dead stopped: the machine restarted since it started, or it stopped by itself.
 * A start time that can't be read says nothing about a restart.
 */
export function deadHostReason(host: ProcessIdentity): InterruptionReason {
  const started = Date.parse(host.startedAt.trim().replace(/\s+/g, " "));
  const bootedAt = Date.now() - uptime() * 1000;
  return Number.isFinite(started) && started < bootedAt ? "machine_restarted" : "host_stopped";
}

/**
 * One host epoch's view of the log. `all` is the whole log, for lookups keyed by turn number,
 * command ID or request ID, which stay unique across epochs. Everything about the host process
 * (its start, socket, provider group, readiness, exit, open requests) comes from `scoped` only.
 */
interface EpochView {
  epoch: number;
  all: LogEvent[];
  scoped: LogEvent[];
}

/** The events of the epoch that holds `index`: from its host.started up to the next one. */
function segmentAt(events: LogEvent[], index: number): LogEvent[] {
  let start = 0;
  for (let i = index; i >= 0; i--) {
    if (events[i]?.type === "host.started") { start = i; break; }
  }
  let end = events.length;
  for (let i = index + 1; i < events.length; i++) {
    if (events[i]?.type === "host.started") { end = i; break; }
  }
  return events.slice(start, end);
}

/**
 * Where the pinned turn's continuation chain stands: its newest turn, and the wait that turn is in,
 * if any. A turn the host retried or resumed by itself belongs to the chain of the turn it
 * continues; a follow-up the caller or pane sent never does.
 */
export function chainState(events: LogEvent[], pinned: number): { turn: number; waiting?: WaitingEvent } {
  const accepted = events.find((event): event is AcceptedEvent => event.type === "turn.accepted" && event.turn === pinned);
  const chain = chainForRootTurn(events, accepted?.rootTurn ?? pinned);
  const turn = Math.max(pinned, ...chain);
  // A wait settles the turn only until the turn ends (a refused wakeup or a stop) or a continuation starts.
  let waiting: WaitingEvent | undefined;
  for (const event of events) {
    if (event.type === "turn.waiting" && event.turn === turn) waiting = event;
    else if (event.type === "turn.ended" && event.turn === turn) waiting = undefined;
  }
  return { turn, ...(waiting ? { waiting } : {}) };
}

/** Sleep up to `ms`, waking early when `signal` aborts. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.resolve();
  return sleep(ms, undefined, { signal }).catch(() => undefined);
}

/** A send whose earlier attempt may have reached an epoch that a newer one has since replaced. */
class EpochChanged extends UnknownDelivery {}

export class HostTransport implements Transport {
  readonly name = "host";

  private readonly rex: Rex;
  private readonly stateDir: string;
  private readonly options: HostOptions;

  constructor(rex: Rex, stateDir: string, options: HostOptions = {}) {
    this.rex = rex;
    this.stateDir = stateDir;
    this.options = options;
  }

  private directory(job: Pick<Job, "id">): string {
    return hostDirectory(this.stateDir, job.id);
  }

  /**
   * The job's log. A malformed final frame is skipped: only a crashed writer leaves one, and the next
   * epoch repairs it, so `resume` and `recover` must be able to read past it to start that epoch. A
   * bad frame before the last still throws.
   */
  events(job: Pick<Job, "id">): LogEvent[] {
    return readEvents(this.directory(job), { tolerateTornTail: true });
  }

  /**
   * The host epoch that owns the job now: the published lease, else the newest host.started, else 1.
   * A lease may name an epoch whose host.started is not logged yet; its view is then empty.
   */
  observedEpoch(job: Pick<Job, "id">, events = this.events(job)): number {
    let lease: number | undefined;
    try {
      lease = readHostLease(this.directory(job))?.epoch;
    } catch {
      // An unreadable lease: fall back to the log.
    }
    if (lease !== undefined) return lease;
    const started = events.findLast((event) => event.type === "host.started");
    return started?.type === "host.started" ? started.epoch : 1;
  }

  private view(job: Pick<Job, "id">, all = this.events(job)): EpochView {
    const epoch = this.observedEpoch(job, all);
    return { epoch, all, scoped: eventsForEpoch(all, epoch) };
  }

  /**
   * The process that holds `view`'s epoch: its logged host.started, else the published lease when
   * it names that epoch. A host publishes its lease before it logs its start, so a host that died
   * in between is still identified (and can be proven dead).
   */
  hostIdentity(job: Pick<Job, "id">, view: EpochView = this.view(job)): ProcessIdentity | undefined {
    const started = view.scoped.find((event) => event.type === "host.started");
    if (started?.type === "host.started") return started;
    try {
      const lease = readHostLease(this.directory(job));
      if (lease?.epoch === view.epoch) return lease;
    } catch {
      // An unreadable lease identifies nobody.
    }
    return undefined;
  }

  /** Whether a newer epoch than `epoch` has claimed the job since it was observed. */
  private superseded(job: Pick<Job, "id">, epoch: number): boolean {
    try {
      const current = readHostLease(this.directory(job))?.epoch;
      return current !== undefined && current !== epoch;
    } catch {
      return true;
    }
  }

  acceptedCommand(job: Pick<Job, "id">, commandId: string): AcceptedEvent | undefined {
    return this.events(job).find((event): event is AcceptedEvent =>
      event.type === "turn.accepted" && event.commandId === commandId);
  }

  /**
   * What the log says about a send, read once: the turn it started, or the running turn it was added
   * to (with that turn's original sentAt). Undefined if the log has no record of the command.
   */
  receipt(job: Pick<Job, "id">, commandId: string): z.infer<typeof Acceptance> | undefined {
    const events = this.events(job);
    const accepted = events.find((event): event is AcceptedEvent =>
      event.type === "turn.accepted" && event.commandId === commandId);
    if (accepted) return acceptance(accepted);
    const steered = events.find((event) => event.type === "turn.steered" && event.commandId === commandId);
    if (steered?.type !== "turn.steered") return;
    const original = events.find((event): event is AcceptedEvent => event.type === "turn.accepted" && event.turn === steered.turn);
    return original ? { ...acceptance(original), steered: true } : undefined;
  }

  hostExited(job: Pick<Job, "id">): boolean {
    const host = this.hostIdentity(job);
    return host !== undefined && !hostAlive(host);
  }

  transcript(job: Pick<Job, "id">): string {
    return renderEvents(this.events(job));
  }

  reportPath(job: Pick<Job, "id">, turn: number): string {
    if (!Number.isSafeInteger(turn) || turn < 1) throw new Error("invalid turn number");
    return snapshotPath(this.directory(job), turn);
  }

  report(job: Job): string | null {
    if (job.turn === null) return null;
    let text: string;
    try {
      text = readFileSync(this.reportPath(job, job.turn), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return null;
    }
    const all = this.events(job);
    const ended = endOf(all, job.turn);
    const startedAt = all.findIndex((event) => event.type === "turn.started" && event.turn === job.turn);
    const started = all[startedAt];
    // The model and readiness of the epoch that ran the turn, never another epoch's.
    const events = startedAt >= 0 ? segmentAt(all, startedAt) : this.view(job, all).scoped;
    const turnModel = events.findLast((event) => event.type === "model" && started?.type === "turn.started"
      && event.nativeTurnId === started.nativeTurnId);
    const ready = events.find((event) => event.type === "session.ready");
    const model = ended?.model
      || (turnModel?.type === "model" && turnModel.model) || ready?.model || "unknown";
    const body = text.replace(/^\uFEFF?Model:[^\r\n]*(?:\r?\n(?:[ \t]*\r?\n)?|$)/, "");
    const speedLine = !ended ? "" : ended.speed
      ? `\nSpeed: ${ended.speed}${ended.speed_note ? ` (${ended.speed_note})` : ""}`
      : ended.speed_note ? `\nSpeed: unverified (${ended.speed_note})` : "";
    return `Model: ${model}${job.effort ? `\nEffort: ${job.effort}` : ""}${speedLine}\n\n${body}`;
  }

  private async call(job: Job, op: ControlOperation, view = this.view(job), timeoutMs = 2000): Promise<unknown> {
    const started = view.scoped.find((event) => event.type === "host.started");
    if (!started) throw new Error("host has not started");
    const hostDir = this.directory(job);
    return callControl(hostDir, started.socketPath ?? join(hostDir, "host.sock"), op, timeoutMs);
  }

  async launch(job: Job, { worker, anchor, split, opened, trust, trustHooks, inParentFolder, timeoutMs }: LaunchSpec): Promise<LaunchOutcome> {
    let block: string | null = null;
    try {
      const provider = worker.adapter.structured;
      if (!provider) throw new Error(`${worker.adapter.label} has no structured transport`);
      const { configVariable, configDirectory, folderTrust } = providers[provider];
      const workdir = realpathSync(job.workdir);
      const configDir = configVariable ? process.env[configVariable] : undefined;
      const configDirEnv = configDir ? resolve(configDir) : configDir ?? null;
      const configHome = resolve(configDirEnv || join(homedir(), configDirectory));
      // An agent with no folder-trust prompt has no saved trust to defer to; its code-bearing
      // project settings are still gated below.
      const folder = folderTrust === "none"
        || trust || recordsFolderTrust(provider, configHome, workdir, configDirEnv, { inParentFolder: !!inParentFolder });
      if (!folder) return { ok: false, block, status: "blocked", detail: `folder is untrusted: ${worker.adapter.label} has no saved trust for ${workdir} or its repository. If you made this folder for the task or it is the user's project, launch again with --trust` };
      const hooks = trustHooks || !hasProjectHooks(provider, workdir, configHome);
      if (!hooks) return { ok: false, block, status: "blocked", detail: "project hooks need approval; launch with --trust-hooks" };
      const command = resolveCommand(worker.command);
      if (!command) {
        const detail = `${worker.command} is not installed or executable`;
        return { ok: false, block, status: "error", detail, failure: { class: "not_installed", message: detail, code: null, retryable: false } };
      }
      const stateDir = realpathSync(this.stateDir);
      const hostDir = hostDirectory(stateDir, job.id);
      const spec = HostSpec.parse({
        version: 1, jobId: job.id, stateDir, hostDir, workdir, jobDir: realpathSync(job.job_dir),
        provider, command, model: worker.model, effort: worker.effort, approvals: worker.approvals,
        ...(worker.speed !== null ? { speed: worker.speed } : {}),
        trust: {
          folder, hooks,
          reason: folderTrust === "none" ? `${worker.adapter.label} does not prompt for folder trust`
            : trust ? "explicit folder trust or rex-pack worktree" : "saved folder trust",
        },
        configHome, configDirEnv, cliDecisions: this.options.cliDecisions?.(provider) ?? providers[provider].cliDecisions,
        ...(worker.name ? { worker: worker.name } : {}),
        ...(job.label && job.label !== job.id ? { label: job.label } : {}),
        ...(job.branch ? { branch: job.branch } : {}),
        ...(job.parent_job_id ? { parentJobId: job.parent_job_id } : {}),
        retry: worker.retry,
        epoch: 1,
      });
      mkdirSync(join(stateDir, "hosts"), { recursive: true, mode: 0o700 });
      mkdirSync(hostDir, { mode: 0o700 });
      validateState(spec);
      const file = join(hostDir, "spec.json");
      writeFileSync(file, JSON.stringify(spec) + "\n", { mode: 0o600, flag: "wx" });
      writeFileSync(join(hostDir, "token"), randomBytes(32).toString("hex") + "\n", { mode: 0o600, flag: "wx" });

      block = await this.rex.open({ dir: workdir, label: job.label, command: process.execPath, args: hostArgs(file), anchor, split });
      opened(block);
      const start = Date.now();
      const deadline = start + (timeoutMs ?? 90_000);
      for (;;) {
        const events = eventsForEpoch(this.events(job), 1);
        const failed = events.find((event) => event.type === "session.failed");
        if (failed) {
          await saveScreen(this.rex, job, block);
          return { ok: false, block, status: "error", detail: failed.failure.message, failure: failed.failure };
        }
        const host = events.find((event) => event.type === "host.started");
        const ready = events.find((event) => event.type === "session.ready");
        if (ready && !events.some((event) => event.type === "session.exited")) {
          const warnings = ready.effective.warnings;
          const detail = [worker.launchDetail, ...(Array.isArray(warnings) ? warnings.filter((w) => typeof w === "string") : [])]
            .filter(Boolean).join("; ");
          return detail ? { ok: true, block, detail } : { ok: true, block };
        }
        const now = Date.now();
        const gone = (await this.rex.alive(block)) === false || (host !== undefined && hostLiveness(host) === "dead");
        if (gone) throw new Error("host failed to start");
        if ((!host && now - start >= 30_000) || now >= deadline) {
          // No proof the host died, and the brief was never sent: keep the launch observable.
          await saveScreen(this.rex, job, block);
          const waited = host ? "host session readiness timed out" : "host did not start in time";
          return { ok: false, block, status: "launching", detail: `${waited}; the prompt was not sent; look at the pane` };
        }
        await sleep(Math.min(100, deadline - now));
      }
    } catch (error) {
      await saveScreen(this.rex, job, block);
      const detail = (error as Error).message;
      return { ok: false, block, status: "error", detail, failure: transportFailure(detail) };
    }
  }

  /**
   * Replace the job's dead host with a new epoch that resumes `plan`'s turn, in a new pane. Refused
   * unless the current host is proven dead and its provider group proven gone (a group that can't be
   * reaped holds the takeover: the old provider could still be working in the folder). The spec is
   * rewritten atomically with the new epoch and plan; the new host claims the epoch itself. Returns
   * once the new epoch has started and its provider is ready; reconciliation continues in the host.
   */
  async resume(job: Job, plan: ResumePlan, { anchor, split, opened, timeoutMs, deadline: until, signal }: ResumeOpen): Promise<ResumeOutcome> {
    const hostDir = this.directory(job);
    const refuse = (detail: string, held = false): ResumeOutcome => ({ ok: false, block: null, epoch: null, status: "error", held, detail });
    const view = this.view(job);
    const host = this.hostIdentity(job, view);
    if (!host) return refuse("the earlier host never recorded its start, so it can't be proven stopped");
    const liveness = hostLiveness(host);
    if (liveness !== "dead") {
      return refuse(liveness === "alive" ? "the earlier host is still running" : "the earlier host could not be proven stopped");
    }
    if (providerExitUnconfirmed(view.scoped)) return refuse("the earlier provider process could not be confirmed exited", true);
    const group = view.scoped.findLast((event) => event.type === "provider.spawned");
    if (group?.type === "provider.spawned" && !groupGone(group.pgid)) {
      // Recheck the lease right before reaping: a newer epoch's group is never this caller's to stop.
      if (this.superseded(job, view.epoch)) return refuse("a newer host epoch took over");
      if (!(await reapGroup(group))) return refuse(`the earlier provider process group ${group.pgid} is still running`, true);
    }
    if (this.superseded(job, view.epoch)) return refuse("a newer host epoch took over");
    const file = join(hostDir, "spec.json");
    const previous = HostSpec.parse(JSON.parse(readFileSync(file, "utf8")));
    const epoch = Math.max(view.epoch, ...claimedEpochs(hostDir)) + 1;
    const spec = HostSpec.parse({ ...previous, epoch, resume: plan, ...(job.parent_job_id ? { parentJobId: job.parent_job_id } : {}) });
    validateState(spec);
    writeFileAtomic(file, JSON.stringify(spec) + "\n", 0o600);
    let block: string | null = null;
    try {
      block = await this.rex.open({ dir: spec.workdir, label: job.label, command: process.execPath, args: hostArgs(file), anchor, split });
      opened(block, epoch);
      const start = Date.now();
      const deadline = until ?? start + (timeoutMs ?? 90_000);
      for (;;) {
        const events = eventsForEpoch(this.events(job), epoch);
        const failed = events.find((event) => event.type === "session.failed");
        if (failed) {
          await saveScreen(this.rex, job, block);
          return { ok: false, block, epoch, status: "error", held: true, detail: failed.failure.message, failure: failed.failure };
        }
        const started = events.find((event) => event.type === "host.started");
        if (started && events.some((event) => event.type === "session.ready")) return { ok: true, block, epoch };
        const now = Date.now();
        if ((await this.rex.alive(block)) === false || (started !== undefined && hostLiveness(started) === "dead")) {
          throw new Error(`replacement host epoch ${epoch} failed to start`);
        }
        if (signal?.aborted) {
          return { ok: false, block, epoch, status: "launching", held: false, detail: "stopped waiting for the replacement host to start; look at the pane" };
        }
        if ((!started && now - start >= 30_000) || now >= deadline) {
          const waited = started ? "replacement host readiness timed out" : "replacement host did not start in time";
          return { ok: false, block, epoch, status: "launching", held: false, detail: `${waited}; look at the pane` };
        }
        await pause(Math.max(0, Math.min(100, deadline - now)), signal);
      }
    } catch (error) {
      if (block) await saveScreen(this.rex, job, block);
      const detail = (error as Error).message;
      return { ok: false, block, epoch, status: "error", held: false, detail, failure: transportFailure(detail) };
    }
  }

  async send(job: Job, text: string, commandId: string, { steer = false }: { steer?: boolean } = {}): Promise<z.infer<typeof Acceptance>> {
    const existing = this.receipt(job, commandId);
    if (existing) return existing;
    const budget = this.options.sendBudgetMs ?? SEND_BUDGET_MS;
    const end = Date.now() + budget;
    const asked = steer;
    // Set once a request may have reached the host without an answer coming back.
    let ambiguous = false;
    // Every attempt goes to the epoch the first one saw. A newer epoch has no record of what the
    // older host may have taken before it died, so resending there could deliver the input twice.
    const pinned = this.observedEpoch(job);
    for (let attempt = 0; ; attempt++) {
      try {
        const view = this.view(job);
        if (view.epoch !== pinned) {
          const message = `a newer host epoch (${view.epoch}) took over from epoch ${pinned} during this send`;
          if (ambiguous) {
            throw new EpochChanged(`rex-pack can't tell whether host epoch ${pinned} got this input (${message}). Don't send it again; read the job's status.`);
          }
          throw new RejectedOperation(`${message}; it was not delivered, send again`);
        }
        const op: ControlOperation = steer
          ? { op: "send", text, commandId, steer: true }
          : { op: "send", text, commandId };
        return Acceptance.parse(await this.call(job, op, view, Math.max(1, end - Date.now())));
      } catch (error) {
        const receipt = this.receipt(job, commandId);
        if (receipt) return receipt;
        if (error instanceof EpochChanged) throw error;
        // A host started by an older rex-pack rejects the steer flag. Send once more without it.
        if (steer && error instanceof RejectedOperation && error.message === "invalid host request") {
          steer = false;
          attempt--;
          continue;
        }
        if (error instanceof UnknownDelivery) ambiguous = true;
        if (error instanceof RejectedOperation) throw error;
        if (attempt >= 1 || Date.now() >= end) {
          // A busy send whose answer was lost is unknown, whatever the last attempt said.
          if (asked && ambiguous) {
            throw new UnknownDelivery(`rex-pack can't tell whether the running turn got this input (${(error as Error).message}). Don't send it again; wait for the turn and read its report.`);
          }
          // Only a busy-send outcome is "unknown". An idle send keeps its plain error and liveness checks.
          throw error instanceof UnknownDelivery ? new Error(error.message) : error;
        }
      }
    }
  }

  /**
   * Whether the host is running. "dead" needs proof: the recorded PID is gone or belongs to another
   * process. A host whose PID is alive counts as alive even when its socket or Rex does not answer,
   * and a host that never recorded its start is "unknown", because nothing shows it died.
   */
  private async liveness(job: Job, view: EpochView): Promise<Liveness> {
    try {
      await this.call(job, { op: "hello" }, view);
      return "alive";
    } catch {
      const host = this.hostIdentity(job, view);
      if (!host) return "unknown";
      return hostLiveness(host);
    }
  }

  private terminal(job: Job, events: LogEvent[], turn: number | null = job.turn): HostTurnOutcome | undefined {
    const ended = endOf(events, turn);
    if (!ended) return;
    const base = { turn, seq: ended.seq, ...(ended.model ? { model: ended.model } : {}),
      ...(ended.speed !== undefined ? { speed: ended.speed } : {}),
      ...(ended.speed_note !== undefined ? { speedNote: ended.speed_note } : {}), requests: [],
      ...(ended.status === "interrupted" && ended.interruptionReason ? { interruptionReason: ended.interruptionReason } : {}),
      // A pane closed with no stop recorded may have been closed by accident or on purpose: a person decides.
      ...(ended.held || (ended.status === "interrupted" && ended.interruptionReason === "pane_closed")
        ? { heldForInspection: true as const } : {}),
    };
    if (ended.status === "completed") {
      if (!ended.report) {
        return { ...base, status: "no_result", detail: `the turn ended without writing a fresh ${join(job.job_dir, "result.md")}` };
      }
      return { ...base, status: "done", detail: "report saved" };
    }
    if (ended.failure?.code === SHUTDOWN_CODE || ended.failure?.code === PANE_SHUTDOWN_CODE) {
      return { ...base, status: job.status, detail: job.detail ?? "", failure: ended.failure };
    }
    const failure = ended.failure ?? transportFailure(ended.status === "interrupted" ? "interrupted in the pane" : "provider turn failed");
    // The provider or host went away mid-turn: the worker exited, and the turn may be resumed.
    if (ended.status === "interrupted" && ended.interruptionReason && CRASHES.has(ended.interruptionReason)) {
      return { ...base, status: "exited", detail: `${failure.message}; the turn was interrupted (${ended.interruptionReason.replace(/_/g, " ")})`, failure };
    }
    return { ...base, status: "error", detail: failure.message, failure };
  }

  private removeDeadSocket(job: Job, view: EpochView): void {
    const started = view.scoped.find((event) => event.type === "host.started");
    if (!started || hostLiveness(started) !== "dead") return;
    // A newer epoch owns the folder: its socket and identity are not this dead host's to remove.
    if (this.superseded(job, view.epoch)) return;
    const directory = this.directory(job);
    const path = started.socketPath ?? join(directory, "host.sock");
    const expected = recordedSocketIdentity(directory);
    if (expected && socketIdentity(path) === expected) rmSync(path, { force: true });
  }

  private async settleShutdown(job: Job, terminal: HostTurnOutcome, view: EpochView): Promise<HostTurnOutcome> {
    const code = terminal.failure?.code;
    if (code !== SHUTDOWN_CODE && code !== PANE_SHUTDOWN_CODE) return { ...terminal, epoch: view.epoch };
    // Judge the epoch that logged the turn's end, never whichever epoch holds the lease now.
    const endIndex = view.all.findIndex((event) => event.seq === terminal.seq);
    const events = endIndex >= 0 ? segmentAt(view.all, endIndex) : view.scoped;
    const ownStart = events.find((event) => event.type === "host.started");
    const endEpoch = ownStart?.type === "host.started" ? ownStart.epoch : view.epoch;
    if (endEpoch !== view.epoch) {
      // The turn ended in an earlier epoch's shutdown. It settles once that epoch and the current one
      // are both proven gone, with no newer turn and no provider group left: nothing can run it then.
      // Nothing is reaped here (a group still running holds the settlement), and the outcome is
      // fenced on the current epoch, so it can't overwrite a row a newer epoch wrote.
      if (this.abandoned(job, view, events, terminal.turn)) {
        const { failure, ...outcome } = terminal;
        return {
          ...outcome, status: code === SHUTDOWN_CODE ? "cancelled" : "exited", detail: failure?.message ?? terminal.detail, epoch: view.epoch,
        };
      }
      return { ...terminal, status: job.status, detail: job.detail ?? "", seq: job.event_seq, ...(job.failure ? { failure: job.failure } : {}), epoch: view.epoch };
    }
    const started = ownStart;
    const group = events.findLast((event) => event.type === "provider.spawned");
    const { failure, ...outcome } = terminal;
    // Turn settlement follows process exit. The pane can remain listed if the CLI
    // never reached its close request or if the pane received EOF.
    // Settle, and reap the provider group, only on proof the host exited: its recorded PID is dead.
    // Without a recorded start, a gone pane or an unreachable Rex proves nothing about the host.
    // A newer epoch may own the job (and a new provider group) by now: never reap for it.
    const exited = started !== undefined && hostLiveness(started) === "dead" && !this.superseded(job, view.epoch);
    if (exited && !providerExitUnconfirmed(events) && (!group || await reapGroup(group))) {
      this.removeDeadSocket(job, view);
      return {
        ...outcome, status: code === SHUTDOWN_CODE ? "cancelled" : "exited", detail: failure?.message ?? terminal.detail, epoch: view.epoch,
      };
    }
    return { ...outcome, seq: job.event_seq, ...(job.failure ? { failure: job.failure } : {}), epoch: view.epoch };
  }

  /**
   * Whether a turn that ended in an earlier epoch's shutdown (`ending` is that epoch's events) can
   * no longer be continued: its epoch's host and the current epoch's host are both proven dead, both
   * provider groups are proven gone, no turn after it was accepted, and the lease still names the
   * current epoch.
   */
  private abandoned(job: Job, view: EpochView, ending: LogEvent[], turn: number | null): boolean {
    if (turn === null) return false;
    if (view.all.some((event) => (event.type === "turn.accepted" || event.type === "turn.started") && event.turn > turn)) return false;
    const endHost = ending.find((event) => event.type === "host.started");
    const current = this.hostIdentity(job, view);
    if (endHost?.type !== "host.started" || !current) return false;
    if (hostLiveness(endHost) !== "dead" || hostLiveness(current) !== "dead") return false;
    for (const events of [ending, view.scoped]) {
      if (providerExitUnconfirmed(events)) return false;
      const group = events.findLast((event) => event.type === "provider.spawned");
      if (group?.type === "provider.spawned" && !groupGone(group.pgid)) return false;
    }
    return !this.superseded(job, view.epoch);
  }

  async wait(job: Job, { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal }): Promise<HostTurnOutcome> {
    if (job.turn === null || !["running", "blocked", "waiting"].includes(job.status)) {
      return { turn: job.turn, seq: job.event_seq, status: job.status, detail: job.detail ?? "" };
    }
    const pinned = job.turn;
    const deadline = Date.now() + timeoutMs;
    // Stop at the deadline, or as soon as the caller aborts (a sibling job needs attention).
    const over = () => Date.now() >= deadline || signal?.aborted === true;
    let backoff = 100;
    for (;;) {
      let view = this.view(job);
      // Follow the pinned turn's continuation chain: a retry the host started counts as this turn.
      let turn = chainState(view.all, pinned).turn;
      const moved = (current: number) => current === pinned ? {} : { continuationTurn: current };
      const terminal = this.terminal(job, view.all, turn);
      if (terminal) {
        await saveScreen(this.rex, job, job.block_id);
        return { ...await this.settleShutdown(job, terminal, view), ...moved(turn) };
      }
      const liveness = await this.liveness(job, view);
      // Use the log after the liveness probe rather than a possibly stale request set. The probe
      // judged the epoch it observed; a newer one means looking again.
      const observed = view.epoch;
      view = this.view(job);
      // Look again (bounded by the deadline) when the epoch changed, or before cleanup under a newer lease.
      const reobserve = async (): Promise<HostTurnOutcome | undefined> => {
        if (over()) return { turn: pinned, seq: job.event_seq, status: "running", detail: UNCONFIRMED, requests: [] };
        await pause(Math.min(100, Math.max(0, deadline - Date.now())), signal);
        return undefined;
      };
      if (view.epoch !== observed) {
        const timedOut = await reobserve();
        if (timedOut) return timedOut;
        continue;
      }
      const chain = chainState(view.all, pinned);
      turn = chain.turn;
      const afterProbe = this.terminal(job, view.all, turn);
      if (afterProbe) {
        await saveScreen(this.rex, job, job.block_id);
        return { ...await this.settleShutdown(job, afterProbe, view), ...moved(turn) };
      }
      const events = view.scoped;
      // A dead epoch's open requests expired with it; only this epoch's can still be answered.
      const requests = requestsFrom(events).filter((request) => request.turn === turn);
      const seq = view.all.at(-1)?.seq ?? job.event_seq;
      const base = { turn, seq, requests, epoch: view.epoch, ...moved(turn) };
      const blocking = requests.some((request) => request.blocking);
      if (liveness === "dead") {
        // Recheck the lease right before cleanup: a replacement epoch's group is never this waiter's to reap.
        if (this.superseded(job, view.epoch)) {
          const timedOut = await reobserve();
          if (timedOut) return timedOut;
          continue;
        }
        this.removeDeadSocket(job, view);
        const group = events.findLast((event) => event.type === "provider.spawned");
        const reaped = !providerExitUnconfirmed(events) && (!group || await reapGroup(group));
        const accepted = view.all.find((event): event is AcceptedEvent => event.type === "turn.accepted" && event.turn === turn);
        // The turn's own snapshot first. The shared result.md belongs to this turn only while no
        // later turn has been accepted: a newer turn may have written it.
        let report = existsSync(this.reportPath(job, turn));
        const newer = view.all.some((event) => (event.type === "turn.accepted" || event.type === "turn.started") && event.turn > turn);
        if (!report && accepted && !newer) {
          report = snapshot(this.directory(job), job.job_dir, turn, Date.parse(accepted.at)) !== null
            || existsSync(this.reportPath(job, turn));
        }
        const expired = requests.length ? `; expired requests: ${requests.map((request) => request.id).join(", ")}` : "";
        const orphan = reaped ? "" : "; provider group termination unconfirmed";
        // A decision that never reached the provider, or a provider that may still be running, means
        // nobody can tell what the turn did: hold it for a person.
        const held = !report && (!reaped || undeliveredRequests(events).length > 0);
        const host = this.hostIdentity(job, view);
        const reason: InterruptionReason = host ? deadHostReason(host) : "host_stopped";
        await saveScreen(this.rex, job, job.block_id);
        // A replacement may have taken over during the capture: this verdict is then about a dead
        // epoch, not the job. Look again rather than report it.
        if (this.superseded(job, view.epoch)) {
          const timedOut = await reobserve();
          if (timedOut) return timedOut;
          continue;
        }
        return {
          ...base, requests: [], status: report ? "done" : "exited",
          detail: `host exited${report ? "; recovered report" : ""}${expired}${orphan}${held ? "; held for inspection" : ""}`,
          ...(report ? {} : { interruptionReason: reason }),
          ...(held ? { heldForInspection: true as const } : {}),
        };
      }
      // A usage-limit wait is the turn's settlement for now: report it at once, with when it resets,
      // so the caller can decide what to do meanwhile. A backoff retry is short: keep waiting.
      if (chain.waiting?.reason === "usage_limit") {
        const { resetAt, failure } = chain.waiting;
        return {
          ...base, requests: [], status: "waiting", resetAt, waitReason: "usage_limit", failure,
          detail: `usage limit; the worker resumes by itself at ${resetAt}`,
        };
      }
      const retrying = chain.waiting?.reason === "backoff"
        ? `retrying after ${chain.waiting.failure.message} (attempt ${chain.waiting.attempt})` : undefined;
      if (liveness === "unknown") {
        // Not proof of death: keep the provider group, socket, and pending requests, and look again.
        if (over()) {
          return blocking
            ? { ...base, status: "blocked", detail: `waiting for a response; ${UNCONFIRMED}` }
            : { ...base, status: "running", detail: UNCONFIRMED };
        }
        await pause(Math.min(backoff, Math.max(0, deadline - Date.now())), signal);
        backoff = Math.min(backoff * 2, 2000);
        continue;
      }
      backoff = 100;
      if (blocking) {
        await saveScreen(this.rex, job, job.block_id);
        return { ...base, status: "blocked", detail: "waiting for a response" };
      }
      if (over()) {
        const why = Date.now() >= deadline ? "wait timed out" : "stopped waiting: another job needs attention";
        return { ...base, status: "running", detail: retrying ? `${why}; ${retrying}` : why };
      }
      await pause(Math.min(100, Math.max(0, deadline - Date.now())), signal);
    }
  }

  async respond(job: Job, id: string, decision: Decision, seq: number): Promise<PendingRequest> {
    if (decision.kind === "cancel") throw new Error("cancel is reserved for the host");
    const view = this.view(job);
    // Only the current epoch's host can answer; an earlier epoch's request died with it.
    const opened = view.scoped.find((event) => event.type === "request.opened" && event.request.id === id);
    if (opened?.type !== "request.opened") throw new Error(`unknown request ${id}`);
    return PendingRequest.parse(await this.call(job, { op: "respond", id, seq, decision }, view));
  }

  /**
   * Shut the host down and close its pane. With `expectedEpoch`, only that epoch's host: once a
   * newer epoch holds the lease, nothing is shut down or closed and the stop is unconfirmed.
   */
  async stop(job: Job, expectedEpoch?: number): Promise<"closed" | "unconfirmed"> {
    const deadline = Date.now() + 15_000;
    try {
      await within(async () => {
        const view = this.view(job);
        if (expectedEpoch !== undefined && view.epoch !== expectedEpoch) throw new Error("a newer host epoch took over");
        const started = view.scoped.find((event) => event.type === "host.started");
        const shutdownAt = Date.now();
        if (started && hostLiveness(started) !== "dead") {
          try {
            await this.call(job, { op: "shutdown" }, view);
            // Give the host time to settle requests before Rex sends SIGHUP on close.
            while (hostAlive(started) && Date.now() - shutdownAt < 11_000) await sleep(50);
          } catch {
            // A broken socket still needs pane/group cleanup.
          }
        }
        await saveScreen(this.rex, job, job.block_id);
        const beforeClose = this.view(job);
        // A newer epoch took over meanwhile: this stop no longer describes the running host.
        if (beforeClose.epoch !== view.epoch) throw new Error("a newer host epoch took over");
        if (providerExitUnconfirmed(beforeClose.scoped)) {
          this.removeDeadSocket(job, beforeClose);
          throw new Error("provider exit is unconfirmed");
        }
        if (job.block_id !== null) {
          const pane = await paneState(this.rex, job.block_id);
          // Rex could not say whether the pane is open, so closing it can't be confirmed either.
          if (pane === "unknown") throw new Error("pane state is unknown");
          if (pane === "open") await this.rex.close(job.block_id);
        }
        const finalView = this.view(job);
        if (finalView.epoch !== view.epoch) throw new Error("a newer host epoch took over");
        const finalEvents = finalView.scoped;
        const group = finalEvents.findLast((event) => event.type === "provider.spawned");
        const finalHost = finalEvents.find((event) => event.type === "host.started");
        // Reaping the provider group needs proof the host is gone: a recorded host that is dead.
        if (group && !finalHost) throw new Error("host exit is unconfirmed");
        if (finalHost && hostLiveness(finalHost) !== "dead") {
          while (hostLiveness(finalHost) !== "dead" && Date.now() < Math.min(deadline - 1000, shutdownAt + 12_000)) await sleep(50);
          if (hostLiveness(finalHost) !== "dead") throw new Error("host exit is unconfirmed");
        }
        this.removeDeadSocket(job, finalView);
        if (providerExitUnconfirmed(finalEvents)) throw new Error("provider exit is unconfirmed");
        if (group && this.superseded(job, finalView.epoch)) throw new Error("a newer host epoch took over");
        if (group && !(await reapGroup(group, Math.max(0, Math.min(2000, (deadline - Date.now() - 100) / 2))))) {
          throw new Error("provider group is still alive");
        }
        if (job.block_id !== null && await paneState(this.rex, job.block_id) !== "gone") throw new Error("pane closure is unconfirmed");
      }, 15_000, "host stop timed out");
      return "closed";
    } catch {
      return "unconfirmed";
    }
  }

  /**
   * The host's state for status and follow-up checks. `alive` is null when liveness could not be
   * confirmed; pending requests are kept then, since nothing shows they expired.
   */
  async live(job: Job): Promise<{ alive: boolean | null; unreachable?: true; requests: PendingRequest[]; outcome?: HostTurnOutcome }> {
    const probed = this.view(job);
    const liveness = await this.liveness(job, probed);
    const view = this.view(job);
    // The probe described an epoch that has since been replaced: report it as unconfirmed.
    const state: Liveness = view.epoch === probed.epoch ? liveness : "unknown";
    if (state === "dead") this.removeDeadSocket(job, view);
    const chain = job.turn === null ? undefined : chainState(view.all, job.turn);
    const moved = chain && chain.turn !== job.turn ? { continuationTurn: chain.turn } : {};
    const terminal = this.terminal(job, view.all, chain?.turn ?? job.turn);
    let outcome: HostTurnOutcome | undefined = terminal ? { ...await this.settleShutdown(job, terminal, view), ...moved } : undefined;
    if (!outcome && chain?.waiting?.reason === "usage_limit" && state !== "dead") {
      const { resetAt, failure } = chain.waiting;
      outcome = {
        turn: chain.turn, seq: view.all.at(-1)?.seq ?? job.event_seq, epoch: view.epoch, requests: [], ...moved,
        status: "waiting", resetAt, waitReason: "usage_limit", failure, detail: `usage limit; the worker resumes by itself at ${resetAt}`,
      };
    }
    const alive = state === "unknown" ? null : state === "alive";
    return {
      alive, ...(alive === null ? { unreachable: true as const } : {}),
      requests: state === "dead" ? [] : requestsFrom(view.scoped), ...(outcome ? { outcome } : {}),
    };
  }
}

/**
 * The turn's end that stands: the last one logged, unless a host resumed the turn after it (its
 * host.started names the turn in resumedFromTurn). The resumed host then settles the turn anew.
 */
function endOf(events: readonly LogEvent[], turn: number | null): Extract<LogEvent, { type: "turn.ended" }> | undefined {
  if (turn === null) return;
  let ended: Extract<LogEvent, { type: "turn.ended" }> | undefined;
  for (const event of events) {
    if (event.type === "turn.ended" && event.turn === turn) ended = event;
    else if (event.type === "host.started" && event.resumedFromTurn === turn) ended = undefined;
  }
  return ended;
}

/**
 * Requests in `events` (one epoch's) that were opened and never reached the provider: still open,
 * decided by a person (or policy) with no request.delivered after, or cancelled because the provider
 * or host died while it waited on them (the question was never answered). Only a request.delivered,
 * the provider withdrawing the request, the turn ending, or a deliberate stop settles one.
 */
export function undeliveredRequests(events: readonly LogEvent[]): string[] {
  const opened = new Set<string>();
  for (const event of events) {
    if (event.type === "request.opened") opened.add(event.request.id);
    else if (event.type === "request.resolved" && ["provider", "turn_end", "stop"].includes(event.by)) opened.delete(event.id);
    else if (event.type === "request.delivered") opened.delete(event.id);
  }
  return [...opened];
}

export function providerExitUnconfirmed(events: LogEvent[]): boolean {
  return events.findLast((event) => event.type === "provider.spawn_unverified" || event.type === "session.exited")
    ?.type === "provider.spawn_unverified";
}

/** Whether no process is left in group `pgid`. Only ESRCH is proof; EPERM (zombies, another user) is not. */
function groupGone(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}
