// Orchestration for `rex-pack update`: plan every selected host in parallel, then run the plan with
// confirmation gates, per-host sequential targets (Rex server last), parallel hosts, and redacted logs.
// Terminal I/O stays out of this module: progress goes through the optional `onEvent` callback and
// confirmations through injected hooks.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, type Config } from "../config.ts";
import { stateRoot } from "../jobs.ts";
import { createDefaultRexExec, discoverFleet, type FleetHost } from "./fleet.ts";
import {
  LocalRunner, RexRemoteRunner, withWorkerNames, type GuardedExecResult, type ScopedTargetSpec, type HostRunner, type RexRestartResult,
} from "./probe.ts";
import {
  classifyCliInstall, classifyRexServerInstall, orderTargets, parseOnlyFilter, resolveConfiguredTargets,
} from "./targets.ts";
import {
  compareUpdateVersions, formatDisplayCommand, logSlug, redactEndpoint, redactHostText, redactSecrets, UpdateError,
  type CliProbeInfo, type ExecAction, type ExecResult, type HostPlan, type HostReport, type HostStatus,
  type InstallMethod, type RexExec, type RexServerProbeInfo, type SkipReason, type TargetPlan, type TargetResult,
  type TargetSpec, type UpdatePlan, type UpdateReport,
} from "./types.ts";

// ---------------------------------------------------------------------------------------------------
// Public contracts

/** Progress events for a live display. Emitted synchronously; a throwing listener is ignored. */
export type UpdateEvent =
  | { type: "discovery_start" }
  | { type: "discovery_done"; hosts: FleetHost[]; warnings: string[] }
  | { type: "probe_start"; hostId: string; hostLabel: string }
  | { type: "probe_done"; host: HostPlan }
  | { type: "plan_ready"; plan: UpdatePlan }
  | {
    type: "target_start"; hostId: string; hostLabel: string;
    /** Canonical target ID (custom wrappers are never started, so this is always a TargetId in practice). */
    targetId: string; label: string; method: InstallMethod;
  }
  | { type: "target_done"; hostId: string; hostLabel: string; result: TargetResult }
  | { type: "host_done"; host: HostReport };

export interface RexRestartConfirmRequest {
  hostLabel: string;
  hostId: string;
  activeSessions: number | null;
  sessionStateUnknown: boolean;
  currentVersion: string | null;
}

export interface RunnerDeps {
  rexExec?: RexExec;
  /**
   * Default: LocalRunner for the local host, RexRemoteRunner (pinned to the host's verified Rex host
   * ID) otherwise. `opts.timeoutMs` is the per-target budget, used for probes.
   */
  createRunner?: (host: FleetHost, rexExec: RexExec, opts?: { timeoutMs: number }) => HostRunner;
  /** Default: process.env. Read to tell whether this process runs inside a local Rex session. */
  env?: NodeJS.ProcessEnv;
  /** Default: loadConfig(). */
  config?: Config;
  /** Default: stateRoot(). Logs go to `<stateDir>/updates/<runId>`. */
  stateDir?: string;
  now?: () => Date;
  /** Main confirmation. Missing means "declined" (never run without consent). */
  confirmPlan?: (plan: UpdatePlan) => Promise<boolean>;
  /** Per-host Rex server restart confirmation. Calls are serialized. Missing means "declined". */
  confirmRexRestart?: (req: RexRestartConfirmRequest) => Promise<boolean>;
  /**
   * This process and its ancestors, nearest first, up to PID 1; null when that cannot be read.
   * Default: `ps`. Used to tell whether the coordinator runs under the local Rex server.
   */
  processAncestry?: () => ProcessInfo[] | null;
}

/** One process in the coordinator's ancestry. `comm` is the executable path or name `ps` reports. */
export interface ProcessInfo {
  pid: number;
  ppid: number;
  comm: string;
}

export interface PlanOptions {
  localOnly?: boolean;
  /** Raw `--hosts` values. */
  hosts?: string[];
  /** Raw `--only` values. */
  only?: string[];
  /** Override `in_use` skips on agent CLIs (`--force`). */
  force?: boolean;
  /** Per-target budget. Default 180s. Discovery calls use at most 30s each. */
  timeoutMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: UpdateEvent) => void;
  /** Recorded on the plan for display. */
  dryRun?: boolean;
}

export interface ExecuteOptions {
  dryRun?: boolean;
  yes?: boolean;
  /** Override `in_use` skips on agent CLIs (`--force`). */
  force?: boolean;
  forceRexRestart?: boolean;
  /** Per-target budget. Default 180s. */
  timeoutMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: UpdateEvent) => void;
}

export interface UpdateSummary {
  hostsTotal: number;
  hostsReachable: number;
  updated: number;
  alreadyLatest: number;
  skipped: number;
  failed: number;
  restartPending: number;
}

/** The report executeUpdates returns: the shared report shape plus the log directory and counts. */
export interface ExecutedUpdateReport extends UpdateReport {
  /** Null for dry runs, declined runs, and runs with nothing to log. */
  logDir: string | null;
  summary: UpdateSummary;
}

export const DEFAULT_TARGET_TIMEOUT_MS = 180_000;
const DISCOVERY_TIMEOUT_CAP_MS = 30_000;
const ERROR_MAX = 200;

// ---------------------------------------------------------------------------------------------------
// Plan-time context kept off the public plan object

interface PlanContext {
  specs: TargetSpec[];
  fleet: Map<HostPlan, FleetHost>;
}

const planContexts = new WeakMap<UpdatePlan, PlanContext>();

/** Stable key for a host in events and log names. */
export function hostKey(host: Pick<HostPlan, "hostId" | "isLocal" | "selector" | "hostLabel">): string {
  if (host.isLocal) return "local";
  return host.hostId ?? host.selector ?? host.hostLabel;
}

function fleetHostFromPlan(host: HostPlan): FleetHost {
  return {
    id: hostKey(host),
    label: host.hostLabel,
    aliases: [host.hostLabel],
    isLocal: host.isLocal,
    selector: host.selector,
    hostId: host.hostId,
    endpoint: host.endpoint,
    reachable: host.status !== "unreachable",
    unreachableReason: host.status === "unreachable" ? host.error : null,
  };
}

/** The runner the CLI uses for a host. Exported for tests. */
export function defaultCreateRunner(host: FleetHost, rexExec: RexExec, opts?: { timeoutMs: number }): HostRunner {
  const probe = opts ? { probeTimeoutMs: opts.timeoutMs } : {};
  if (host.isLocal) return new LocalRunner({ hostLabel: host.label, rex: rexExec, ...probe });
  return new RexRemoteRunner({
    rex: rexExec, selector: host.selector ?? host.label, hostLabel: host.label, expectedHostId: host.hostId, ...probe,
  });
}

