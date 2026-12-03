// Core job operations: launch, wait, status, result, cancel. Plain functions so a later MCP
// adapter can expose the same calls.
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { PromptNotSent, PromptStopped, type Clock } from "./driver.ts";
import { paneState, type Rex } from "./rex.ts";
import type { Approvals, Config } from "./config.ts";
import { isUnknownDelivery, RejectedOperation } from "./host/control.ts";
import {
  dispatchLockDirectory, eventsForEpoch, hostDirectory, hostLiveness, paneLockDirectory, readStopIntent, snapshot, takeLock, withLeaseLock,
  writeStopIntent, type StopIntent,
} from "./host/hoststate.ts";
import { evaluateResume, recentAutoResumeCount, reserveAutoResume, type ResumeDecision } from "./host/resume.ts";

export { takeLock } from "./host/hoststate.ts";
import type { LogEvent, PendingRequest } from "./host/protocol.ts";
import { Failure, type Decision } from "./host/session.ts";
import { briefPath, resultPath, screenPath } from "./jobfiles.ts";
import { CLI_DEFAULT, onPath, resolveWorker, type RetryOverrides } from "./workers.ts";
import { Store, type Job, type JobStatus } from "./store.ts";
import {
  chainState, deadHostReason, HostTransport, providerExitUnconfirmed, undeliveredRequests, type HostTurnOutcome, type ResumePlan,
} from "./transports/host.ts";
import { PaneTransport, type PaneTurnOutcome } from "./transports/pane.ts";
import type { TurnOutcome } from "./transport.ts";
import { createWorktree, integration, removeWorktree, type Worktree } from "./worktrees.ts";

export interface Ctx {
  store: Store;
  rex: Rex;
  clock?: Clock;
  stateDir: string;
  parentBlock: string;
  config: Config;
  now?: () => Date;
  /** Tests: don't require the worker command on PATH. */
  skipInstallCheck?: boolean;
  /** Tests override each provider's `cliDecisions` gate for structured launches. */
  hostOptions?: ConstructorParameters<typeof HostTransport>[2];
  /** The folder the parent agent ran rex-pack from (default: this process's working folder). */
  cwd?: string;
  /**
   * The parent's durable identity, kept with each job so a parent that comes back in another pane
   * still finds its children. Default: REX_PACK_PARENT_ID, else REX_SESSION.
   */
  parentIdentity?: string | null;
}

/** The caller's durable parent identity, or null when it has none. */
export function parentIdentityOf(ctx: Pick<Ctx, "parentIdentity">): string | null {
  if (ctx.parentIdentity !== undefined) return ctx.parentIdentity || null;
  return process.env.REX_PACK_PARENT_ID || process.env.REX_SESSION || null;
}

/** Whether the caller launched the job: the same parent pane, or the same durable parent identity. */
function ownedBy(ctx: Ctx, job: Job): boolean {
  if (job.parent_block === ctx.parentBlock) return true;
  const identity = parentIdentityOf(ctx);
  return identity !== null && job.parent_identity === identity;
}

/** The configured state folder, before anything creates or resolves it. */
export function stateRoot(): string {
  return process.env.REX_PACK_STATE_DIR ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "rex-pack");
}

export function defaultStateDir(): string {
  const base = stateRoot();
  mkdirSync(join(base, "jobs"), { recursive: true, mode: 0o700 });
  return realpathSync(base);
}

const iso = (ctx: Ctx) => (ctx.now?.() ?? new Date()).toISOString();

export { briefPath, resultPath, screenPath } from "./jobfiles.ts";

export function renderBrief(task: string, job: Pick<Job, "id" | "workdir" | "job_dir" | "transport" | "branch">): string {
  const modelInstruction = job.transport === "pane" ? ` Start the report with
a line \`Model: <your exact model ID>\` (the model you are actually running on).` : "";
  const place = job.branch
    ? `- This directory is a git worktree made for you alone, on branch \`${job.branch}\`. When you are
  done, commit all your changes on that branch (do not push, merge, or switch branches). The
  requesting agent combines your commits.`
    : `- Other agents may be working in this directory at the same time. Change only the files your task
  covers, and if a file you need looks like it is changing under you, say so in your report.
- Leave git state alone unless the task says otherwise: no commit, stash, reset, checkout, branch
  switch, or rebase. The requesting agent reviews and integrates your changes.`;
  return `# rex-pack task ${job.id}

You are a worker launched by another coding agent through rex-pack. Do the task below in
\`${job.workdir}\`, then write your report.

## Task

${task.trim()}

## Report (required)

When you are finished, or if you cannot finish, write your complete final report as Markdown to
this exact absolute path:

    ${resultPath(job)}

Put everything the requesting agent needs in that file: the answer or summary of what you did,
files you changed, commands you ran and their outcomes, and anything left unresolved. The file
is the only thing returned to the requester; your terminal screen is not.${modelInstruction}

## Rules

- Stay within the task and the directory above. Do not touch other repositories.
${place}
- Do not rename the Rex session or tab.
- Write the report file last, then end your turn without asking follow-up questions.
`;
}

function newId(ctx: Ctx, provider: string): string {
  const t = (ctx.now?.() ?? new Date()).toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
  return `${provider}-${t}-${randomBytes(3).toString("hex")}`;
}

export interface LaunchOptions {
  /** Worker name: a built-in (claude, codex, agy, grok, opencode, muse) or one from the config file. */
  worker: string;
  task: string;
  workdir: string;
  /** Model ID to pass through. Omit to use the config default, else the CLI's own default. */
  model?: string;
  effort?: string;
  /** Speed (service tier) to pass through. Omit to use the saved default. */
  speed?: string;
  /** Receives advice about saved settings, such as args that should move to a config field. */
  notice?: (message: string) => void;
  approvals?: Approvals;
  label?: string;
  /** Confirm the worker's folder-trust dialog when it names workdir (only for a directory made for the task or the user's own project). */
  trust?: boolean;
  trustHooks?: boolean;
  /** Run in a new git worktree (branch rex-pack/<id>) made from workdir's checkout, instead of workdir itself. */
  worktree?: boolean;
  launchTimeoutMs?: number;
  /** Retry settings from launch flags. Omitted fields fall back to the saved config, then true. */
  retry?: RetryOverrides;
}

export function transportFor(job: Pick<Job, "transport">, ctx: Ctx): PaneTransport | HostTransport {
  return job.transport === "host"
    ? new HostTransport(ctx.rex, ctx.stateDir, ctx.hostOptions)
    : new PaneTransport(ctx.rex, ctx.clock, (id) => stopRecorded(ctx, id), (id) => (work) => withDispatchLock(ctx, id, work));
}

/**
 * The critical section a stop is recorded in, also held around a pane's final stop check and the
 * keystroke that submits or approves. It is held only for that check and one key, never a turn.
 */
export async function withDispatchLock<T>(ctx: Pick<Ctx, "stateDir">, id: string, work: () => T | Promise<T>): Promise<T> {
  const release = await takeLock(dispatchLockDirectory(ctx.stateDir, id));
  try {
    return await work();
  } finally {
    release();
  }
}

export const activeTurn = ["running", "blocked", "waiting"] as const;
export const nonTerminal = ["launching", ...activeTurn] as const;

/** Milliseconds from "540s", "9m", "30d", or a plain number of seconds. */
export function durationMs(d: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/.exec(d.trim());
  if (!m) throw new Error(`bad duration "${d}" (use e.g. 540s, 9m, or 30d)`);
  const n = Number(m[1]);
  return n * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] ?? "s"] ?? 1000);
}

