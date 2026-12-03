// Shared contracts for `rex-pack update`: targets, probe inventory, structured actions, plans and
// reports, plus the pure helpers every later slice needs (version parsing, secret redaction, slugs).
// This module imports nothing from the rest of src/update, so every other update module can depend on
// it without cycles.

import { createHash } from "node:crypto";
import { z } from "zod";

// ---------------------------------------------------------------------------------------------------
// Targets

/** Agent CLIs that `rex-pack update` knows how to update, in display order. */
export const BUILTIN_CLI_TARGETS = ["claude", "codex", "agy", "pi", "grok", "muse"] as const;
export type BuiltinCliTarget = (typeof BUILTIN_CLI_TARGETS)[number];

/** Canonical target IDs: every built-in CLI plus the Rex server. */
export const REX_SERVER_TARGET = "rex-server" as const;
export type TargetId = BuiltinCliTarget | typeof REX_SERVER_TARGET;

export function isBuiltinCliTarget(value: string): value is BuiltinCliTarget {
  return (BUILTIN_CLI_TARGETS as readonly string[]).includes(value);
}

/** One thing to update on each host, after configured worker names have been folded together. */
export interface TargetSpec {
  /** Canonical target ID, or the configured worker name for a custom wrapper. */
  id: string;
  kind: "cli" | "rex-server";
  /** Built-in CLI behind this target (for a custom wrapper, the CLI it wraps). Null for the Rex server. */
  cli: BuiltinCliTarget | null;
  label: string;
  /** Command the probe resolves on each host (`claude`, never the shipped claude-worker wrapper). */
  command: string;
  /** Configured worker names (variants such as `opus` or `sol`) that run this same CLI. */
  aliases: string[];
  /** A configured wrapper script. Probed for reporting only, never executed or updated. */
  customWrapper: boolean;
}

export const TARGET_STATUSES = [
  "planned", "skipped", "failed", "updated", "already_latest", "restart_pending",
] as const;
export type TargetStatus = (typeof TARGET_STATUSES)[number];

export const INSTALL_METHODS = [
  "native", "mise", "npm", "homebrew", "muse_launcher", "rex_app", "release_archive",
  "system_package", "custom_wrapper", "unknown",
] as const;
export type InstallMethod = (typeof INSTALL_METHODS)[number];

export const SKIP_REASONS = [
  "not_installed", "in_use", "custom_wrapper", "custom_update_override", "unknown_install_method",
  "requires_sudo", "managed_by_rex_app", "probe_error", "active_sessions", "user_declined",
  "host_unreachable",
] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

// ---------------------------------------------------------------------------------------------------
// Structured execution

export const REX_SERVICE_MANAGERS = ["launchd", "systemd-user", "rex-app", "none", "unknown"] as const;
export type RexServiceManager = (typeof REX_SERVICE_MANAGERS)[number];

/**
 * A command to run, never a shell string. Paths and prefixes travel as separate argv entries so no
 * value is ever interpolated into shell text.
 */
export type ExecAction =
  | {
    kind: "argv";
    file: string;
    args: string[];
    /** Environment changes. A null value unsets the variable. */
    env?: Record<string, string | null>;
    cwd?: string;
  }
  | {
    kind: "rex-archive";
    channel: string;
    os: "darwin" | "linux";
    arch: "arm64" | "amd64";
    destPath: string;
    serviceManager: RexServiceManager;
  };

/** Official release manifest for a Rex channel. */
export function rexReleaseManifestUrl(channel: string): string {
  return `https://blob.superlogical.com/api/releases/rex/${encodeURIComponent(channel)}`;
}

const SAFE_SHELL_WORD = /^[A-Za-z0-9_./:=@%+,-]+$/;

function shellQuote(value: string): string {
  return value !== "" && SAFE_SHELL_WORD.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}

const SECRET_ENV_NAME = /(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|AUTH|CREDENTIAL|COOKIE)/i;