/** Temporary sessions a runner could not confirm it removed (RexRemoteRunner only). */
function runnerCleanupWarnings(runner: HostRunner | null): string[] | null {
  const r = runner as (HostRunner & { unresolvedCleanupWarnings?: () => string[] }) | null;
  if (!r || typeof r.unresolvedCleanupWarnings !== "function") return null;
  try {
    return r.unresolvedCleanupWarnings().map(redactSecrets);
  } catch {
    return null;
  }
}

/** Unique, redacted, in order. */
function uniqueWarnings(...lists: Array<string[] | undefined | null>): string[] {
  const out: string[] = [];
  for (const list of lists) for (const w of list ?? []) {
    const safe = redactSecrets(w);
    if (!out.includes(safe)) out.push(safe);
  }
  return out;
}

function emitter(onEvent: ((event: UpdateEvent) => void) | undefined): (event: UpdateEvent) => void {
  return (event) => {
    if (!onEvent) return;
    try {
      onEvent(event);
    } catch {
      // A broken display must never break the update.
    }
  };
}

/** One redacted line, short enough for a summary row. */
export function shortError(text: string): string {
  const line = redactSecrets(text).split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  return line.length > ERROR_MAX ? `${line.slice(0, ERROR_MAX - 1)}…` : line;
}

function errorText(err: unknown): string {
  return shortError(err instanceof Error ? err.message : String(err)) || "unknown error";
}

function newRunId(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}

function emptyCliProbe(error: string): CliProbeInfo {
  return {
    probeError: error, installed: false, resolvedPath: null, realPath: null, versionRaw: null, isMiseShim: false,
    miseTool: null, npmPrefix: null, currentNpmGlobalPrefix: null, npmPackage: null, npmPrefixWritable: false,
    brewFormula: null, piSelfUpdateOverride: null, isMuseLauncher: false, inUse: false, inUseReason: null,
    inUseUnknown: false,
  };
}

function hostSkippedTargets(specs: TargetSpec[], reason: SkipReason, note: string): TargetPlan[] {
  return orderTargets(specs.map((spec) => ({
    targetId: spec.id,
    kind: spec.kind,
    label: spec.label,
    aliases: [...spec.aliases],
    customWrapper: spec.customWrapper,
    status: "skipped",
    method: spec.customWrapper ? "custom_wrapper" : "unknown",
    reason,
    note,
    action: null,
    displayCommand: null,
    currentVersion: null,
    diskVersion: null,
    needsRestartConfirm: false,
  })));
}

function classifyTargets(
  specs: TargetSpec[],
  inventory: { clis: Record<string, CliProbeInfo>; rexServer: RexServerProbeInfo },
  opts: { force?: boolean } = {},
): TargetPlan[] {
  return collapseSharedInstalls(orderTargets(specs.map((spec) => {
    if (spec.kind === "rex-server") return classifyRexServerInstall(inventory.rexServer);
    return classifyCliInstall(spec, inventory.clis[spec.id] ?? emptyCliProbe("the probe did not report this target"), {
      ...(opts.force ? { force: true } : {}),
    });
  })), inventory.clis);
}

/** The installation a CLI target resolved to on its host, or null when it has none. */
function installKey(info: CliProbeInfo | undefined): string | null {
  if (!info || !info.installed) return null;
  return info.realPath ?? info.resolvedExecutable ?? info.resolvedPath ?? null;
}

/**
 * Internal plan shape for a target that absorbed other targets on one installation. The member IDs
 * never reach public JSON: `toPublicTargetPlan` copies named fields only.
 */
type MergedTargetPlan = TargetPlan & { mergedTargetIds?: readonly string[] };

function mergedTargetIdsOf(plan: TargetPlan): readonly string[] {
  return (plan as MergedTargetPlan).mergedTargetIds ?? [];
}

/**
 * Targets on one host that resolve to the same installation become one target, so it is never
 * updated twice: planned targets with the same installation and update method fold into the first,
 * which keeps every other target's ID and worker names as aliases (for job checks and display). When
 * another target on that installation is skipped because it is in use, the folded target is skipped
 * too. Custom wrappers are never folded.
 */
function collapseSharedInstalls(targets: TargetPlan[], clis: Record<string, CliProbeInfo>): TargetPlan[] {
  const groups = new Map<string, TargetPlan[]>();
  for (const t of targets) {
    if (t.kind !== "cli" || t.customWrapper) continue;
    const key = installKey(clis[t.targetId]);
    if (key === null) continue;
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  const drop = new Set<TargetPlan>();
  const replace = new Map<TargetPlan, TargetPlan>();
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const busy = members.find((t) => t.status === "skipped" && t.reason === "in_use") ?? null;
    const byMethod = new Map<string, TargetPlan[]>();
    for (const t of members) if (t.status === "planned") byMethod.set(t.method, [...(byMethod.get(t.method) ?? []), t]);
    for (const same of byMethod.values()) {
      const [keep, ...rest] = same as [TargetPlan, ...TargetPlan[]];
      if (rest.length === 0 && busy === null) continue;
      const aliases = [...new Set([...keep.aliases, ...rest.flatMap((r) => [r.targetId, ...r.aliases])])]
        .filter((a) => a !== keep.targetId);
      // The exact folded target IDs, kept apart from the display aliases (which mix target IDs and
      // worker names), so the job checks take each member's own worker names and provider.
      const mergedTargetIds = [...new Set([
        ...mergedTargetIdsOf(keep), ...rest.flatMap((r) => [r.targetId, ...mergedTargetIdsOf(r)]),
      ])].filter((id) => id !== keep.targetId);
      let merged: MergedTargetPlan = {
        ...keep, aliases, label: rest.length ? [keep.label, ...rest.map((r) => r.label)].join(", ") : keep.label,
        mergedTargetIds,
      };
      if (busy !== null) {
        merged = {
          ...merged, status: "skipped", reason: "in_use", action: null,
          displayCommand: keep.action ? formatDisplayCommand(keep.action) : keep.displayCommand,
          note: `same installation as ${busy.label}, which is in use${busy.note ? ` (${busy.note})` : ""}`,
        };
      }
      replace.set(keep, merged);
      for (const r of rest) drop.add(r);
    }
  }
  return targets.filter((t) => !drop.has(t)).map((t) => replace.get(t) ?? t);
}

// ---------------------------------------------------------------------------------------------------
// Planning