/** Open a worker pane, wait until it is ready, and send it the brief. Returns the job record. */
export async function launch(ctx: Ctx, opts: LaunchOptions): Promise<Job> {
  const worker = resolveWorker(opts.worker, ctx.config, opts.model, opts.effort, opts.approvals, opts.speed, opts.retry);
  if (worker.migration) opts.notice?.(worker.migration);
  const transport = transportFor({ transport: worker.transport === "structured" ? "host" : "pane" }, ctx);
  if (transport.name === "pane" && !ctx.skipInstallCheck && !onPath(worker.command)) {
    throw new Error(`${worker.adapter.label} isn't installed here: \`${worker.command}\` is not on PATH (see \`rex-pack workers\`)`);
  }
  const startDir = realpathSync(resolve(opts.workdir));
  if (!statSync(startDir).isDirectory()) throw new Error(`${startDir} is not a directory`);

  const id = newId(ctx, worker.name);
  // The job whose pane launches this one, if any, kept by ID: its pane ID can change later.
  const parentJob = ctx.store.list().find((row) => row.block_id !== null && row.block_id === ctx.parentBlock);
  const jobDir = join(ctx.stateDir, "jobs", id);
  mkdirSync(jobDir, { recursive: true, mode: 0o700 });
  const wt = opts.worktree ? createWorktree(startDir, id, join(ctx.stateDir, "worktrees")) : null;
  const workdir = wt ? realpathSync(wt.path) : startDir;

  const job: Job = {
    id,
    parent_block: ctx.parentBlock,
    block_id: null,
    provider: worker.adapter.name,
    model: worker.model ?? CLI_DEFAULT,
    label: opts.label ?? id,
    workdir,
    job_dir: jobDir,
    status: "launching",
    detail: wt?.originDirty ? `worktree made from ${wt.base.slice(0, 12)}; your uncommitted changes in ${wt.origin} are not in it` : null,
    created_at: iso(ctx),
    sent_at: null,
    finished_at: null,
    transport: transport.name,
    turn: null,
    command_id: null,
    event_seq: 0,
    failure: null,
    origin_dir: wt?.origin ?? null,
    branch: wt?.branch ?? null,
    base_commit: wt?.base ?? null,
    pending_command_id: null,
    effort: worker.effort,
    requested_speed: worker.speed,
    speed: null,
    speed_note: null,
    cancel_requested_at: null,
    worker_name: worker.name,
    native_session_id: null,
    retry_usage_limits: worker.retry.usageLimits,
    retry_after_interruption: worker.retry.afterInterruption,
    // A host job starts at epoch 1; a pane job has no host.
    host_epoch: transport.name === "host" ? 1 : null,
    reset_at: null,
    wait_reason: null,
    interruption_reason: null,
    held_for_inspection: false,
    parent_identity: parentIdentityOf(ctx),
    parent_job_id: parentJob?.id ?? null,
  };
  writeFileSync(briefPath(job), renderBrief(opts.task, job));
  ctx.store.insert(job);

  // Layout: you on the left, workers in one column on the right, in launch order. The lock makes
  // parallel launches take turns, so each sees the pane opened before it.
  const release = await layoutLock(ctx);
  let anchor = ctx.parentBlock;
  let split: "right" | "below" = "right";
  const guard = { turn: job.turn, maxSeq: job.event_seq, statuses: ["launching"] as const };
  try {
    for (const j of ctx.store.list(ctx.parentBlock).reverse()) {
      if (j.id !== id && j.block_id && (await paneState(ctx.rex, j.block_id)) === "open") {
        anchor = j.block_id;
        split = "below";
        break;
      }
    }
    const started = await transport.launch(job, {
      worker,
      anchor,
      split,
      opened: (block) => {
        if (block) ctx.store.updateIf(id, guard, { block_id: block });
        release();
      },
      // A worktree rex-pack just made for this job is a folder made for the task, so trust it.
      trust: !!(opts.trust || wt),
      // The parent agent is already working here, so a worker joining it shares that intent.
      inParentFolder: !wt && startDir === realpathSync(ctx.cwd ?? process.cwd()),
      trustHooks: opts.trustHooks ?? false,
      ...(opts.launchTimeoutMs !== undefined ? { timeoutMs: opts.launchTimeoutMs } : {}),
    });
    if (!started.ok && started.status === "launching" && started.block !== null) {
      // The pane is open but the brief was never sent (startup timed out or Rex stopped answering).
      // Keep the row launching with its pane so a later wait or status can still find it.
      return ctx.store.updateIf(id, guard, {
        block_id: started.block,
        detail: [job.detail, started.detail].filter(Boolean).join("; ") || null,
        failure: started.failure ?? null,
        finished_at: null,
      });
    }
    if (!started.ok) {
      return ctx.store.updateIf(id, guard, {
        block_id: started.block,
        status: started.status === "launching" ? "error" : started.status,
        detail: started.detail,
        failure: started.failure ?? null,
        finished_at: started.status === "blocked" ? null : iso(ctx),
      });
    }
    let opened = ctx.store.updateIf(id, guard, {
      block_id: started.block,
      detail: [job.detail, started.detail].filter(Boolean).join("; ") || null,
    });
    if (transport.name === "host") opened = recordNativeSession(ctx, opened, transport);
    if (opened.status !== "launching") return opened;

    const releasePane = await takeLock(paneLockDirectory(ctx.stateDir, id));
    try {
      const current = ctx.store.get(id);
      if (current.status !== "launching") return current;
      // A cancel or cleanup recorded while the pane opened wins: never send the brief.
      if (stopRequested(ctx, current)) return current;
      // A structured worker gets the brief itself, so its first step is not a file read that a
      // model may do through a shell command and stop on for approval. A pane worker gets a pointer,
      // since typing a long brief into an interactive app is fragile.
      const prompt = transport.name === "host"
        ? readFileSync(briefPath(job), "utf8")
        : `Read ${briefPath(job)} and do what it says.`;
      return await submit(ctx, transport, current, prompt, current.detail);
    } catch (e) {
      const current = ctx.store.get(id);
      if (current.pending_command_id && transport.name === "host") return reconcilePendingLaunch(ctx, current, transport);
      // A stop recorded during the send keeps the row for cancel to settle; it never becomes an error.
      if (e instanceof PromptStopped || stopRequested(ctx, current)) return current;
      if (e instanceof PromptNotSent) {
        // Nothing reached the pane: keep the launch observable rather than calling it an error.
        return ctx.store.updateIf(id, guard, {
          detail: [job.detail, e.message].filter(Boolean).join("; "), finished_at: null,
        });
      }
      const typed = Failure.safeParse(e);
      return ctx.store.updateIf(id, guard, {
        status: "error", detail: typed.success ? typed.data.message : String(e instanceof Error ? e.message : e),
        failure: typed.success ? typed.data : null, finished_at: iso(ctx),
      });
    } finally {
      releasePane();
    }
  } finally {
    release();
  }
}

export type ObservedJob = Job & { requests?: PendingRequest[] };

function outcomeFields(ctx: Ctx, outcome: TurnOutcome | HostTurnOutcome | PaneTurnOutcome) {
  const unfinished = activeTurn.some((status) => status === outcome.status);
  const waiting = outcome.status === "waiting";
  const interruption = "interruptionReason" in outcome ? outcome.interruptionReason : undefined;
  const held = "heldForInspection" in outcome && outcome.heldForInspection === true;
  return {
    // Why a settled turn stopped mid-way, and whether a person must look before anything resumes it.
    interruption_reason: unfinished ? null : interruption ?? null,
    held_for_inspection: held,
    status: outcome.status,
    detail: outcome.detail,
    failure: outcome.failure ?? null,
    finished_at: unfinished ? null : iso(ctx),
    event_seq: outcome.seq,
    // Only a waiting job has a reset time; any other status clears it.
    reset_at: waiting ? outcome.resetAt ?? null : null,
    wait_reason: waiting ? outcome.waitReason ?? null : null,
    ...(outcome.model !== undefined ? { model: outcome.model } : {}),
    ...(outcome.speed !== undefined ? { speed: outcome.speed } : {}),
    ...(outcome.speedNote !== undefined ? { speed_note: outcome.speedNote } : {}),
  };
}