/** A human-readable, shell-escaped rendering of an action, with secrets redacted. For display only. */
export function formatDisplayCommand(action: ExecAction): string {
  if (action.kind === "rex-archive") {
    return redactSecrets(
      `install rex ${shellQuote(action.channel)} release (${action.os}-${action.arch}) from `
        + `${rexReleaseManifestUrl(action.channel)} to ${shellQuote(action.destPath)} after SHA-256 check`,
    );
  }
  const parts: string[] = [];
  const env = Object.entries(action.env ?? {});
  const unset = env.filter(([, v]) => v === null).map(([k]) => k);
  const set = env.filter((entry): entry is [string, string] => entry[1] !== null);
  if (unset.length) parts.push("env", ...unset.flatMap((k) => ["-u", shellQuote(k)]));
  for (const [k, v] of set) parts.push(`${k}=${SECRET_ENV_NAME.test(k) ? "***" : shellQuote(v)}`);
  parts.push(shellQuote(action.file), ...action.args.map(shellQuote));
  const line = parts.join(" ");
  return redactSecrets(action.cwd === undefined ? line : `cd ${shellQuote(action.cwd)} && ${line}`);
}

/** Outcome of one bounded child process or remote command. */
export interface ExecResult {
  /** Child exit code; null when it never exited normally (timeout, abort, transport failure, signal). */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  /** Set when Rex or the transport failed, as opposed to the child itself. */
  transportError?: string;
  durationMs: number;
}

/** Runs the local `rex` CLI. Injectable so fleet and runner logic can be tested without Rex. */
export interface RexExec {
  runRex(
    args: string[],
    opts?: {
      timeoutMs?: number;
      signal?: AbortSignal;
      /** Environment changes for this call. A null value unsets the variable (e.g. `REX_SERVER: null`). */
      env?: Record<string, string | null>;
    },
  ): Promise<ExecResult>;
}

// ---------------------------------------------------------------------------------------------------
// Probe inventory

/** What a host probe learned about one CLI. Produced by the probe, consumed by the classifiers. */
export interface CliProbeInfo {
  /** The probe could not inspect this CLI. Never reported as not_installed. */
  probeError?: string;
  installed: boolean;
  /** Path the command resolves to on PATH. */
  resolvedPath: string | null;
  /** Fully resolved path after symlinks (for a mise shim, the path `mise which` returned). */
  realPath: string | null;
  /**
   * The verified executable to invoke (for a mise shim, the unresolved path `mise which` returned).
   * Preferred over `resolvedPath` so an update never runs through a shim.
   */
  resolvedExecutable?: string | null;
  /** Verified absolute path of the `npm` to run for npm-prefix installs; bare `npm` when absent. */
  npmBinaryPath?: string | null;
  /** Raw `--version` output, or null when it was not read. */
  versionRaw: string | null;
  /** The PATH entry is a mise shim or command wrapper. */
  isMiseShim: boolean;
  /** mise tool name that owns the install (`claude`, `antigravity-cli`), or null. */
  miseTool: string | null;
  /** Directory to run `mise upgrade` from when the tool is pinned by a project config. */
  miseCwd?: string | null;
  /** npm prefix that owns the install (`<prefix>/lib/node_modules/<pkg>`), or null. */
  npmPrefix: string | null;
  /** What `npm prefix -g` reports right now on that host. */
  currentNpmGlobalPrefix: string | null;
  /** npm package name, such as `@openai/codex`. */
  npmPackage: string | null;
  npmPrefixWritable: boolean;
  /** Homebrew formula or cask that owns the install, or null. */
  brewFormula: string | null;
  /** Pi's `PI_SELF_UPDATE_COMMAND` or `selfUpdateCommand` setting, when one is configured. */
  piSelfUpdateOverride: string | null;
  /** `muse` is Muse's bash launcher. */
  isMuseLauncher: boolean;
  /** A process or active rex-pack job is using this CLI. */
  inUse: boolean;
  /** Short reason, such as `2 running processes` or `rex-pack job abc`. Never raw command lines. */
  inUseReason: string | null;
  /** The in-use check itself failed, so idleness is not known. */
  inUseUnknown: boolean;
  /** The probe saw this as a configured wrapper script. */
  customWrapper?: boolean;
}