/** Discover, probe, and classify. Every selected host stays in the plan, even when it fails. */
export async function planUpdates(opts: PlanOptions, deps: RunnerDeps = {}): Promise<UpdatePlan> {
  const emit = emitter(opts.onEvent);
  const config = deps.config ?? loadConfig();
  const now = deps.now ?? (() => new Date());
  const rexExec = deps.rexExec ?? createDefaultRexExec();
  const createRunner = deps.createRunner ?? defaultCreateRunner;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TARGET_TIMEOUT_MS;
  const signal = opts.signal;

  // Worker names are fixed against every configured target before any selection.
  const configured = withWorkerNames(resolveConfiguredTargets(config));
  const selectedIds = new Set(parseOnlyFilter(opts.only ?? [], configured));
  const specs = configured.filter((t) => selectedIds.has(t.id));

  emit({ type: "discovery_start" });
  const discovery = await discoverFleet({
    ...(opts.localOnly !== undefined ? { localOnly: opts.localOnly } : {}),
    ...(opts.hosts !== undefined ? { hosts: opts.hosts } : {}),
    timeoutMs: Math.min(timeoutMs, DISCOVERY_TIMEOUT_CAP_MS),
    ...(signal ? { signal } : {}),
  }, rexExec);
  emit({ type: "discovery_done", hosts: discovery.hosts, warnings: discovery.warnings });
  signal?.throwIfAborted();

  const fleetByPlan = new Map<HostPlan, FleetHost>();
  const settled = await Promise.allSettled(discovery.hosts.map(async (fleetHost): Promise<HostPlan> => {
    const base: Omit<HostPlan, "status" | "error" | "targets"> = {
      hostLabel: fleetHost.label,
      selector: fleetHost.selector,
      hostId: fleetHost.hostId,
      endpoint: fleetHost.endpoint,
      isLocal: fleetHost.isLocal,
    };
    const unreachable = !fleetHost.reachable || Boolean(fleetHost.conflictError);
    const probeFailed = (error: string): HostPlan => ({
      ...base, status: "probe_failed", error, targets: hostSkippedTargets(specs, "probe_error", `host probe failed: ${error}`),
    });
    let host: HostPlan;
    if (unreachable) {
      const error = shortError(fleetHost.conflictError ?? fleetHost.unreachableReason ?? "host unreachable") || "host unreachable";
      host = { ...base, status: "unreachable", error, targets: hostSkippedTargets(specs, "host_unreachable", "host unreachable") };
    } else if (!fleetHost.isLocal && !fleetHost.hostId) {
      // Without a verified host ID nothing can prove which machine answers the selector.
      host = probeFailed("host identity not verified (no Rex host ID)");
    } else {
      emit({ type: "probe_start", hostId: hostKey(base), hostLabel: base.hostLabel });
      let runner: HostRunner | null = null;
      try {
        runner = createRunner(fleetHost, rexExec, { timeoutMs });
        const inventory = await runner.probeHost(specs, signal);
        if (inventory.probeError !== undefined) {
          host = probeFailed(shortError(inventory.probeError) || "host probe failed");
        } else if (!fleetHost.isLocal && inventory.hostId && inventory.hostId !== fleetHost.hostId) {
          // Never attribute another machine's inventory to this host.
          host = probeFailed("host identity mismatch");
        } else {
          host = {
            ...base, hostId: fleetHost.isLocal ? (base.hostId ?? inventory.hostId) : base.hostId, status: "ok", error: null,
            targets: classifyTargets(specs, inventory, { ...(opts.force ? { force: true } : {}) }),
          };
        }
      } catch (err) {
        host = probeFailed(errorText(err));
      }
      const leftovers = runnerCleanupWarnings(runner);
      if (leftovers && leftovers.length) host.cleanupWarnings = uniqueWarnings(leftovers);
    }
    fleetByPlan.set(host, fleetHost);
    emit({ type: "probe_done", host });
    return host;
  }));
  signal?.throwIfAborted();

  const hosts = settled.map((s, i): HostPlan => {
    if (s.status === "fulfilled") return s.value;
    // Defensive: the mapper catches everything, but never drop a selected host.
    const fleetHost = discovery.hosts[i]!;
    const host: HostPlan = {
      hostLabel: fleetHost.label, selector: fleetHost.selector, hostId: fleetHost.hostId, endpoint: fleetHost.endpoint,
      isLocal: fleetHost.isLocal, status: "probe_failed", error: errorText(s.reason),
      targets: hostSkippedTargets(specs, "probe_error", "host probe failed"),
    };
    fleetByPlan.set(host, fleetHost);
    return host;
  });

  const plan: UpdatePlan = {
    runId: newRunId(now()), createdAt: now().toISOString(), dryRun: opts.dryRun ?? false, hosts,
    discoveryError: discovery.discoveryError ? redactSecrets(discovery.discoveryError) : null,
    warnings: uniqueWarnings(discovery.warnings),
    cleanupWarnings: uniqueWarnings(...hosts.map((h) => h.cleanupWarnings)),
  };
  planContexts.set(plan, { specs, fleet: fleetByPlan });
  emit({ type: "plan_ready", plan });
  return plan;
}

// ---------------------------------------------------------------------------------------------------
// Execution helpers

function planToResult(t: TargetPlan, overrides: Partial<TargetResult> = {}): TargetResult {
  return {
    targetId: t.targetId,
    label: t.label,
    status: t.status,
    reason: t.reason,
    method: t.method,
    note: t.note,
    beforeVersion: t.currentVersion,
    afterVersion: null,
    diskVersion: t.diskVersion,
    displayCommand: t.action ? formatDisplayCommand(t.action) : t.displayCommand,
    exitCode: null,
    durationMs: null,
    logPath: null,
    ...overrides,
  };
}

function hostFailed(status: HostStatus): boolean {
  return status === "unreachable" || status === "probe_failed";
}

export function summarizeReport(report: Pick<UpdateReport, "hosts">): UpdateSummary {
  const summary: UpdateSummary = {
    hostsTotal: report.hosts.length,
    hostsReachable: report.hosts.filter((h) => h.status !== "unreachable").length,
    updated: 0, alreadyLatest: 0, skipped: 0, failed: 0, restartPending: 0,
  };
  for (const host of report.hosts) {
    for (const r of host.results) {
      if (r.status === "updated") summary.updated++;
      else if (r.status === "already_latest") summary.alreadyLatest++;
      else if (r.status === "skipped") summary.skipped++;
      else if (r.status === "failed") summary.failed++;
      else if (r.status === "restart_pending") summary.restartPending++;
    }
  }
  return summary;
}

function abortExitCode(signal: AbortSignal): 130 | 143 {
  const reason: unknown = signal.reason;
  if (reason === "SIGTERM") return 143;
  if (reason && typeof reason === "object") {
    const r = reason as { signal?: unknown; message?: unknown; code?: unknown };
    if (r.signal === "SIGTERM" || r.code === "SIGTERM") return 143;
    if (typeof r.message === "string" && /\bSIGTERM\b/.test(r.message)) return 143;
  }
  return 130;
}

/**
 * The run failed (exit 1) when discovery could not list the whole fleet, a host could not be checked,
 * a target failed, or a temporary session may have been left open. Shared by dry runs and real runs.
 */
export function planOrReportFailed(run: {
  hosts: Array<{ status: HostStatus; targets?: Array<{ status: string }>; results?: Array<{ status: string }> }>;
  discoveryError?: string | null;
  cleanupWarnings?: string[];
}): boolean {
  if (run.discoveryError) return true;
  if ((run.cleanupWarnings?.length ?? 0) > 0) return true;
  return run.hosts.some((h) => hostFailed(h.status)
    || (h.targets ?? []).some((t) => t.status === "failed")
    || (h.results ?? []).some((r) => r.status === "failed"));
}