type AcceptedEvent = Extract<LogEvent, { type: "turn.accepted" }>;

/**
 * Save the provider's native session ID once the host reports it: at readiness, or later through
 * session.identified. Read from the current epoch only, and never written over a newer epoch's row.
 */
function recordNativeSession(ctx: Ctx, job: Job, transport: HostTransport): Job {
  const all = transport.events(job);
  const epoch = transport.observedEpoch(job, all);
  let nativeSessionId: string | null = null;
  for (const event of eventsForEpoch(all, epoch)) {
    if (event.type === "session.ready" && event.nativeSessionId) nativeSessionId = event.nativeSessionId;
    else if (event.type === "session.identified") nativeSessionId = event.nativeSessionId;
  }
  if (nativeSessionId === null || (nativeSessionId === job.native_session_id && job.host_epoch === epoch)) return job;
  return ctx.store.updateIf(job.id, { turn: job.turn, maxSeq: Number.MAX_SAFE_INTEGER, hostEpoch: epoch },
    { native_session_id: nativeSessionId, host_epoch: epoch });
}

/** The host epoch a wait outcome was observed under, if it came from a host. */
const outcomeEpoch = (outcome: TurnOutcome | HostTurnOutcome): number | undefined =>
  "epoch" in outcome ? outcome.epoch : undefined;

// For host jobs the event log, not the send reply, decides which turn the row follows, so a lost
// reply or an exited CLI cannot lose an accepted turn.
function recordAcceptance(ctx: Ctx, job: Job, accepted: AcceptedEvent): Job {
  if ((job.turn ?? 0) >= accepted.turn) return job;
  return ctx.store.updateIf(job.id, {
    turn: job.turn, maxSeq: accepted.seq - 1, pendingCommandId: job.pending_command_id,
  }, {
    status: "running", turn: accepted.turn, command_id: accepted.commandId,
    pending_command_id: job.pending_command_id === accepted.commandId ? null : job.pending_command_id,
    event_seq: accepted.seq, sent_at: accepted.at,
    finished_at: null, failure: null, detail: job.turn === null ? job.detail : null,
    speed: null, speed_note: null, reset_at: null, wait_reason: null, interruption_reason: null, held_for_inspection: false,
  });
}

/**
 * Move the row to the newest turn the host started by itself to continue the row's turn (a retry
 * after a usage limit or transient failure, or a resume), even with no send pending. Only the row's
 * own continuation chain counts: a follow-up sent by someone else never moves it.
 */
function followContinuation(ctx: Ctx, job: Job, transport: HostTransport): Job {
  if (job.turn === null || job.status === "cancelled") return job;
  const events = transport.events(job);
  const { turn } = chainState(events, job.turn);
  if (turn <= job.turn) return job;
  const accepted = events.find((event): event is AcceptedEvent => event.type === "turn.accepted" && event.turn === turn);
  return accepted ? recordAcceptance(ctx, job, accepted) : job;
}

// A pending send that the log shows was added to a running turn has its answer already: nothing
// else about the row changes. This covers a CLI that exited before it saw the host's reply.
function settleSteered(ctx: Ctx, job: Job, transport: HostTransport): Job {
  const pending = job.pending_command_id;
  if (!pending) return job;
  if (!transport.events(job).some((event) => event.type === "turn.steered" && event.commandId === pending)) return job;
  return ctx.store.updateIf(job.id, { turn: job.turn, maxSeq: Number.MAX_SAFE_INTEGER, pendingCommandId: pending },
    { pending_command_id: null });
}

function reconcileAcceptance(ctx: Ctx, job: Job, transport: HostTransport, latest = false): Job {
  if (job.status === "cancelled") return job;
  job = settleSteered(ctx, job, transport);
  job = followContinuation(ctx, job, transport);
  for (;;) {
    if (!latest && !job.pending_command_id) return job;
    const accepted = transport.events(job).findLast((event): event is AcceptedEvent =>
      event.type === "turn.accepted" && (latest || event.by === "cli"));
    if (!accepted || (job.turn ?? 0) >= accepted.turn) return job;
    const updated = recordAcceptance(ctx, job, accepted);
    if (updated.event_seq >= accepted.seq || updated.status === "cancelled") return updated;
    if (updated.turn === job.turn && updated.event_seq === job.event_seq && updated.pending_command_id === job.pending_command_id) {
      return updated;
    }
    job = updated;
  }
}

function reconcilePendingLaunch(ctx: Ctx, job: Job, transport: HostTransport): Job {
  if (job.status !== "launching" || job.turn !== null || !job.pending_command_id || !transport.hostExited(job)) return job;
  // Read acceptance after confirming exit so a racing send cannot be lost.
  const current = reconcileAcceptance(ctx, job, transport);
  if (current.turn !== null || !current.pending_command_id) return current;
  return ctx.store.updateIf(job.id, {
    turn: null, maxSeq: current.event_seq, statuses: ["launching"], pendingCommandId: current.pending_command_id,
  }, {
    status: "exited", detail: "host exited before accepting the first prompt", pending_command_id: null, finished_at: iso(ctx),
  });
}

/**
 * Wait for one turn. Passing the launch row lets run pin that turn before any follow-up. A host
 * job this caller launched whose host or provider died mid-turn is resumed automatically (unless
 * retry.afterInterruption is off, the job is held for inspection, or the auto-resume cap is
 * reached), and the wait goes on with the resumed turn until the same deadline.
 */
export async function wait(ctx: Ctx, target: string | Job, timeout = "540s", signal?: AbortSignal): Promise<ObservedJob> {
  const deadline = Date.now() + durationMs(timeout);
  const pinned = typeof target !== "string";
  let current: string | Job = target;
  // Follow a newer epoch's running row: another caller resumed the job meanwhile. A pinned caller
  // takes the stored row only while it still follows the same turn chain.
  const follow = (row: Job): void => {
    if (pinned && typeof current !== "string" && row.turn !== null && row.turn >= (current.turn ?? 0)) current = row;
  };
  for (;;) {
    const observed = await waitOnce(ctx, current, `${Math.max(0, deadline - Date.now())}ms`, signal);
    if (signal?.aborted) return observed;
    // A host wait answers "running" before its deadline only when a newer epoch fenced the
    // observation (a takeover happened meanwhile). Keep waiting, on the newer epoch, until the deadline.
    if (observed.transport === "host" && observed.status === "running" && Date.now() < deadline) {
      follow(ctx.store.get(observed.id));
      await new Promise((resolve) => setTimeout(resolve, Math.min(50, Math.max(0, deadline - Date.now()))));
      continue;
    }
    if (!autoResumable(ctx, observed)) return observed;
    const resumed = await resume(ctx, observed.id, {
      mode: "auto", deadline, ...(signal ? { signal } : {}),
      // A pinned caller resumes its own turn's chain, never an unrelated newer follow-up.
      ...(pinned && observed.turn !== null ? { sourceTurn: observed.turn } : {}),
    });
    if (!resumed.resumed) {
      // Another waiter on the same crash won the takeover: follow its replacement instead.
      const row = ctx.store.get(observed.id);
      if ((row.host_epoch ?? 1) > (observed.host_epoch ?? 1) && row.status === "running" && Date.now() < deadline) {
        follow(row);
        continue;
      }
      return { ...resumed.job, requests: [] };
    }
    // A pinned caller keeps following the same turn, now in the new host.
    current = pinned ? resumed.job : target;
  }
}

const CRASH_REASONS: readonly string[] = ["host_stopped", "provider_exited", "machine_restarted"];