export interface RexServerProbeInfo {
  probeError?: string;
  installed: boolean;
  runningVersion: string | null;
  diskVersion: string | null;
  runningBinaryPath: string | null;
  pathBinaryPath: string | null;
  /** Stable PATH or prefix link (such as Homebrew's `bin/rex`), as opposed to the version-specific keg. */
  stableLinkPath?: string | null;
  instanceId: string | null;
  hostId: string | null;
  channel: string | null;
  os: "darwin" | "linux" | "freebsd" | "unknown";
  arch: "arm64" | "amd64" | "unknown";
  isRexAppManaged: boolean;
  brewFormula: string | null;
  isSystemPackage: boolean;
  binaryWritable: boolean;
  /** The `rex` on PATH is the same file as the running server binary. */
  binaryMatchesRunning: boolean;
  serviceManager: RexServiceManager;
  /** The loaded service was verified to own the running PID and to restart it. */
  serviceVerified?: boolean;
  activeSessions: number | null;
  sessionStateUnknown: boolean;
}

/** Everything one probe run learned about a host. */
export interface HostInventory {
  hostId: string | null;
  hostLabel: string;
  os: RexServerProbeInfo["os"];
  arch: RexServerProbeInfo["arch"];
  /** Keyed by target ID (built-in CLI or custom wrapper name). */
  clis: Record<string, CliProbeInfo>;
  rexServer: RexServerProbeInfo;
  /** The whole probe failed; per-target info may be missing. */
  probeError?: string;
}

// ---------------------------------------------------------------------------------------------------
// Plans and reports (internal shapes)

export interface TargetPlan {
  targetId: string;
  kind: "cli" | "rex-server";
  label: string;
  aliases: string[];
  customWrapper: boolean;
  status: "planned" | "skipped" | "failed";
  method: InstallMethod;
  /** Why the target is skipped or failed; null when planned. */
  reason: SkipReason | null;
  note: string | null;
  /** Internal only. Stripped by every public serializer. */
  action: ExecAction | null;
  displayCommand: string | null;
  /** Parsed version before the update (for the Rex server, the running version). */
  currentVersion: string | null;
  /** Rex server only: parsed version of the binary on disk. Null for CLIs. */
  diskVersion: string | null;
  /** Rex server only: restarting would interrupt sessions, or session state is unknown. */
  needsRestartConfirm: boolean;
}

export type HostStatus = "ok" | "unreachable" | "probe_failed";

export interface HostPlan {
  hostLabel: string;
  /** Selector for `rex -S`, or null for the local host. */
  selector: string | null;
  hostId: string | null;
  endpoint: string | null;
  isLocal: boolean;
  status: HostStatus;
  error: string | null;
  targets: TargetPlan[];
  /** Temporary sessions or other leftovers this run could not clean up on the host. */
  cleanupWarnings?: string[];
}

export interface UpdatePlan {
  runId: string;
  createdAt: string;
  dryRun: boolean;
  hosts: HostPlan[];
  /** Fleet discovery failed (for example `rex hosts --json`), so the host list is incomplete. */
  discoveryError?: string | null;
  warnings?: string[];
  cleanupWarnings?: string[];
}

export interface TargetResult {
  targetId: string;
  label: string;
  status: TargetStatus;
  reason: SkipReason | null;
  method: InstallMethod;
  note: string | null;
  beforeVersion: string | null;
  afterVersion: string | null;
  diskVersion: string | null;
  displayCommand: string | null;
  exitCode: number | null;
  durationMs: number | null;
  logPath: string | null;
}