function computeExitCode(
  run: Pick<UpdateReport, "hosts" | "discoveryError" | "cleanupWarnings">, signal: AbortSignal | undefined,
): 0 | 1 | 130 | 143 {
  if (signal?.aborted) return abortExitCode(signal);
  return planOrReportFailed(run) ? 1 : 0;
}

function finishReport(
  plan: UpdatePlan, hosts: HostReport[], startedAt: Date, finishedAt: Date, dryRun: boolean,
  logDir: string | null, signal: AbortSignal | undefined,
): ExecutedUpdateReport {
  const cleanupWarnings = uniqueWarnings(plan.cleanupWarnings, ...hosts.map((h) => h.cleanupWarnings));
  const base = {
    hosts,
    discoveryError: plan.discoveryError ?? null,
    warnings: uniqueWarnings(plan.warnings),
    cleanupWarnings,
  };
  const report: UpdateReport = {
    runId: plan.runId,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    dryRun,
    exitCode: computeExitCode(base, signal),
    ...base,
  };
  return { ...report, logDir, summary: summarizeReport(report) };
}

function hostReportFrom(
  host: HostPlan, results: TargetResult[], error: string | null = host.error, cleanupWarnings: string[] = [],
): HostReport {
  const warnings = uniqueWarnings(host.cleanupWarnings, cleanupWarnings);
  return {
    hostLabel: host.hostLabel, hostId: host.hostId, endpoint: host.endpoint, isLocal: host.isLocal,
    status: host.status, error, results,
    ...(warnings.length ? { cleanupWarnings: warnings } : {}),
  };
}

/** Serializes async sections so two hosts never prompt at the same time. */
class Mutex {
  private tail: Promise<void> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}