/** Whether wait or recover may resume the job by itself now. */
function autoResumable(ctx: Ctx, job: Job): boolean {
  return job.transport === "host" && job.status === "exited" && !job.held_for_inspection
    && job.interruption_reason !== null && CRASH_REASONS.includes(job.interruption_reason)
    && job.retry_after_interruption !== false && ownedBy(ctx, job) && !stopRequested(ctx, job);
}

async function waitOnce(ctx: Ctx, target: string | Job, timeout: string, signal?: AbortSignal): Promise<ObservedJob> {
  let job = typeof target === "string" ? ctx.store.get(target) : target;
  const transport = transportFor(job, ctx);
  if (transport.name === "host") {
    if (typeof target === "string") job = reconcileAcceptance(ctx, job, transport);
    // A pinned row still follows the continuations the host started for its own turn.
    else job = followPinned(ctx, job, transport);
    if (job.turn === null && job.pending_command_id) job = reconcilePendingLaunch(ctx, job, transport);
  }
  if (job.status === "launching") return settleUnsentLaunch(ctx, job, transport);
  if (!activeTurn.some((status) => status === job.status) || !job.sent_at) return job;
  const outcome = await transport.wait(job, { timeoutMs: durationMs(timeout), ...(signal ? { signal } : {}) });
  // The host moved on to a continuation of this turn: the row follows it before taking the outcome.
  if (outcome.continuationTurn !== undefined && transport.name === "host") {
    const moved = followPinned(ctx, job, transport);
    if (moved.turn === outcome.continuationTurn) job = moved;
  }
  const pinned = typeof target !== "string";
  // A host outcome is fenced on the epoch it was observed under: an older waiter never overwrites a
  // row a newer epoch already wrote.
  const epoch = outcomeEpoch(outcome);
  const fence = epoch === undefined ? {} : { hostEpoch: epoch };
  // A host outcome's final lease check and row write happen under the host's lease lock, which a
  // takeover also holds to publish its lease: no newer epoch can take over between the two.
  const hostDir = epoch !== undefined && transport.name === "host" ? hostDirectory(ctx.stateDir, job.id) : null;
  const write = (): { done: ObservedJob } | { current: Job } => {
    if (hostDir && transport.name === "host") {
      // A newer epoch that took over since the observation fences the row first, so this
      // observation (and any other one from the older epoch) is dropped.
      const now = transport.observedEpoch(job);
      if (now !== epoch) {
        const current = ctx.store.get(job.id);
        const fenced = (current.host_epoch ?? 0) >= now ? current
          : ctx.store.updateIf(job.id, { turn: current.turn, maxSeq: Number.MAX_SAFE_INTEGER, hostEpoch: now }, { host_epoch: now });
        return { done: { ...fenced, requests: [] } };
      }
    }
    if (outcome.stale) {
      // No fresh turn status: the row as stored now stands, including a blocked state another waiter
      // recorded meanwhile. Only a row still running for the same turn takes the explanation.
      const current = ctx.store.get(job.id);
      // A pinned caller asked about its own turn: a row another turn moved on is not its answer.
      if (pinned && current.turn !== outcome.turn) return { done: { ...job, detail: outcome.detail, requests: [] } };
      if (current.status !== "running" || current.turn !== outcome.turn) return { done: current };
      return { done: ctx.store.updateIf(job.id, { turn: outcome.turn, maxSeq: outcome.seq, statuses: ["running"], ...fence }, { detail: outcome.detail }) };
    }
    const current = ctx.store.updateIf(job.id, { turn: outcome.turn, maxSeq: outcome.seq, statuses: activeTurn, ...fence }, fields);
    // The native session is read for the same epoch, under the same lock: a replacement's session
    // never lands on a row whose status this older observation just wrote.
    return { current: transport.name === "host" ? recordNativeSession(ctx, current, transport) : current };
  };
  const fields = { ...outcomeFields(ctx, outcome), ...(epoch === undefined ? {} : { host_epoch: epoch }) };
  const written = hostDir ? withLeaseLock(hostDir, write) : write();
  if ("done" in written) return written.done;
  let current = written.current;
  if (transport.name === "pane") return current;
  if (current.turn !== outcome.turn) {
    // The stored row moved to another turn (a follow-up): answer with the observed turn's own outcome.
    return { ...job, ...fields, turn: outcome.turn, requests: outcome.requests ?? [] };
  }
  if (current.event_seq > outcome.seq && activeTurn.some((status) => status === current.status)) {
    const live = await transport.live(current);
    return { ...current, requests: live.requests.filter((request) => request.turn === current.turn) };
  }
  return { ...current, requests: current.status === outcome.status ? outcome.requests ?? [] : [] };
}

/**
 * followContinuation for a row the caller pinned: the stored row moves, and the pinned copy with it.
 * The pinned copy is built from the continuation's own acceptance, never from the stored row: an
 * unrelated follow-up may already have moved the stored row to a later turn.
 */
function followPinned(ctx: Ctx, job: Job, transport: HostTransport): Job {
  if (job.turn === null || job.status === "cancelled") return job;
  const events = transport.events(job);
  const { turn } = chainState(events, job.turn);
  if (turn <= job.turn) return job;
  const accepted = events.find((event): event is AcceptedEvent => event.type === "turn.accepted" && event.turn === turn);
  if (!accepted) return job;
  const row = ctx.store.get(job.id);
  const stored = row.status === "cancelled" ? row : recordAcceptance(ctx, row, accepted);
  if (stored.turn === accepted.turn) return stored;
  return {
    ...job, status: "running", turn: accepted.turn, command_id: accepted.commandId, event_seq: accepted.seq,
    sent_at: accepted.at, finished_at: null, failure: null, detail: null,
    speed: null, speed_note: null, reset_at: null, wait_reason: null,
  };
}

/**
 * A launch whose brief was never sent stays launching while its pane may come back. Once Rex says
 * the pane is gone, or the host is proven dead, it can never be sent, so the job ends.
 */
async function settleUnsentLaunch(ctx: Ctx, job: Job, transport: ReturnType<typeof transportFor>): Promise<Job> {
  const unsent = (row: Job) => row.status === "launching" && row.sent_at === null && row.turn === null
    && row.pending_command_id === null && row.block_id !== null;
  if (!unsent(job)) return job;
  const release = await takeLock(paneLockDirectory(ctx.stateDir, job.id));
  try {
    const current = ctx.store.get(job.id);
    if (!unsent(current)) return current;
    let gone: boolean;
    if (transport.name === "host") {
      // Only the recorded host's proven death counts. A pane can be gone while the host runs on,
      // and without a recorded start or a published lease nothing proves the host never came up.
      // A host that died after publishing its lease but before logging its start is identified by the lease.
      const host = transport.hostIdentity(current);
      gone = !!host && hostLiveness(host) === "dead";
    } else {
      // Rex saying the pane is gone, or that its process exited. The process query is asked even
      // when inspect could not answer, as the turn wait does: a confirmed exit is still an exit.
      const pane = await paneState(ctx.rex, current.block_id!);
      gone = pane === "gone" || (await ctx.rex.alive(current.block_id!).catch(() => null)) === false;
    }
    if (!gone) return current;
    const stopped = stopRequested(ctx, current);
    return ctx.store.updateIf(current.id, { turn: null, maxSeq: current.event_seq, statuses: ["launching"] }, {
      status: stopped ? "cancelled" : "exited",
      detail: stopped ? "stopped before its brief was sent"
        : transport.name === "host" ? "the host exited before its brief was sent" : "the worker pane closed before its brief was sent",
      finished_at: iso(ctx),
    });
  } finally {
    release();
  }
}