export interface HostReport {
  hostLabel: string;
  hostId: string | null;
  endpoint: string | null;
  isLocal: boolean;
  status: HostStatus;
  error: string | null;
  results: TargetResult[];
  cleanupWarnings?: string[];
}

export interface UpdateReport {
  runId: string;
  startedAt: string;
  finishedAt: string;
  dryRun: boolean;
  exitCode: 0 | 1 | 2 | 130 | 143;
  hosts: HostReport[];
  discoveryError?: string | null;
  warnings?: string[];
  cleanupWarnings?: string[];
}

// ---------------------------------------------------------------------------------------------------
// Public JSON shapes

const nullableString = z.string().nullable();

export const PublicTargetPlanSchema = z.object({
  targetId: z.string(),
  kind: z.enum(["cli", "rex-server"]),
  label: z.string(),
  aliases: z.array(z.string()),
  customWrapper: z.boolean(),
  status: z.enum(["planned", "skipped", "failed"]),
  method: z.enum(INSTALL_METHODS),
  reason: z.enum(SKIP_REASONS).nullable(),
  note: nullableString,
  displayCommand: nullableString,
  currentVersion: nullableString,
  diskVersion: nullableString,
  needsRestartConfirm: z.boolean(),
});
export type PublicTargetPlan = z.infer<typeof PublicTargetPlanSchema>;

const HostStatusSchema = z.enum(["ok", "unreachable", "probe_failed"]);

export const PublicHostPlanSchema = z.object({
  hostLabel: z.string(),
  selector: nullableString,
  hostId: nullableString,
  endpoint: nullableString,
  isLocal: z.boolean(),
  status: HostStatusSchema,
  error: nullableString,
  targets: z.array(PublicTargetPlanSchema),
  cleanupWarnings: z.array(z.string()).optional(),
});
export type PublicHostPlan = z.infer<typeof PublicHostPlanSchema>;

export const UpdatePlanSchema = z.object({
  runId: z.string(),
  createdAt: z.string(),
  dryRun: z.boolean(),
  hosts: z.array(PublicHostPlanSchema),
  discoveryError: nullableString.optional(),
  warnings: z.array(z.string()).optional(),
  cleanupWarnings: z.array(z.string()).optional(),
});
export type PublicUpdatePlan = z.infer<typeof UpdatePlanSchema>;

export const TargetResultSchema = z.object({
  targetId: z.string(),
  label: z.string(),
  status: z.enum(TARGET_STATUSES),
  reason: z.enum(SKIP_REASONS).nullable(),
  method: z.enum(INSTALL_METHODS),
  note: nullableString,
  beforeVersion: nullableString,
  afterVersion: nullableString,
  diskVersion: nullableString,
  displayCommand: nullableString,
  exitCode: z.number().int().nullable(),
  durationMs: z.number().nullable(),
  logPath: nullableString,
});

export const HostReportSchema = z.object({
  hostLabel: z.string(),
  hostId: nullableString,
  endpoint: nullableString,
  isLocal: z.boolean(),
  status: HostStatusSchema,
  error: nullableString,
  results: z.array(TargetResultSchema),
  cleanupWarnings: z.array(z.string()).optional(),
});

export const UpdateReportSchema = z.object({
  runId: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  dryRun: z.boolean(),
  exitCode: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(130), z.literal(143)]),
  hosts: z.array(HostReportSchema),
  discoveryError: nullableString.optional(),
  warnings: z.array(z.string()).optional(),
  cleanupWarnings: z.array(z.string()).optional(),
});
export type PublicUpdateReport = z.infer<typeof UpdateReportSchema>;

const redactNullable = (value: string | null): string | null => (value === null ? null : redactSecrets(value));