function writeLog(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function formatExecLog(
  host: HostPlan, target: TargetPlan, command: string, r: ExecResult, startedAt: Date,
): string {
  const lines = [
    `host: ${redactHostText(host.hostLabel)}`,
    `target: ${target.targetId}`,
    `method: ${target.method}`,
    `command: ${redactSecrets(command)}`,
    `started: ${startedAt.toISOString()}`,
    `exit code: ${r.exitCode === null ? "none" : r.exitCode}`,
    `timed out: ${r.timedOut ? "yes" : "no"}`,
    `cancelled: ${r.aborted ? "yes" : "no"}`,
    ...(r.transportError ? [`transport error: ${redactSecrets(r.transportError)}`] : []),
    `duration: ${r.durationMs}ms`,
    "--- stdout ---",
    redactSecrets(r.stdout),
    "--- stderr ---",
    redactSecrets(r.stderr),
    "",
  ];
  return lines.join("\n");
}

/** Short reason a command failed, or null when it succeeded. */
function execFailure(r: ExecResult, timeoutMs: number): string | null {
  if (r.aborted) return "cancelled";
  if (r.timedOut) return `timed out after ${Math.round(timeoutMs / 1000)}s`;
  if (r.transportError) return `transport error: ${shortError(r.transportError)}`;
  if (r.exitCode !== 0) {
    const detail = shortError(r.stderr) || shortError(r.stdout);
    return `exit ${r.exitCode === null ? "unknown" : r.exitCode}${detail ? `: ${detail}` : ""}`;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------
// Execution

interface ExecContext {
  opts: ExecuteOptions;
  timeoutMs: number;
  signal: AbortSignal | undefined;
  emit: (event: UpdateEvent) => void;
  logDir: string;
  now: () => Date;
  promptMutex: Mutex;
  confirmRexRestart: ((req: RexRestartConfirmRequest) => Promise<boolean>) | undefined;
  env: NodeJS.ProcessEnv;
  /** Remote temporary sessions that may still be open. A local Rex server step never runs while any remain. */
  pendingRemoteCleanup: () => string[];
  processAncestry: () => ProcessInfo[] | null;
}

interface HostRun {
  host: HostPlan;
  runner: HostRunner | null;
  specs: Map<string, TargetSpec>;
  /** Why planned targets cannot run on this host at all, or null. */
  blocked: string | null;
  /** Cleanup warnings from results, for runners that do not track unresolved sessions themselves. */
  cleanupWarnings: string[];
}

/**
 * One absolute deadline per target, shared by preflight, the update, verification and restart.
 * Time spent waiting for a person to answer a prompt is not counted. `signal` fires on the caller's
 * abort or at the deadline; it is only given to calls that have no timeout of their own.
 */
class TargetClock {
  private deadline: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly expiry = new AbortController();
  readonly signal: AbortSignal;

  constructor(timeoutMs: number, userSignal: AbortSignal | undefined) {
    this.deadline = Date.now() + timeoutMs;
    this.signal = userSignal ? AbortSignal.any([userSignal, this.expiry.signal]) : this.expiry.signal;
    this.arm();
  }

  private arm(): void {
    this.disarm();
    if (this.expiry.signal.aborted) return;
    this.timer = setTimeout(() => this.expiry.abort("deadline"), Math.max(0, this.deadline - Date.now()));
    this.timer.unref?.();
  }

  private disarm(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Milliseconds left, at least 1. */
  remaining(): number {
    return Math.max(1, this.deadline - Date.now());
  }

  expired(): boolean {
    return this.expiry.signal.aborted || Date.now() >= this.deadline;
  }

  /** Run fn (a prompt) without spending the target's budget. */
  async excluding<T>(fn: () => Promise<T>): Promise<T> {
    const started = Date.now();
    this.disarm();
    try {
      return await fn();
    } finally {
      this.deadline += Date.now() - started;
      this.arm();
    }
  }

  dispose(): void {
    this.disarm();
  }
}

const TIMED_OUT = "timed out";

function specFor(run: HostRun, target: TargetPlan): TargetSpec {
  const spec = run.specs.get(target.targetId);
  if (spec) {
    // A folded target carries the other targets' names: they all protect the same installation.
    const aliases = [...new Set([...spec.aliases, ...target.aliases])];
    const memberIds = mergedTargetIdsOf(target).filter((id) => id !== spec.id);
    if (memberIds.length === 0) return aliases.length === spec.aliases.length ? spec : { ...spec, aliases };
    // Each folded member's own worker names and provider count against the surviving target, in
    // preflight and in the guard. Membership comes from the recorded IDs, never the display aliases.
    const own = spec as ScopedTargetSpec;
    const workerNames = new Set(own.workerNames ?? [spec.id, ...spec.aliases]);
    const providers = new Set(own.providers ?? []);
    for (const id of memberIds) {
      const member = run.specs.get(id) as ScopedTargetSpec | undefined;
      if (!member) { workerNames.add(id); continue; }
      for (const n of member.workerNames ?? [member.id, ...member.aliases]) workerNames.add(n);
      for (const p of member.providers ?? []) providers.add(p);
      if (!member.customWrapper && member.cli !== null) providers.add(member.cli);
    }
    const merged: ScopedTargetSpec = { ...spec, aliases, workerNames: [...workerNames], providers: [...providers] };
    return merged;
  }
  return {
    id: target.targetId,
    kind: target.kind,
    cli: null,
    label: target.label,
    command: target.kind === "rex-server" ? "rex" : target.targetId,
    aliases: [...target.aliases],
    customWrapper: target.customWrapper,
  };
}

/** Structured identity of an action. Never the redacted display string. */
function actionIdentity(action: ExecAction | null): string {
  if (action === null) return "null";
  if (action.kind === "rex-archive") {
    return JSON.stringify(["rex-archive", action.channel, action.os, action.arch, action.destPath, action.serviceManager]);
  }
  const env = Object.entries(action.env ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(["argv", action.file, action.args, env, action.cwd ?? null]);
}

function sameInstall(planned: TargetPlan, recheck: TargetPlan): boolean {
  return recheck.method === planned.method && actionIdentity(recheck.action) === actionIdentity(planned.action);
}

function installChanged(target: TargetPlan, recheck: TargetPlan, extra: Partial<TargetResult> = {}): TargetResult {
  return planToResult(target, {
    ...extra,
    status: "skipped", reason: "unknown_install_method",
    note: `install changed since planning (${target.method} -> ${recheck.method}); run update again`,
  });
}

/** Skip reason for an on-host guard refusal. */
function guardSkipReason(reason: string | null): SkipReason {
  const text = reason ?? "";
  if (/no longer installed/i.test(text)) return "not_installed";
  if (/in use|jobs database/i.test(text)) return "in_use";
  if (/custom update command/i.test(text)) return "custom_update_override";
  if (/installation|executable|npm prefix/i.test(text)) return "unknown_install_method";
  return "probe_error";
}

function noteCleanup(run: HostRun, r: ExecResult): void {
  const warning = (r as ExecResult & { cleanupWarning?: unknown }).cleanupWarning;
  if (typeof warning === "string" && warning) run.cleanupWarnings.push(redactSecrets(warning));
}

/** True when the caller did not cancel but this target's deadline passed. */
function deadlinePassed(clock: TargetClock, ctx: ExecContext): boolean {
  return clock.expired() && !ctx.signal?.aborted;
}

async function runCliTarget(run: HostRun, target: TargetPlan, ctx: ExecContext, clock: TargetClock): Promise<TargetResult> {
  const runner = run.runner!;
  const spec = specFor(run, target);
  const sig = ctx.signal ? { signal: ctx.signal } : {};

  // Recheck right before mutating: still installed, same method and action, still idle.
  const pre = await runner.preflightTarget(spec, clock.signal);
  if (deadlinePassed(clock, ctx)) return planToResult(target, { status: "failed", reason: null, note: TIMED_OUT });
  ctx.signal?.throwIfAborted();
  if (!("versionRaw" in pre)) return planToResult(target, { status: "failed", reason: "probe_error", note: "recheck returned no CLI info" });
  const recheck = classifyCliInstall(spec, pre, { ...(ctx.opts.force ? { force: true } : {}) });
  if (recheck.status !== "planned") {
    return planToResult(target, {
      status: recheck.status, reason: recheck.reason, note: recheck.note, beforeVersion: recheck.currentVersion,
    });
  }
  if (!sameInstall(target, recheck) || recheck.action === null) return installChanged(target, recheck);
  // Only a fresh, parsed version is a baseline: never the earlier plan's.
  const beforeVersion = recheck.currentVersion;
  if (beforeVersion === null) {
    return planToResult(target, {
      status: "failed", reason: null, beforeVersion: null,
      note: "could not read the current version before updating; not updated",
    });
  }

  const action = recheck.action;
  const command = formatDisplayCommand(action);
  const logPath = join(ctx.logDir, `${logSlug(hostKey(run.host))}-${logSlug(target.targetId)}.log`);
  const startedAt = ctx.now();
  let r: ExecResult;
  if (runner.execTargetGuarded) {
    // The final installed/ownership/in-use/override check runs in the same on-host process as the update.
    const guarded: GuardedExecResult = await runner.execTargetGuarded(spec, action, {
      expectedRealPath: pre.realPath,
      expectedExecutable: pre.resolvedExecutable ?? null,
      expectedNpmPrefix: pre.npmPrefix,
      ...(ctx.opts.force ? { ignoreInUse: true } : {}),
    }, { timeoutMs: clock.remaining(), ...sig });
    noteCleanup(run, guarded);
    if (guarded.guardPassed === false) {
      const why = guarded.guardReason ? redactSecrets(guarded.guardReason) : "the on-host check refused the update";
      return planToResult(target, {
        status: "skipped", reason: guardSkipReason(why), note: `not updated: ${why}`, beforeVersion, displayCommand: command,
      });
    }
    r = guarded;
  } else {
    r = await runner.execAction(action, { timeoutMs: clock.remaining(), ...sig });
    noteCleanup(run, r);
  }
  writeLog(logPath, formatExecLog(run.host, target, command, r, startedAt));
  const base = { beforeVersion, displayCommand: command, exitCode: r.exitCode, durationMs: r.durationMs, logPath };
  const failure = execFailure(r, ctx.timeoutMs);
  if (failure) return planToResult(target, { ...base, status: "failed", reason: null, note: failure });
  if (deadlinePassed(clock, ctx)) {
    appendFileSync(logPath, "version after: not read (timed out)\n");
    return planToResult(target, { ...base, status: "failed", reason: null, note: `${TIMED_OUT} before the new version could be verified` });
  }

  // The rest of the target's deadline, and its signal, bound the version read.
  const after = await runner.readTargetVersion(spec, {
    miseTool: target.method === "mise" ? pre.miseTool : null,
    binaryPath: pre.resolvedPath,
    timeoutMs: Math.min(clock.remaining(), 30_000),
    signal: clock.signal,
  });
  appendFileSync(logPath, `version after: ${after === null ? "unknown" : redactSecrets(after)}\n`);
  if (after === null && deadlinePassed(clock, ctx)) {
    return planToResult(target, { ...base, status: "failed", reason: null, note: `${TIMED_OUT} before the new version could be verified` });
  }
  const outcome = compareUpdateVersions(beforeVersion, after);
  if (outcome === "unverified") {
    return planToResult(target, { ...base, afterVersion: after, status: "failed", reason: null, note: "could not verify version after update" });
  }
  return planToResult(target, {
    ...base, afterVersion: after, status: outcome, reason: null,
    note: outcome === "updated" ? `${beforeVersion} -> ${after}` : null,
  });
}

/** This process and its ancestors through `ps`, nearest first; null when any step cannot be read. */
export function defaultProcessAncestry(): ProcessInfo[] | null {
  const chain: ProcessInfo[] = [];
  let pid = process.pid;
  for (let i = 0; i < 256 && pid > 1; i++) {
    const r = spawnSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], {
      encoding: "utf8", timeout: 5000, env: { ...process.env, LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"],
    });
    const m = r.status === 0 ? /^\s*(\d+)\s+(.+?)\s*$/.exec(r.stdout.split("\n")[0] ?? "") : null;
    if (!m) return null;
    const ppid = Number(m[1]);
    chain.push({ pid, ppid, comm: m[2]! });
    if (ppid === pid) return null;
    pid = ppid;
  }
  return pid <= 1 ? chain : null;
}

/** A process that is a Rex server or client (by executable name), as ps reports it. */
function isRexProcess(comm: string): boolean {
  const name = comm.split("/").pop() ?? comm;
  return /^rex(?:[ -]server)?$/i.test(name) || /\/Rex(?: Server)?\.app\//.test(comm);
}

/**
 * Why this process may itself be running under the local Rex server, or null when it verifiably is
 * not. A restart of that server would end the process before it can verify and report, so it is
 * deferred. A wrapper can clear REX_SESSION and REX_BLOCK, so the process ancestry is checked too:
 * any ancestor that is the server (by PID) or a Rex process, or an ancestry that cannot be read,
 * counts as running under it.
 */
function coordinatorUnderLocalRex(
  env: NodeJS.ProcessEnv, ancestry: () => ProcessInfo[] | null, serverPid: number | null,
): string | null {
  if (env.REX_SESSION?.trim() || env.REX_BLOCK?.trim()) return "coordinator is running inside this Rex server";
  let chain: ProcessInfo[] | null;
  try {
    chain = ancestry();
  } catch {
    chain = null;
  }
  if (chain === null) return "could not verify that the coordinator runs outside this Rex server";
  for (const p of chain) {
    if (serverPid !== null && (p.pid === serverPid || p.ppid === serverPid)) return "coordinator is running inside this Rex server";
    if (isRexProcess(p.comm)) return "coordinator is running inside this Rex server";
  }
  return null;
}

async function runRexServerTarget(run: HostRun, target: TargetPlan, ctx: ExecContext, clock: TargetClock): Promise<TargetResult> {
  const runner = run.runner!;
  const spec = specFor(run, target);
  const sig = ctx.signal ? { signal: ctx.signal } : {};
  const { opts } = ctx;

  if (run.host.isLocal) {
    const leftovers = ctx.pendingRemoteCleanup();
    if (leftovers.length) {
      return planToResult(target, {
        status: "skipped", reason: null,
        note: "not updated: temporary sessions on other hosts may still be open (see cleanup warnings)",
      });
    }
  }

  // Recheck the install and the session state right before acting.
  const pre = await runner.preflightTarget(spec, clock.signal);
  if (deadlinePassed(clock, ctx)) return planToResult(target, { status: "failed", reason: null, note: TIMED_OUT });
  ctx.signal?.throwIfAborted();
  if (!("runningVersion" in pre)) return planToResult(target, { status: "failed", reason: "probe_error", note: "recheck returned no Rex server info" });
  const recheck = classifyRexServerInstall(pre);
  if (recheck.status !== "planned") {
    return planToResult(target, {
      status: recheck.status, reason: recheck.reason, note: recheck.note,
      beforeVersion: recheck.currentVersion, diskVersion: recheck.diskVersion,
    });
  }
  if (!sameInstall(target, recheck) || recheck.action === null) return installChanged(target, recheck);
  const runningVersion = recheck.currentVersion;
  const diskBefore = recheck.diskVersion;
  // Without both verified versions nothing can later tell an update from no change, or justify a restart.
  if (runningVersion === null || diskBefore === null) {
    return planToResult(target, {
      status: "failed", reason: null, beforeVersion: runningVersion, diskVersion: diskBefore,
      note: `could not read the ${runningVersion === null ? "running" : "installed"} Rex Server version before updating; not updated`,
    });
  }
  const sessions = await runner.queryActiveRexSessions([], clock.signal);
  if (deadlinePassed(clock, ctx)) return planToResult(target, { status: "failed", reason: null, note: TIMED_OUT, beforeVersion: runningVersion });
  ctx.signal?.throwIfAborted();
  const activeSessions = sessions.unknown ? null : sessions.count;
  const sessionStateUnknown = sessions.unknown || sessions.count === null || pre.sessionStateUnknown;
  const busy = sessionStateUnknown || (activeSessions ?? 0) > 0;
  const skipBase = { beforeVersion: runningVersion, diskVersion: diskBefore };
  const busyNote = sessionStateUnknown ? "could not check Rex sessions" : `${activeSessions} active Rex session${activeSessions === 1 ? "" : "s"}`;
  // A disk binary that already differs from the running server stays visible as a pending restart.
  const notTouched = (reason: SkipReason, note: string, pendingWhy: string): TargetResult => {
    if (diskBefore && runningVersion && diskBefore !== runningVersion) {
      return planToResult(target, {
        status: "restart_pending", reason, beforeVersion: runningVersion, afterVersion: diskBefore, diskVersion: diskBefore,
        note: `disk already at ${diskBefore}, running ${runningVersion}; restart skipped (${pendingWhy})`,
      });
    }
    return planToResult(target, { ...skipBase, status: "skipped", reason, note });
  };

  let allowForceRestart = Boolean(opts.yes && opts.forceRexRestart);
  if (busy) {
    if (opts.yes && !opts.forceRexRestart) {
      return notTouched("active_sessions", `${busyNote}; not updated (use --force-rex-restart to update anyway)`, "active sessions");
    }
    if (opts.yes && opts.forceRexRestart) {
      allowForceRestart = true;
    } else {
      const confirm = ctx.confirmRexRestart;
      const ok = confirm ? await clock.excluding(() => ctx.promptMutex.run(() => confirm({
        hostLabel: run.host.hostLabel,
        hostId: hostKey(run.host),
        activeSessions,
        sessionStateUnknown,
        currentVersion: runningVersion,
      }))) : false;
      if (!ok) return notTouched("user_declined", `${busyNote}; restart not confirmed`, "active sessions, not confirmed");
      allowForceRestart = true;
    }
    ctx.signal?.throwIfAborted();
  }

  const action: ExecAction = recheck.action;
  const command = formatDisplayCommand(action);
  const logPath = join(ctx.logDir, `${logSlug(hostKey(run.host))}-${logSlug(target.targetId)}.log`);
  const startedAt = ctx.now();
  const r = await runner.execAction(action, { timeoutMs: clock.remaining(), ...sig });
  noteCleanup(run, r);
  writeLog(logPath, formatExecLog(run.host, target, command, r, startedAt));
  const base = { beforeVersion: runningVersion, displayCommand: command, exitCode: r.exitCode, durationMs: r.durationMs, logPath };
  const failure = execFailure(r, ctx.timeoutMs);
  if (failure) return planToResult(target, { ...base, status: "failed", reason: null, note: failure });
  if (deadlinePassed(clock, ctx)) {
    appendFileSync(logPath, "disk version after: not read (timed out)\n");
    return planToResult(target, { ...base, status: "failed", reason: null, note: `${TIMED_OUT} before the new version could be verified` });
  }

  // Homebrew: the stable link points at the new keg after `brew upgrade`; the probed keg path is stale.
  const stableLinkPath = action.kind === "rex-archive" ? null : (pre.stableLinkPath ?? null);
  const binaryPath = action.kind === "rex-archive" ? action.destPath : (stableLinkPath ?? pre.pathBinaryPath ?? pre.runningBinaryPath);
  const diskVersion = await runner.readTargetVersion(spec, {
    binaryPath, stableLinkPath, timeoutMs: Math.min(clock.remaining(), 30_000), signal: clock.signal,
  });
  appendFileSync(logPath, `disk version after: ${diskVersion === null ? "unknown" : redactSecrets(diskVersion)}\n`);
  if (diskVersion === null) {
    const note = deadlinePassed(clock, ctx) ? `${TIMED_OUT} before the new version could be verified` : "could not verify version after update";
    return planToResult(target, { ...base, diskVersion: null, status: "failed", reason: null, note });
  }
  if (diskVersion === runningVersion) {
    return planToResult(target, { ...base, diskVersion, afterVersion: runningVersion, status: "already_latest", reason: null, note: null });
  }
  const disk = { ...base, diskVersion };
  if (allowForceRestart && run.host.isLocal) {
    const status = await runner.queryRexStatus(clock.signal, Math.min(clock.remaining(), 15_000)).catch(() => null);
    const inside = coordinatorUnderLocalRex(ctx.env, ctx.processAncestry, status?.pid ?? null);
    if (inside !== null) {
      appendFileSync(logPath, `restart: deferred (${inside})\n`);
      return planToResult(target, {
        ...disk, status: "restart_pending", reason: null, afterVersion: runningVersion,
        note: `updated on disk (${diskVersion}); restart deferred (${inside})`,
      });
    }
  }
  if (deadlinePassed(clock, ctx)) {
    appendFileSync(logPath, "restart: not attempted (timed out)\n");
    return planToResult(target, {
      ...disk, status: "failed", reason: null, afterVersion: runningVersion,
      note: `updated on disk (${diskVersion}); ${TIMED_OUT} before the restart`,
    });
  }

  let restart: RexRestartResult;
  try {
    restart = await runner.restartRexServer({
      serviceManager: pre.serviceManager,
      serviceVerified: pre.serviceVerified === true,
      expectedHostId: run.host.hostId ?? pre.hostId,
      expectedVersion: diskVersion,
      previousInstanceId: pre.instanceId,
      forceActiveSessions: allowForceRestart,
      // What is left of this target's one deadline, and its signal (caller abort or deadline).
      timeoutMs: clock.remaining(),
      signal: clock.signal,
    });
  } catch (err) {
    restart = { status: "failed", note: errorText(err), instanceId: null, rexVersion: null };
  }
  appendFileSync(logPath, `restart: ${restart.status}${restart.note ? ` (${redactSecrets(restart.note)})` : ""}\n`);
  switch (restart.status) {
    case "restarted":
      return planToResult(target, {
        ...disk, status: "updated", reason: null, afterVersion: restart.rexVersion ?? diskVersion,
        note: `${runningVersion} -> ${restart.rexVersion ?? diskVersion}`,
      });
    case "skipped_active_sessions":
      return planToResult(target, {
        ...disk, status: "restart_pending", reason: "active_sessions", afterVersion: runningVersion,
        note: `updated on disk (${diskVersion}); restart skipped (session opened)`,
      });
    case "restart_pending":
      return planToResult(target, {
        ...disk, status: "restart_pending", reason: null, afterVersion: runningVersion,
        note: `updated on disk (${diskVersion}); restart pending${restart.note ? ` (${shortError(restart.note)})` : ""}`,
      });
    default:
      return planToResult(target, {
        ...disk, status: "failed", reason: null,
        note: `updated on disk (${diskVersion}); restart failed: ${shortError(restart.note ?? "unknown error") || "unknown error"}`,
      });
  }
}

/** A small redacted log for a target that failed before (or without) running its update. */
function writeFailureLog(run: HostRun, result: TargetResult, ctx: ExecContext): string | null {
  const logPath = join(ctx.logDir, `${logSlug(hostKey(run.host))}-${logSlug(result.targetId)}.log`);
  try {
    writeLog(logPath, [
      `host: ${redactHostText(run.host.hostLabel)}`,
      `target: ${result.targetId}`,
      `method: ${result.method}`,
      "status: failed",
      `reason: ${redactSecrets(result.note ?? result.reason ?? "unknown error")}`,
      `before version: ${result.beforeVersion === null ? "unknown" : redactSecrets(result.beforeVersion)}`,
      `logged: ${ctx.now().toISOString()}`,
      "",
    ].join("\n"));
    return logPath;
  } catch {
    return null;
  }
}

/** Run some of a host's targets in order. One failure never stops the rest. */
async function runTargets(run: HostRun, targets: TargetPlan[], ctx: ExecContext): Promise<TargetResult[]> {
  const results: TargetResult[] = [];
  const key = hostKey(run.host);
  const label = run.host.hostLabel;
  for (const target of targets) {
    let result: TargetResult;
    if (target.status !== "planned") {
      result = planToResult(target);
    } else if (run.runner === null) {
      result = planToResult(target, { status: "failed", reason: "probe_error", note: run.blocked ?? "no runner for this host" });
    } else if (ctx.signal?.aborted) {
      result = planToResult(target, { status: "skipped", reason: null, note: "cancelled before it ran" });
    } else {
      ctx.emit({ type: "target_start", hostId: key, hostLabel: label, targetId: target.targetId, label: target.label, method: target.method });
      const clock = new TargetClock(ctx.timeoutMs, ctx.signal);
      try {
        result = target.kind === "rex-server"
          ? await runRexServerTarget(run, target, ctx, clock)
          : await runCliTarget(run, target, ctx, clock);
      } catch (err) {
        result = ctx.signal?.aborted
          ? planToResult(target, { status: "failed", reason: null, note: "cancelled" })
          : deadlinePassed(clock, ctx)
            ? planToResult(target, { status: "failed", reason: null, note: TIMED_OUT })
            : planToResult(target, { status: "failed", reason: null, note: errorText(err) });
      } finally {
        clock.dispose();
      }
      result = { ...result, note: result.note === null ? null : redactSecrets(result.note) };
    }
    // Every failure has a log, including a target that already failed while the host was planned.
    if (result.status === "failed" && result.logPath === null && (target.status === "planned" || target.status === "failed")) {
      result = { ...result, logPath: writeFailureLog(run, result, ctx) };
    }
    ctx.emit({ type: "target_done", hostId: key, hostLabel: label, result });
    results.push(result);
  }
  return results;
}

function settledResults(
  outcome: PromiseSettledResult<TargetResult[]>, targets: TargetPlan[],
): TargetResult[] {
  if (outcome.status === "fulfilled") return outcome.value;
  const note = errorText(outcome.reason);
  return targets.map((t) => (t.status === "planned" ? planToResult(t, { status: "failed", reason: null, note }) : planToResult(t)));
}

function hostCleanupWarnings(run: HostRun): string[] {
  return uniqueWarnings(runnerCleanupWarnings(run.runner) ?? run.cleanupWarnings);
}

/**
 * Run a plan. Dry runs and declined runs never create logs or run anything. Remote hosts run in
 * parallel with the local host's CLIs; a local Rex server step waits for every remote host, and does
 * not run while a remote temporary session may still be open.
 */
export async function executeUpdates(
  plan: UpdatePlan, opts: ExecuteOptions, deps: RunnerDeps = {},
): Promise<ExecutedUpdateReport> {
  if (opts.forceRexRestart && !opts.yes) throw new UpdateError("--force-rex-restart requires --yes", 2);
  const now = deps.now ?? (() => new Date());
  const emit = emitter(opts.onEvent);
  const signal = opts.signal;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TARGET_TIMEOUT_MS;
  const startedAt = now();

  if (opts.dryRun) {
    const hosts = plan.hosts.map((h) => hostReportFrom(h, h.targets.map((t) => planToResult(t))));
    return finishReport(plan, hosts, startedAt, now(), true, null, signal);
  }

  const anyPlanned = plan.hosts.some((h) => h.targets.some((t) => t.status === "planned"));
  if (!opts.yes && anyPlanned) {
    const ok = deps.confirmPlan ? await deps.confirmPlan(plan) : false;
    if (!ok) {
      const hosts = plan.hosts.map((h) => hostReportFrom(h, h.targets.map((t) => (t.status === "planned"
        ? planToResult(t, { status: "skipped", reason: "user_declined", note: "not confirmed" })
        : planToResult(t)))));
      return finishReport(plan, hosts, startedAt, now(), false, null, signal);
    }
  }
  signal?.throwIfAborted();

  const anyHostFailed = plan.hosts.some((h) => hostFailed(h.status));
  // A target that failed during planning still needs its failure log, even when nothing else runs.
  const anyTargetFailed = plan.hosts.some((h) => h.targets.some((t) => t.status === "failed"));
  if (!anyPlanned && !anyHostFailed && !anyTargetFailed) {
    const hosts = plan.hosts.map((h) => hostReportFrom(h, h.targets.map((t) => planToResult(t))));
    for (const h of hosts) emit({ type: "host_done", host: h });
    return finishReport(plan, hosts, startedAt, now(), false, null, signal);
  }

  const logDir = join(deps.stateDir ?? stateRoot(), "updates", logSlug(plan.runId));
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  chmodSync(logDir, 0o700);

  const context = planContexts.get(plan);
  const config = context ? null : (deps.config ?? loadConfig());
  const specList = withWorkerNames(context?.specs ?? resolveConfiguredTargets(config!));
  const specs = new Map(specList.map((s) => [s.id, s]));
  const rexExec = deps.rexExec ?? createDefaultRexExec();
  const createRunner = deps.createRunner ?? defaultCreateRunner;

  // Hosts that never got planned: one failure log each, so every failure has a log path.
  const failedHostError = new Map<HostPlan, { error: string; logPath: string }>();
  for (const host of plan.hosts) {
    if (!hostFailed(host.status)) continue;
    const logPath = join(logDir, `${logSlug(hostKey(host))}-probe.log`);
    const error = redactSecrets(host.error ?? (host.status === "unreachable" ? "host unreachable" : "host probe failed"));
    writeLog(logPath, [
      `host: ${redactHostText(host.hostLabel)}`,
      `status: ${host.status}`,
      `endpoint: ${host.endpoint === null ? "none" : redactEndpoint(host.endpoint)}`,
      `error: ${error}`,
      "",
    ].join("\n"));
    failedHostError.set(host, { error: `${shortError(error) || host.status} (log: ${logPath})`, logPath });
  }

  const runs = plan.hosts.map((host): HostRun => {
    let runner: HostRunner | null = null;
    let blocked: string | null = null;
    if (!hostFailed(host.status) && host.targets.some((t) => t.status === "planned")) {
      if (!host.isLocal && !host.hostId) {
        blocked = "host identity not verified (no Rex host ID); nothing was run";
      } else {
        const fleetHost = context?.fleet.get(host) ?? fleetHostFromPlan(host);
        runner = createRunner({ ...fleetHost, hostId: host.hostId }, rexExec, { timeoutMs });
      }
    }
    return { host, runner, specs, blocked, cleanupWarnings: [] };
  });

  const remoteRuns = runs.filter((r) => !r.host.isLocal);
  const localRuns = runs.filter((r) => r.host.isLocal);
  const pendingRemoteCleanup = (): string[] => uniqueWarnings(
    ...plan.hosts.filter((h) => !h.isLocal).map((h) => h.cleanupWarnings),
    ...remoteRuns.map(hostCleanupWarnings),
  );

  const ctx: ExecContext = {
    opts, timeoutMs, signal, emit, logDir, now,
    promptMutex: new Mutex(),
    confirmRexRestart: deps.confirmRexRestart,
    env: deps.env ?? process.env,
    pendingRemoteCleanup,
    processAncestry: deps.processAncestry ?? defaultProcessAncestry,
  };

  const reports = new Map<HostPlan, HostReport>();
  const finishHost = (run: HostRun, results: TargetResult[]): void => {
    const failed = failedHostError.get(run.host);
    const finalResults = failed ? results.map((r) => ({ ...r, logPath: r.logPath ?? failed.logPath })) : results;
    const report = hostReportFrom(run.host, finalResults, failed ? failed.error : run.host.error, hostCleanupWarnings(run));
    reports.set(run.host, report);
    emit({ type: "host_done", host: report });
  };

  const remoteDone = Promise.allSettled(remoteRuns.map(async (run) => {
    const outcome = await Promise.allSettled([runTargets(run, run.host.targets, ctx)]);
    finishHost(run, settledResults(outcome[0]!, run.host.targets));
  }));

  // Local CLIs run alongside remotes; the local Rex server step waits for every remote host.
  const localDone = Promise.allSettled(localRuns.map(async (run) => {
    const cliTargets = run.host.targets.filter((t) => t.kind !== "rex-server");
    const rexTargets = run.host.targets.filter((t) => t.kind === "rex-server");
    const cliOutcome = await Promise.allSettled([runTargets(run, cliTargets, ctx)]);
    const cliResults = settledResults(cliOutcome[0]!, cliTargets);
    await remoteDone;
    const rexOutcome = await Promise.allSettled([runTargets(run, rexTargets, ctx)]);
    finishHost(run, [...cliResults, ...settledResults(rexOutcome[0]!, rexTargets)]);
  }));

  await Promise.all([remoteDone, localDone]);

  const hosts = plan.hosts.map((h) => reports.get(h) ?? hostReportFrom(h, h.targets.map((t) => planToResult(t))));
  return finishReport(plan, hosts, startedAt, now(), false, logDir, signal);
}