async function submit(
  ctx: Ctx, transport: ReturnType<typeof transportFor>, job: Job, text: string, detail: string | null,
  opts: { steer?: boolean } = {},
): Promise<Job & { steered?: true }> {
  assertNotStopped(ctx, job);
  const commandId = randomUUID();
  if (transport.name === "host") {
    // An earlier send whose outcome is unknown keeps its command ID until the log settles it.
    // Another send now would replace that record, and with it the only trace of the first input.
    if (job.pending_command_id !== null) throw unresolvedSend(job);
    const pending = ctx.store.updateIf(job.id, {
      turn: job.turn, maxSeq: Number.MAX_SAFE_INTEGER, pendingCommandId: job.pending_command_id,
    }, { pending_command_id: commandId });
    if (pending.pending_command_id !== commandId) return pending;
    try {
      const { turn, steered } = await transport.send(pending, text, commandId, opts);
      if (steered) {
        // Added to the running turn: the row keeps that turn's number, status, and sent_at.
        const receipt = transport.receipt(pending, commandId);
        if (!receipt?.steered || receipt.turn !== turn) throw new Error("host did not record the steered input");
        const current = ctx.store.get(job.id);
        const settled = ctx.store.updateIf(job.id, { turn: current.turn, maxSeq: Number.MAX_SAFE_INTEGER, pendingCommandId: commandId },
          { pending_command_id: null });
        return { ...settled, steered: true };
      }
      const accepted = transport.acceptedCommand(pending, commandId);
      if (!accepted || accepted.turn !== turn) throw new Error("host did not record the accepted command");
      return reconcileAcceptance(ctx, ctx.store.get(job.id), transport);
    } catch (error) {
      // An explicit refusal is final. A lost response, or a reply saying the outcome is unknown,
      // can leave an accepted turn or a steer in the log: the command ID stays pending then.
      if (error instanceof RejectedOperation && !error.unknown) {
        const current = ctx.store.get(job.id);
        ctx.store.updateIf(job.id, { turn: current.turn, maxSeq: Number.MAX_SAFE_INTEGER, pendingCommandId: commandId },
          { pending_command_id: null });
      }
      throw error;
    }
  }

  const { turn, sentAt } = await transport.send(job, text, commandId);
  return ctx.store.updateIf(job.id, { turn: job.turn, maxSeq: job.event_seq }, {
    status: "running", turn, command_id: commandId, event_seq: job.event_seq + 1,
    sent_at: new Date(sentAt).toISOString(), finished_at: null, failure: null, detail,
    speed: null, speed_note: null,
  });
}

const unresolvedSend = (job: Job) =>
  new Error(`job ${job.id}: the previous send has an unknown outcome; wait or inspect the job before sending another message`);

/** Whether a deliberate stop was recorded for the job ID, read fresh. */
function stopRecorded(ctx: Ctx, id: string): boolean {
  if (readStopIntent(ctx.stateDir, id) !== null) return true;
  try {
    return ctx.store.get(id).cancel_requested_at !== null;
  } catch {
    return false;
  }
}

/** Whether a deliberate stop was recorded, in the private stop record or its SQLite mirror. */
function stopRequested(ctx: Ctx, job: Job): boolean {
  if (readStopIntent(ctx.stateDir, job.id) !== null) return true;
  return job.cancel_requested_at !== null || ctx.store.get(job.id).cancel_requested_at !== null;
}

function assertNotStopped(ctx: Ctx, job: Job): void {
  if (stopRequested(ctx, job)) throw new Error(`job ${job.id} was stopped; it takes no more input`);
}

/** Send a follow-up prompt to a finished worker and mark it running again, or add it to a running structured turn. */
export async function followUp(ctx: Ctx, id: string, text: string): Promise<Job & { steered?: true }> {
  const release = await takeLock(paneLockDirectory(ctx.stateDir, ctx.store.get(id).id));
  try {
    let job = ctx.store.get(id);
    const transport = transportFor(job, ctx);
    if (transport.name === "host") job = reconcileAcceptance(ctx, job, transport);
    if (job.status === "cancelled") throw new Error(`job ${id} was cancelled`);
    assertNotStopped(ctx, job);
    // A job whose brief was never sent is not ready for a follow-up on either transport; the first
    // send is reserved for the brief, so a follow-up can never replace it.
    if (job.status === "launching" && job.sent_at === null) {
      throw new Error(`job ${id} is still launching; its brief has not been sent yet`);
    }
    // The log has not settled an earlier send: another one would erase the only record of it.
    if (transport.name === "host" && job.pending_command_id !== null) throw unresolvedSend(job);
    const closed = () => transport.name === "host"
      ? `job ${id} cannot resume because its worker pane is closed`
      : `job ${id} has a closed worker pane`;
    const block = job.block_id;
    const unreachable = `job ${id}: Rex is unreachable, so its worker pane could not be checked; try again once Rex is back`;
    if (!block) throw new Error(closed());
    const state = await paneState(ctx.rex, block);
    if (state === "gone") throw new Error(closed());
    if (state === "unknown") throw new Error(unreachable);
    try {
      return await submit(ctx, transport, job, text, null, { steer: true });
    } catch (error) {
      // Whether the input was taken is unknown. A closed pane or dead host does not change that.
      if (isUnknownDelivery(error)) throw error;
      if ((await paneState(ctx.rex, block)) === "gone") throw new Error(closed());
      if (transport.name === "host") {
        const live = await transport.live(job);
        if (live.alive === false) throw new Error(`job ${id} cannot resume because its host has exited`);
        if (live.alive === null) throw new Error(`job ${id}: its host could not be reached (${error instanceof Error ? error.message : String(error)})`);
      }
      throw error;
    }
  } finally {
    release();
  }
}

export interface ResumeResult {
  job: Job;
  /** What evaluateResume decided, or "resume" / "restore_wait" when a replacement host was opened. */
  action: ResumeDecision["action"];
  /** Whether a replacement host now runs (or waits out) the turn. */
  resumed: boolean;
  /** Why nothing was resumed, in plain words; null when resumed. */
  reason: string | null;
}

/** The job whose pane launched this one: the ID kept at launch, else (older rows) the pane match now. */
function parentJobId(ctx: Ctx, job: Job): string | null {
  if (job.parent_job_id) return job.parent_job_id;
  return ctx.store.list().find((row) => row.id !== job.id && row.block_id !== null && row.block_id === job.parent_block)?.id ?? null;
}

/** Whether the parent job (the job whose pane launched this one, if any) was stopped. */
function parentStopped(ctx: Ctx, job: Job): boolean {
  const id = parentJobId(ctx, job);
  if (id === null) return false;
  if (readStopIntent(ctx.stateDir, id) !== null) return true;
  try {
    const parent = ctx.store.get(id);
    return parent.status === "cancelled" || parent.cancel_requested_at !== null;
  } catch {
    return false;
  }
}

export interface ResumeOptions {
  /** How long the replacement host may take to start. Ignored when `deadline` is set. */
  timeoutMs?: number;
  /** An absolute deadline (ms since the epoch), shared with the caller's wait. */
  deadline?: number;
  /** Stop waiting for the replacement to start when this aborts. */
  signal?: AbortSignal;
  mode?: "manual" | "auto";
  /** The turn a pinned caller follows; its own continuation chain is resumed, nothing newer. */
  sourceTurn?: number;
}

/**
 * Resume an interrupted job: in a new host that picks up the same provider session, or by settling
 * it with a report the worker already wrote. Every guard rail in evaluateResume applies; a stopped
 * job is never resumed, in either mode. "manual" (rex-pack resume) never uses the automatic cap;
 * "auto" (wait, recover) reserves an attempt before it opens anything.
 */