/** Drop credentials (`user:pass@`), query and fragment from an endpoint URL. */
export function redactEndpoint(endpoint: string): string;
export function redactEndpoint(endpoint: string | null): string | null;
export function redactEndpoint(endpoint: string | null): string | null {
  if (endpoint === null) return null;
  const trimmed = endpoint.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const path = url.pathname === "/" ? "" : url.pathname;
      return redactSecrets(`${url.protocol}//${url.host}${path}`);
    } catch { /* fall through to the textual form */ }
  }
  return redactSecrets(trimmed
    .replace(/[?#].*$/s, "")
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)?[^\s/@]*@/i, "$1"));
}

/** A value that is (or contains) an endpoint: a URL, `user@host`, or anything with a query or fragment. */
function looksLikeEndpoint(value: string): boolean {
  return /:\/\/|@|[?#]/.test(value);
}

/**
 * Redact a host label or `rex -S` selector for display: endpoint-shaped values lose credentials,
 * query and fragment, and every value is masked for secrets.
 */
export function redactHostText(value: string): string;
export function redactHostText(value: string | null): string | null;
export function redactHostText(value: string | null): string | null {
  if (value === null) return null;
  return looksLikeEndpoint(value) ? redactEndpoint(value) : redactSecrets(value);
}

const redactList = (values: string[] | undefined): string[] | undefined =>
  values === undefined ? undefined : values.map(redactSecrets);

/** Public JSON for one target plan: the internal ExecAction is removed and free text redacted. */
export function toPublicTargetPlan(plan: TargetPlan): PublicTargetPlan {
  return PublicTargetPlanSchema.parse({
    targetId: plan.targetId,
    kind: plan.kind,
    label: plan.label,
    aliases: [...plan.aliases],
    customWrapper: plan.customWrapper,
    status: plan.status,
    method: plan.method,
    reason: plan.reason,
    note: redactNullable(plan.note),
    displayCommand: plan.displayCommand === null ? null
      : plan.action ? formatDisplayCommand(plan.action) : redactSecrets(plan.displayCommand),
    currentVersion: redactNullable(plan.currentVersion),
    diskVersion: redactNullable(plan.diskVersion),
    needsRestartConfirm: plan.needsRestartConfirm,
  });
}

export function toPublicHostPlan(host: HostPlan): PublicHostPlan {
  return PublicHostPlanSchema.parse({
    hostLabel: redactHostText(host.hostLabel),
    selector: redactHostText(host.selector),
    hostId: host.hostId,
    endpoint: redactEndpoint(host.endpoint),
    isLocal: host.isLocal,
    status: host.status,
    error: redactNullable(host.error),
    targets: host.targets.map(toPublicTargetPlan),
    ...(host.cleanupWarnings === undefined ? {} : { cleanupWarnings: redactList(host.cleanupWarnings) }),
  });
}

/** Optional run-level fields, emitted only when the internal shape carries them, always redacted. */
function publicRunExtras(run: Pick<UpdatePlan, "discoveryError" | "warnings" | "cleanupWarnings">): {
  discoveryError?: string | null; warnings?: string[]; cleanupWarnings?: string[];
} {
  const out: { discoveryError?: string | null; warnings?: string[]; cleanupWarnings?: string[] } = {};
  if (run.discoveryError !== undefined) out.discoveryError = redactNullable(run.discoveryError);
  if (run.warnings !== undefined) out.warnings = redactList(run.warnings)!;
  if (run.cleanupWarnings !== undefined) out.cleanupWarnings = redactList(run.cleanupWarnings)!;
  return out;
}

export function toPublicUpdatePlan(plan: UpdatePlan): PublicUpdatePlan {
  return UpdatePlanSchema.parse({
    runId: plan.runId,
    createdAt: plan.createdAt,
    dryRun: plan.dryRun,
    hosts: plan.hosts.map(toPublicHostPlan),
    ...publicRunExtras(plan),
  });
}

export function toPublicUpdateReport(report: UpdateReport): PublicUpdateReport {
  return UpdateReportSchema.parse({
    runId: report.runId,
    startedAt: report.startedAt,
    finishedAt: report.finishedAt,
    dryRun: report.dryRun,
    exitCode: report.exitCode,
    hosts: report.hosts.map((host) => ({
      hostLabel: redactHostText(host.hostLabel),
      hostId: host.hostId,
      endpoint: redactEndpoint(host.endpoint),
      isLocal: host.isLocal,
      status: host.status,
      error: redactNullable(host.error),
      results: host.results.map((r) => ({
        targetId: r.targetId,
        label: r.label,
        status: r.status,
        reason: r.reason,
        method: r.method,
        note: redactNullable(r.note),
        beforeVersion: redactNullable(r.beforeVersion),
        afterVersion: redactNullable(r.afterVersion),
        diskVersion: redactNullable(r.diskVersion),
        displayCommand: redactNullable(r.displayCommand),
        exitCode: r.exitCode,
        durationMs: r.durationMs,
        logPath: r.logPath,
      })),
      ...(host.cleanupWarnings === undefined ? {} : { cleanupWarnings: redactList(host.cleanupWarnings) }),
    })),
    ...publicRunExtras(report),
  });
}

// ---------------------------------------------------------------------------------------------------
// Versions

const ANSI = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;
const VERSION_CORE = String.raw`v?(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z.-]+)?)`;

/**
 * The only line shapes accepted as each target's version: a bare version line, or the target's own
 * prefix followed by a version. Anything else (diagnostics such as `Requires Node >= 22.0.0`) is ignored.
 */
const VERSION_PREFIXES: Record<TargetId, string> = {
  claude: String.raw`(?:claude(?:[- ]code)?\s+)?`,
  codex: String.raw`(?:codex(?:-cli)?\s+)?`,
  agy: String.raw`(?:(?:agy|antigravity(?:-cli)?)\s+)?`,
  pi: String.raw`(?:pi(?:-coding-agent)?\s+)?`,
  grok: String.raw`(?:grok(?:-cli)?\s+)?`,
  muse: String.raw`(?:muse(?:\s+code)?\s+)?`,
  "rex-server": String.raw`(?:rex(?:\s+version)?\s+)?`,
};

/** What may follow the version on the same line. */
const VERSION_SUFFIXES: Record<TargetId, string> = {
  claude: String.raw`(?:\s+\(Claude Code\))?`,
  codex: "",
  agy: "",
  pi: "",
  // grok 1.0.97 (abc1234) [stable]
  grok: String.raw`(?:\s+\([0-9A-Za-z._-]+\))?(?:\s+\[[0-9A-Za-z._-]+\])?`,
  // Muse Code 1.4.26 (the build form is handled separately)
  muse: "",
  "rex-server": "",
};

/**
 * Pull a comparable version out of a CLI's `--version` output (or `rex version`). Only a clean
 * version line in the target's own format counts; a version number inside some other diagnostic is
 * never taken as the target's version. Returns null when no line matches.
 *
 *   claude  2.1.334 (Claude Code)                       -> 2.1.334
 *   codex   codex-cli 0.172.0                           -> 0.172.0
 *   agy     1.5.21                                      -> 1.5.21
 *   pi      1.6.1                                       -> 1.6.1
 *   grok    grok 1.0.97 (abc1234) [stable]              -> 1.0.97
 *   muse    Muse Code 1.4.25 (1.4.25-R9361.1)           -> 1.4.25-R9361.1 (the build is what changes)
 *   rex     rex 0.1.0-preview.25                        -> 0.1.0-preview.25
 */
export function parseVersion(target: TargetId, raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const lines = raw.replace(ANSI, "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (target === "muse") {
    for (const line of lines) {
      const build = /^(?:muse(?:\s+code)?\s+)?v?(\d+\.\d+\.\d+)\s*\(\s*(\1-[0-9A-Za-z.-]+)\s*\)$/i.exec(line);
      if (build) return build[2]!;
    }
  }
  const prefix = VERSION_PREFIXES[target];
  const suffix = VERSION_SUFFIXES[target];
  if (prefix === undefined || suffix === undefined) return null;
  const pattern = new RegExp(`^${prefix}${VERSION_CORE}${suffix}$`, "i");
  for (const line of lines) {
    const match = pattern.exec(line);
    if (match) return match[1]!;
  }
  return null;
}

/** Compare parsed versions from before and after an update. Unknown on either side is never "already latest". */
export function compareUpdateVersions(
  before: string | null, after: string | null,
): "updated" | "already_latest" | "unverified" {
  if (before === null || after === null || before === "" || after === "") return "unverified";
  return before === after ? "already_latest" : "updated";
}

// ---------------------------------------------------------------------------------------------------
// Secret redaction

const MASK = "***";

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // Credentials in URLs: https://user:pass@host -> https://***@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@?#]+@/gi, `$1${MASK}@`],
  // Headers.
  [/\b((?:Proxy-)?Authorization)(\s*:\s*)[^\r\n]*/gi, `$1$2${MASK}`],
  [/\b((?:Set-)?Cookie)(\s*:\s*)[^\r\n]*/gi, `$1$2${MASK}`],
  [/\b(X-API-Key|X-Auth-Token|Api-Key)(\s*:\s*)[^\s,;]+/gi, `$1$2${MASK}`],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, `$1 ${MASK}`],
  // Well-known token formats.
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, MASK],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}/g, MASK],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, MASK],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, MASK],
  [/\bxox[abprs]-[A-Za-z0-9-]{8,}/g, MASK],
  [/\bAKIA[0-9A-Z]{16}\b/g, MASK],
  [/\b(?:sk|pk)[-_][A-Za-z0-9_-]{8,}/g, MASK],
  // key=value and key: value for secret-looking keys, including quoted JSON keys.
  [
    /\b((?:[A-Za-z0-9]+[_.-])*(?:token|secret|password|passwd|api[_-]?key|apikey|access[_-]?key|auth))\b(["']?)(\s*[=:]\s*)(["']?)(?!\*\*\*)[^\s"'&,;}]+/gi,
    `$1$2$3$4${MASK}`,
  ],
];