export async function resume(ctx: Ctx, id: string, opts: ResumeOptions = {}): Promise<ResumeResult> {
  const mode = opts.mode ?? "manual";
  const release = await takeLock(paneLockDirectory(ctx.stateDir, ctx.store.get(id).id));
  try {
    let job = ctx.store.get(id);
    const transport = transportFor(job, ctx);
    if (transport.name === "host") job = reconcileAcceptance(ctx, job, transport);
    const notResumed = (decision: ResumeDecision, reason: string, row: Job = job): ResumeResult =>
      ({ job: row, action: decision.action, resumed: false, reason });
    const hostDir = hostDirectory(ctx.stateDir, job.id);
    let events: LogEvent[] = [];
    if (transport.name === "host") {
      // Only a host proven dead is replaced. A live one is still working; an unknown one may be.
      // A host whose provider died exits by itself right after logging it: give it a moment. Only
      // the current epoch's own record counts, never an earlier epoch's.
      const before = transport.events(job);
      const last = eventsForEpoch(before, transport.observedEpoch(job, before)).findLast((event) => event.type === "turn.ended");
      const exiting = last?.type === "turn.ended" && last.interruptionReason === "provider_exited";
      let live = await transport.live(job);
      for (const until = Date.now() + 15_000; exiting && live.alive === true && Date.now() < until;) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        live = await transport.live(job);
      }
      if (live.alive === true) return notResumed({ action: "none", reason: "" }, "the worker's host is still running");
      if (live.alive === null) {
        return notResumed({ action: "none", reason: "" }, "the worker's host could not be checked (Rex or the host is unreachable); try again");
      }
      // Read the log only now that the host is proven dead: a request or turn it logged while its
      // liveness was being checked is part of what is judged.
      events = transport.events(job);
      job = reconcileAcceptance(ctx, ctx.store.get(id), transport);
    }
    const latest = opts.sourceTurn !== undefined
      ? events.find((event): event is AcceptedEvent => event.type === "turn.accepted" && event.turn === chainState(events, opts.sourceTurn!).turn)
      : events.findLast((event): event is AcceptedEvent => event.type === "turn.accepted");
    const since = latest ? Date.parse(latest.at) : job.sent_at ? Date.parse(job.sent_at) : Number.POSITIVE_INFINITY;
    const reportMtime = statSync(resultPath(job), { throwIfNoEntry: false })?.mtimeMs;
    const reportFresh = reportMtime !== undefined && reportMtime > since;
    const epoch = transport.name === "host" ? transport.observedEpoch(job, events) : null;
    const dead = epoch === null ? [] : eventsForEpoch(events, epoch);
    const sourceEnd = latest ? events.findLast((event) => event.type === "turn.ended" && event.turn === latest.turn) : undefined;
    const paneClosed = job.interruption_reason === "pane_closed"
      || (sourceEnd?.type === "turn.ended" && sourceEnd.interruptionReason === "pane_closed");
    // A pane Rex says is gone, with no recorded cause (the provider's exit, a machine restart), may
    // have been closed on purpose: automatic recovery holds it for a person.
    let paneGone = false;
    if (transport.name === "host" && mode === "auto" && !paneClosed && job.block_id !== null) {
      const providerExited = dead.some((event) => event.type === "session.exited"
        || (event.type === "turn.ended" && event.interruptionReason === "provider_exited"));
      const host = epoch === null ? undefined : transport.hostIdentity(job);
      const restarted = job.interruption_reason === "machine_restarted" || (host !== undefined && deadHostReason(host) === "machine_restarted");
      if (!providerExited && !restarted) paneGone = (await paneState(ctx.rex, job.block_id)) === "gone";
    }
    const decision = evaluateResume({
      job, events, stopIntent: readStopIntent(ctx.stateDir, job.id), parentStopped: parentStopped(ctx, job),
      reportFresh, nowMs: Date.now(), mode,
      recentAutoResumes: transport.name === "host" ? recentAutoResumeCount(hostDir) : 0,
      paneGoneWithoutCrash: paneClosed || paneGone,
      providerExitUnconfirmed: providerExitUnconfirmed(dead),
      undeliveredRequest: undeliveredRequests(dead).length > 0,
      screenSaved: existsSync(screenPath(job)),
      ...(opts.sourceTurn !== undefined ? { sourceTurn: opts.sourceTurn } : {}),
    });
    const hold = (reason: string): Job => ctx.store.update(job.id, { held_for_inspection: true, detail: `held for inspection: ${reason}` });
    switch (decision.action) {
      case "keep_stopped":
        return notResumed(decision, `${decision.reason}; a stopped job is never resumed`);
      case "none":
        return notResumed(decision, decision.reason);
      case "hold":
        return notResumed(decision, decision.reason, hold(decision.reason));
      case "cap_reached":
        return notResumed(decision, decision.reason, hold(decision.reason));
      case "collect_report": {
        // The worker finished: its report is the turn's result. Nothing is opened or sent.
        let row = job;
        if (transport.name === "host") {
          try {
            snapshot(hostDir, job.job_dir, decision.sourceTurn, since);
          } catch {}
          if (!transport.report({ ...job, turn: decision.sourceTurn })) {
            return notResumed(decision, `the report for turn ${decision.sourceTurn} could not be saved`, hold("the report could not be saved"));
          }
        }
        row = ctx.store.update(job.id, {
          status: "done", turn: transport.name === "host" ? decision.sourceTurn : job.turn, detail: "report recovered after the interruption",
          failure: null, finished_at: iso(ctx), held_for_inspection: false, pending_command_id: null, reset_at: null, wait_reason: null,
        });
        return { job: row, action: decision.action, resumed: false, reason: null };
      }
      case "resume":
      case "restore_wait":
        break;
    }
    if (transport.name !== "host") return notResumed(decision, "pane workers can't be resumed", hold("pane workers can't be resumed"));
    // B13: an automatic attempt is reserved, durably, before anything opens.
    if (mode === "auto") {
      const reserved = reserveAutoResume(hostDir);
      if (!reserved.allowed) {
        const reason = `${reserved.count} automatic resumes in the last 5 minutes; run rex-pack resume ${job.id} if appropriate`;
        return notResumed({ action: "cap_reached", reason, count: reserved.count }, reason, hold(reason));
      }
    }
    // A stop (this job's or its parent's) recorded meanwhile wins, right before the takeover.
    if (stopRequested(ctx, ctx.store.get(job.id)) || parentStopped(ctx, job)) {
      return notResumed({ action: "keep_stopped", reason: "" }, "the job was stopped; a stopped job is never resumed");
    }
    const plan: ResumePlan = {
      nativeSessionId: decision.nativeSessionId,
      sourceTurn: decision.sourceTurn,
      expectedAccountFingerprint: decision.accountFingerprint,
      expectedEffectiveModel: decision.effectiveModel,
      mode,
      rootTurn: decision.rootTurn,
      continuationId: decision.continuationId,
      ...(decision.action === "resume"
        ? { delivery: decision.delivery, commandId: decision.commandId, nativeTurnId: decision.nativeTurnId }
        : { restoreWaitResetAt: decision.resetAt }),
    };
    const oldBlock = job.block_id;
    const oldOpen = oldBlock !== null && (await paneState(ctx.rex, oldBlock)) === "open";
    const layout = await layoutLock(ctx);
    let anchor = oldOpen ? oldBlock! : ctx.parentBlock;
    let split: "right" | "below" = oldOpen ? "below" : "right";
    let opened: Job | null = null;
    let outcome: Awaited<ReturnType<HostTransport["resume"]>>;
    try {
      if (!oldOpen) {
        for (const j of ctx.store.list(job.parent_block).reverse()) {
          if (j.id !== job.id && j.block_id && (await paneState(ctx.rex, j.block_id)) === "open") {
            anchor = j.block_id;
            split = "below";
            break;
          }
        }
      }
      outcome = await transport.resume(job, plan, {
        anchor, split,
        ...(opts.deadline !== undefined ? { deadline: opts.deadline } : opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
        opened: (block, newEpoch) => {
          opened = ctx.store.update(job.id, {
            block_id: block, host_epoch: newEpoch, turn: decision.sourceTurn,
            status: decision.action === "restore_wait" ? "waiting" : "running",
            detail: `resumed in host epoch ${newEpoch}`, failure: null, finished_at: null, held_for_inspection: false,
            reset_at: decision.action === "restore_wait" ? decision.resetAt : null,
            wait_reason: decision.action === "restore_wait" ? "usage_limit" : null,
          });
          layout();
        },
      });
    } finally {
      layout();
    }
    if (!outcome.ok) {
      if (opened && outcome.status === "launching" && !outcome.held) {
        // The replacement is open and still starting: the resume went ahead. The caller's deadline
        // (or abort) ended the wait for its readiness, not the takeover.
        const row = ctx.store.update(job.id, { detail: `resumed in host epoch ${outcome.epoch}; ${outcome.detail}` });
        return { job: row, action: decision.action, resumed: true, reason: outcome.detail };
      }
      const reason = `the replacement host did not start: ${outcome.detail}`;
      // A replacement that refused the session (or one that may still run) settles the job, held:
      // a wait then reports it settled rather than running.
      const row = outcome.held
        ? ctx.store.update(job.id, {
          status: "error", held_for_inspection: true, detail: `held for inspection: ${outcome.detail}`, finished_at: iso(ctx),
          failure: outcome.failure ?? null, reset_at: null, wait_reason: null,
        })
        : ctx.store.update(job.id, {
          status: "exited", detail: reason, finished_at: iso(ctx), ...(outcome.failure ? { failure: outcome.failure } : {}),
        });
      return notResumed({ action: "hold", reason }, reason, row);
    }
    // The dead host's pane has nothing left to show that the job folder doesn't keep.
    if (oldOpen && oldBlock !== outcome.block) await ctx.rex.close(oldBlock!).catch(() => undefined);
    const row = recordNativeSession(ctx, ctx.store.get(job.id), transport);
    return { job: row, action: decision.action, resumed: true, reason: null };
  } finally {
    release();
  }
}

export interface RecoverEntry {
  id: string;
  action: ResumeDecision["action"] | "skipped";
  resumed: boolean;
  status: JobStatus;
  reason: string | null;
}

/**
 * For a parent that came back (a new pane, a restarted session): find its host jobs whose host or
 * provider died mid-turn and resume each one that may be resumed automatically. Scoped to jobs this
 * caller launched (same parent pane or same parent identity). Returns what happened to each.
 */
export async function recover(ctx: Ctx): Promise<RecoverEntry[]> {
  const out: RecoverEntry[] = [];
  for (const row of ctx.store.list()) {
    if (row.transport !== "host" || !ownedBy(ctx, row) || row.retry_after_interruption === false) continue;
    if (!["launching", "running", "blocked", "waiting", "exited"].includes(row.status)) continue;
    let job: Job = row;
    try {
      // A launch whose first turn the log accepted is an ordinary running job, even if the CLI that
      // launched it died before saying so: reconcile it before judging it.
      if (job.status === "launching" && job.turn === null) {
        job = reconcileAcceptance(ctx, job, transportFor(job, ctx) as HostTransport, true);
        if (job.status === "launching") continue;
      }
      // A row still marked active is looked at once first, so a dead host is noticed.
      if (activeTurn.some((status) => status === job.status)) job = await waitOnce(ctx, row.id, "0ms");
      if (!autoResumable(ctx, job)) {
        if (job.status === "exited") {
          const why = job.held_for_inspection ? "held for inspection" : stopRequested(ctx, job) ? "stopped" : "not interrupted by a crash";
          out.push({ id: job.id, action: "skipped", resumed: false, status: job.status, reason: why });
        }
        continue;
      }
      const result = await resume(ctx, job.id, { mode: "auto" });
      out.push({ id: job.id, action: result.action, resumed: result.resumed, status: result.job.status, reason: result.reason });
    } catch (error) {
      out.push({ id: job.id, action: "skipped", resumed: false, status: job.status, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return out;
}

export async function liveStatus(ctx: Ctx, id: string) {
  let job = ctx.store.get(id);
  const transport = transportFor(job, ctx);
  if (transport.name === "pane") return { job, pane: await transport.live(job), requests: [], failure: job.failure };

  job = reconcilePendingLaunch(ctx, reconcileAcceptance(ctx, job, transport), transport);
  const pane = await transport.live(job);
  const requests = pane.requests.filter((request) => request.turn === job.turn);
  const outcome = pane.outcome;
  const active = activeTurn.some((status) => status === job.status);
  let observed = job;
  if (active && outcome && outcome.status !== job.status) {
    observed = { ...job, ...outcomeFields(ctx, outcome) };
  } else if (active && !outcome && pane.alive) {
    const blocked = requests.some((request) => request.blocking);
    if (blocked) observed = { ...job, status: "blocked", detail: "waiting for a response" };
    else if (job.status === "blocked") observed = { ...job, status: "running", detail: null };
  }
  return { job: observed, pane, requests: active && !outcome ? requests : [], failure: observed.failure };
}

export function eventTranscript(ctx: Ctx, id: string): string {
  const job = ctx.store.get(id);
  const transport = transportFor(job, ctx);
  if (transport.name === "pane") throw new Error("this pane worker has no structured events");
  return transport.transcript(job);
}

export function requestFor(ctx: Ctx, id: string, requestId: string) {
  const job = ctx.store.get(id);
  const transport = transportFor(job, ctx);
  if (transport.name === "pane") throw new Error("answer it in the worker pane");
  const opened = transport.events(job).find((event) => event.type === "request.opened" && event.request.id === requestId);
  if (!opened || opened.type !== "request.opened") throw new Error(`unknown request ${requestId}`);
  return { job, request: opened.request, respond: (decision: Decision, seq: number) => transport.respond(job, requestId, decision, seq) };
}

export function result(ctx: Ctx, target: string | Job): { job: Job; text: string | null } {
  let job = typeof target === "string" ? ctx.store.get(target) : target;
  const transport = transportFor(job, ctx);
  if (typeof target === "string" && transport.name === "host") job = reconcileAcceptance(ctx, job, transport);
  return { job, text: transport.report(job) };
}

/** Close the worker pane. The job's files stay on disk. A pane Rex still lists afterwards is reported, not assumed closed. */
export async function cancel(ctx: Ctx, id: string): Promise<Job> {
  return (await stopJob(ctx, ctx.store.get(id), { deliberate: "cli_cancel" })).job;
}

/**
 * A deliberate stop (cancel or full cleanup) first writes the private stop record, then mirrors it in
 * SQLite, and only then signals the host or closes the pane, so no later dispatch can slip past it.
 * Closing a settled pane is not a deliberate stop and records nothing.
 */
async function stopJob(
  ctx: Ctx, job: Job, { deliberate, observedEpoch }: {
    deliberate: Extract<StopIntent["by"], "cli_cancel" | "cli_cleanup"> | false;
    /** For a host job: shut down only this epoch's host. */
    observedEpoch?: number;
  },
): Promise<{ job: Job; stop: "closed" | "unconfirmed"; note: string | null }> {
  if (deliberate) job = await recordStop(ctx, job, deliberate);
  const transport = transportFor(job, ctx);
  const stop = job.status === "launching" && job.block_id === null ? "unconfirmed"
    : transport.name === "host" ? await transport.stop(job, observedEpoch) : await transport.stop(job);
  // A send may have updated the row while Rex was closing this same pane.
  let current = ctx.store.get(job.id);
  if (transport.name === "host") current = reconcileAcceptance(ctx, current, transport);
  if (current.block_id !== job.block_id) return { job: current, stop, note: null };
  if (stop === "unconfirmed") {
    const note = job.block_id === null && job.status === "launching"
      ? "the worker pane is still opening; closure is unconfirmed"
      : job.transport === "host" ? "host shutdown or provider exit is unconfirmed; the worker may still be running"
      : `asked Rex to close ${job.block_id}, but it is still listed; it may still be running`;
    return { job: ctx.store.updateIf(job.id, { turn: current.turn, maxSeq: current.event_seq }, { detail: note }), stop, note };
  }
  while (current.block_id === job.block_id && nonTerminal.some((status) => current.status === status)) {
    current = ctx.store.updateIf(job.id, { turn: current.turn, maxSeq: current.event_seq, statuses: nonTerminal }, {
      status: "cancelled",
      pending_command_id: null,
      finished_at: iso(ctx),
      // A cancelled job no longer waits: drop the reset time and the promise to resume by itself.
      reset_at: null,
      wait_reason: null,
      ...(current.status === "waiting" ? { detail: null } : {}),
    });
  }
  return { job: current, stop, note: null };
}

/**
 * Write the private stop record, then mirror it in SQLite, inside the dispatch critical section so a
 * pane's final stop check and Enter happen wholly before or wholly after it. Persistence errors propagate.
 */
function recordStop(ctx: Ctx, job: Job, by: Extract<StopIntent["by"], "cli_cancel" | "cli_cleanup">): Promise<Job> {
  return withDispatchLock(ctx, job.id, () => {
    writeStopIntent(ctx.stateDir, job.id, { requestedAt: iso(ctx), by });
    const recorded = readStopIntent(ctx.stateDir, job.id)?.requestedAt || iso(ctx);
    const current = ctx.store.get(job.id);
    return current.cancel_requested_at === null ? ctx.store.update(job.id, { cancel_requested_at: recorded }) : current;
  });
}

export const worktreeOf = (job: Job): Worktree | null =>
  job.branch && job.origin_dir && job.base_commit ? { path: job.workdir, branch: job.branch, base: job.base_commit, origin: job.origin_dir } : null;

export interface CleanupResult {
  id: string;
  pane: "closed" | "unconfirmed" | "none";
  worktree: "removed" | "kept" | "none";
  reason: string | null;
}

const settled: readonly JobStatus[] = ["done", "no_result", "error", "exited"];

/** Close only the settled turn the caller observed and keep its report and worktree. */
export async function closeSettledPane(ctx: Ctx, observed: ObservedJob): Promise<{
  job: ObservedJob; pane: CleanupResult["pane"]; reason: string | null;
}> {
  if (!observed.block_id || !settled.includes(observed.status)) return { job: observed, pane: "none", reason: null };
  const release = await takeLock(paneLockDirectory(ctx.stateDir, observed.id));
  try {
    return await closeSettledPaneLocked(ctx, observed);
  } finally {
    release();
  }
}

async function closeSettledPaneLocked(ctx: Ctx, observed: ObservedJob) {
  const unchanged = { job: observed, pane: "none" as const, reason: null };
  if (!observed.block_id || !settled.includes(observed.status)) return unchanged;
  const job = ctx.store.get(observed.id);
  if (job.turn !== observed.turn || job.event_seq !== observed.event_seq || !settled.includes(job.status)) return unchanged;
  // A held job's pane is the evidence a person needs: nothing closes it automatically.
  if (job.held_for_inspection || observed.held_for_inspection) {
    return { ...unchanged, reason: "held for inspection; the worker pane was left open" };
  }
  if (job.block_id === null) return { ...unchanged, job: { ...observed, block_id: null } };
  if (job.block_id !== observed.block_id) return unchanged;
  const state = await paneState(ctx.rex, job.block_id);
  if (state === "unknown") {
    return { ...unchanged, pane: "unconfirmed" as const, reason: "Rex is unreachable; the worker pane was left open" };
  }
  const existed = state === "open";
  const transport = transportFor(job, ctx);
  // The epoch whose settled turn the caller observed, from the caller's row, never the stored one:
  // another waiter may have moved the stored row to a newer epoch since. Closing it must never stop
  // a newer epoch's host.
  const observedEpoch = observed.host_epoch ?? 1;
  if (transport.name === "host") {
    if ((job.host_epoch ?? 1) !== observedEpoch) return unchanged;
    if (transport.events(job).some((event) => event.type === "turn.accepted" && event.turn > (job.turn ?? 0))) {
      return unchanged;
    }
    if (transport.observedEpoch(job) !== observedEpoch) return unchanged;
  } else if (existed) {
    const live = await transport.live(job);
    if (live?.alive === null || (live?.alive && (!live.state || live.state === "working" || live.state === "blocked"
      || Date.parse(live.updated_at ?? "") > Date.parse(job.finished_at ?? "")))) return unchanged;
  }

  const stopped = await stopJob(ctx, job, { deliberate: false, ...(transport.name === "host" ? { observedEpoch } : {}) });
  const withPane = (row: Job) => ({ ...observed, block_id: row.block_id, detail: row.detail });
  if (stopped.stop === "unconfirmed") {
    return { job: withPane(stopped.job), pane: "unconfirmed" as const, reason: stopped.note };
  }
  const closed = ctx.store.updateIf(job.id, { turn: job.turn, maxSeq: job.event_seq, statuses: settled }, { block_id: null });
  return { job: withPane(closed), pane: existed ? "closed" as const : "none" as const, reason: null };
}

export async function cleanupDone(ctx: Ctx, id: string): Promise<CleanupResult> {
  const release = await takeLock(paneLockDirectory(ctx.stateDir, ctx.store.get(id).id));
  try {
    let job = ctx.store.get(id);
    const transport = transportFor(job, ctx);
    if (transport.name === "host") {
      job = reconcileAcceptance(ctx, job, transport, true);
      if (activeTurn.some((status) => status === job.status)) {
        const { outcome } = await transport.live(job);
        if (outcome && settled.includes(outcome.status)) {
          const epoch = outcomeEpoch(outcome);
          job = ctx.store.updateIf(id, {
            turn: outcome.turn, maxSeq: outcome.seq, statuses: activeTurn, ...(epoch === undefined ? {} : { hostEpoch: epoch }),
          }, { ...outcomeFields(ctx, outcome), ...(epoch === undefined ? {} : { host_epoch: epoch }) });
        }
      }
    }
    const { pane, reason } = await closeSettledPaneLocked(ctx, job);
    return { id, pane, worktree: worktreeOf(job) ? "kept" : "none", reason };
  } finally {
    release();
  }
}

/**
 * Close the job's pane and, if rex-pack made a worktree for it, remove the worktree and its branch
 * once every change the worker committed is in the checkout it came from. Unintegrated or
 * uncommitted work keeps the worktree (and the job stays listed) unless force is set.
 */
export async function cleanup(ctx: Ctx, id: string, force = false): Promise<CleanupResult> {
  let job = ctx.store.get(id);
  let pane: CleanupResult["pane"] = "none";
  if (job.block_id || job.status === "launching") {
    const existed = job.block_id !== null && (await paneState(ctx.rex, job.block_id)) !== "gone";
    const stopped = await stopJob(ctx, job, { deliberate: "cli_cleanup" });
    if (stopped.stop === "unconfirmed") {
      return { id, pane: "unconfirmed", worktree: worktreeOf(job) ? "kept" : "none", reason: stopped.note };
    }
    if (existed) pane = "closed";
    job = ctx.store.update(id, { block_id: null });
  } else {
    // A full cleanup is deliberate even when an earlier settled close already cleared the pane.
    job = await recordStop(ctx, job, "cli_cleanup");
  }
  const wt = worktreeOf(job);
  if (!wt) return { id, pane, worktree: "none", reason: null };
  const check = integration(wt);
  if (!check.integrated && !force) return { id, pane, worktree: "kept", reason: check.reason };
  removeWorktree(wt, force);
  ctx.store.update(id, { branch: null, origin_dir: null, base_commit: null });
  return { id, pane, worktree: "removed", reason: check.integrated ? check.reason : `forced: ${check.reason}` };
}

function layoutLock(ctx: Ctx): Promise<() => void> {
  return takeLock(join(ctx.stateDir, "layout.lock"));
}