/**
 * An HTTP(S) or SSH URL embedded in free text: scheme, optional userinfo, host and path, then an
 * optional query and fragment. Redaction keeps only scheme, host and path, so a transport error or
 * log line can never carry URL credentials or a signed query
 * (`https://user:pass@host/path?sig=abc#frag` -> `https://host/path`).
 */
const EMBEDDED_URL = /\b((?:https?|ssh):\/\/)(?:[^\s'"<>/?#]*@)?([^\s'"<>?#]*)(?:[?#][^\s'"<>]*)?/gi;

/** Strip terminal escapes, drop URL credentials, queries and fragments, and mask anything that looks like a credential. */
export function redactSecrets(text: string): string {
  let out = text.replace(ANSI, "").replace(EMBEDDED_URL, "$1$2");
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Misc

/**
 * A deterministic, filesystem-safe name part: lowercase `[a-z0-9._-]`, never `.`/`..` or hidden. When
 * the input had to change, a short hash keeps distinct inputs from colliding.
 */
export function logSlug(part: string): string {
  const cleaned = part.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/-{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "").slice(0, 48).replace(/[-.]+$/g, "");
  if (cleaned === part && cleaned !== "") return cleaned;
  const hash = createHash("sha256").update(part).digest("hex").slice(0, 8);
  return cleaned ? `${cleaned}-${hash}` : hash;
}

/** A user-facing error with the exit code it should produce (2 for bad input). */
export class UpdateError extends Error {
  readonly exitCode: 1 | 2;
  constructor(message: string, exitCode: 1 | 2 = 2) {
    super(message);
    this.name = "UpdateError";
    this.exitCode = exitCode;
  }
}
