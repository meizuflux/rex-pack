// Workers: which agent CLI to start, and how.
//
// rex-pack does not keep a list of models. A worker runs on its CLI's own default model unless the
// user picks one (per launch with -m, or as a saved default in the config file), and the model ID is
// passed through untouched. What rex-pack does need per CLI is small and stable: the driver kind
// (startup dialogs and Rex status), and how to pass a model and an extra writable folder.
//
// A worker must report its state to Rex (the Program Status Protocol), since that is how wait knows
// a pane turn finished. claude, codex, agy, and muse do natively, and the driver knows their
// startup dialogs. pi does through an extension rex-pack ships, and runs as a generic agent (no
// --kind). Any wrapper script or variant of these runs through the config file (`use`).

import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { workerConfig, type Approvals, type Config, type WorkerConfig } from "./config.ts";
import type { HostSpec } from "./host/protocol.ts";

export const CLAUDE_WORKER = fileURLToPath(new URL("../libexec/claude-worker", import.meta.url));
/** Pi extension that reports Pi's state to Rex (Pi has no built-in Rex status). */
export const PI_REX_STATUS = fileURLToPath(new URL("../extensions/pi-rex-status.ts", import.meta.url));
export const grokAcp = {
  args: ["agent", "stdio"],
  cachedAuthMethod: "cached_token",
  signInHint: "Sign in with `grok`.",
  reportWriteTarget: (input: Record<string, unknown>) =>
    input.variant === "Write" || input.variant === "SearchReplace" ? input.file_path : undefined,
} as const;

export const opencodeAcp = {
  args: ["acp"],
  signInHint: "Run `opencode auth login` to sign in.",
  addJobDirectory: true,
  // OpenCode's built-in write/edit tools put the target in rawInput.path. A custom tool with the
  // same shape is not a known built-in operation, so it must still ask.
  reportWriteTools: ["write", "edit", "patch"],
  reportWriteTarget: (input: Record<string, unknown>) =>
    typeof input.path === "string" ? input.path : undefined,
} as const;

/** The driver's --kind values. */
export type Kind = "claude" | "codex" | "grok" | "gemini" | "muse";

export interface Adapter {
  /** Built-in worker name (the CLI it starts). */
  name: string;
  label: string;
  /** Driver kind for known startup dialogs; omitted for a generic agent that reports Rex status itself. */
  kind?: Kind;
  command: string;
  structured?: HostSpec["provider"];
  /** Flag that selects a model, when this CLI has one rex-pack knows. */
  modelFlag?: string;
  /** Map the selected effort to pane arguments. */
  effortArgs?: (effort: string) => string[];
  /** Check a speed value before any pane opens. */
  validateSpeed?: (speed: string) => void;
  /** Map the selected speed to pane arguments. Present only when the CLI has a speed setting. */
  speedArgs?: (speed: string) => string[];
  /** Map the approval setting to pane arguments, honoring explicit native arguments. */
  approvalArgs?: (approvals: Approvals, args: string[]) => string[];
  /** Set when the agent cannot honor `approvals: ask`. */
  neverAsks?: boolean;
  /** Set when rex-pack drives this worker only through its structured mode, with no pane fallback. */
  structuredOnly?: boolean;
  /** Args that make the job folder writable, so the worker can write its report there. */
  jobDirArgs?: (jobDir: string) => string[];
  /** Fixed args for every launch. */
  args: string[];
  /** Whether wait may approve the worker's own writes inside the job folder (the driver knows claude and agy prompts). */
  approveWritesInJobDir: boolean;
  /** Has a live round trip been run with this CLI? */
  tested: boolean;
}

function hasFlag(args: string[], ...flags: string[]): boolean {
  return args.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
}

function codexApprovalArgs(approvals: Approvals, args: string[]): string[] {
  const policySet = hasFlag(args, "--ask-for-approval") || args.some((arg) => /^-a/.test(arg))
    || args.some((arg, i) => /^(?:-c|--config)\s*=?\s*approval_policy\s*=/.test(`${arg} ${args[i + 1] ?? ""}`));
  const reviewerSet = hasFlag(args, "--approve-for-me")
    || args.some((arg, i) => /^(?:-c|--config)\s*=?\s*approvals_reviewer\s*=/.test(`${arg} ${args[i + 1] ?? ""}`));
  return [
    ...(policySet ? [] : ["-a", "on-request"]),
    ...(approvals === "auto" && !policySet && !reviewerSet ? ["--approve-for-me"] : []),
  ];
}

export const adapters: Record<string, Adapter> = {
  claude: {
    name: "claude",
    label: "Claude Code",
    kind: "claude",
    // The wrapper removes credential overrides before Claude starts.
    command: CLAUDE_WORKER,
    structured: "claude",
    modelFlag: "--model",
    effortArgs: (effort) => ["--effort", effort],
    // Claude fast mode is a boolean setting. The pane launcher adds the --settings argument itself,
    // after it has refused any --settings the user passed.
    validateSpeed: (speed) => {
      if (speed !== "fast") throw new Error("Claude speed must be fast (Claude offers fast mode only)");
    },
    speedArgs: () => [],
    approvalArgs: (approvals, args) => approvals === "auto" && !hasFlag(args, "--permission-mode")
      ? ["--permission-mode", "auto"] : [],
    jobDirArgs: (d) => ["--add-dir", d],
    args: [],
    approveWritesInJobDir: true,
    tested: true,
  },
  codex: {
    name: "codex",
    label: "Codex",
    kind: "codex",
    command: "codex",
    structured: "codex",
    modelFlag: "-m",
    effortArgs: (effort) => ["-c", `model_reasoning_effort=${effort}`],
    // A TOML string, so "true" or "1" are never read as a boolean or number.
    speedArgs: (speed) => ["-c", `service_tier=${JSON.stringify(speed)}`],
    approvalArgs: codexApprovalArgs,
    jobDirArgs: (d) => ["--add-dir", d],
    // workspace-write lets codex write in its cwd and the job folder without asking; anything else
    // goes through on-request approval.
    args: ["-s", "workspace-write"],
    approveWritesInJobDir: false,
    tested: true,
  },
  agy: {
    name: "agy",
    label: "Antigravity (Google Neon and other Gemini models)",
    kind: "gemini",
    command: "agy",
    modelFlag: "--model",
    approvalArgs: (approvals, args) => approvals === "auto" && !hasFlag(args, "--mode") ? ["--mode", "auto"] : [],
    jobDirArgs: (d) => ["--add-dir", d],
    args: [],
    approveWritesInJobDir: true,
    tested: true,
  },
  grok: {
    name: "grok",
    label: "Grok Build",
    kind: "grok",
    command: "grok",
    structured: "grok",
    // Legacy pane flags. ACP selects model and effort through session config.
    modelFlag: "-m",
    effortArgs: (effort) => ["--reasoning-effort", effort],
    approvalArgs: (approvals, args) => approvals === "auto" && !hasFlag(args, "--permission-mode", "--always-approve")
      ? ["--permission-mode", "auto"] : [],
    // No jobDirArgs: grok 1.0.92 lists --add-dir, but its session refuses extra folders.
    args: [],
    // Grok 1.0.92's ACP mode runs commands and writes files without asking, even with
    // --permission-mode default or plan.
    neverAsks: true,
    approveWritesInJobDir: false,
    tested: true,
  },
  opencode: {
    name: "opencode",
    label: "OpenCode",
    command: "opencode",
    structured: "opencode",
    // The pane path cannot select effort, and OpenCode's TUI does not report Rex status.
    structuredOnly: true,
    // ACP selects model and effort; the pane form is documented for completeness.
    modelFlag: "-m",
    args: [],
    // OpenCode's permission rules decide when it asks. rex-pack cannot force ask-first for all
    // tools, so it refuses `approvals: ask` rather than promise a gate OpenCode does not enforce.
    neverAsks: true,
    approveWritesInJobDir: false,
    tested: true,
  },
  pi: {
    name: "pi",
    label: "Pi (any model Pi is set up for, local ones included)",
    command: "pi",
    modelFlag: "--model",
    effortArgs: (effort) => ["--thinking", effort],
    // Pi has no folder sandbox or approval prompts, so the job folder is writable as is. It also
    // acts with your full user permissions: give it only tasks you would run yourself.
    args: ["--extension", PI_REX_STATUS],
    // Pi has no approval prompts.
    neverAsks: true,
    approveWritesInJobDir: false,
    tested: true,
  },
  muse: {
    name: "muse",
    label: "Muse",
    kind: "muse",
    command: "muse",
    structured: "muse",
    modelFlag: "--model",
    effortArgs: (effort) => ["--reasoning-effort", effort],
    args: [],
    approveWritesInJobDir: false,
    tested: true,
  },
};

const aliases: Record<string, string> = {
  "claude-code": "claude",
  neon: "agy",
  gemini: "agy",
  antigravity: "agy",
};

/** The model a worker runs when none is picked: whatever its CLI is set up to use. */
export const CLI_DEFAULT = "cli-default";

/** Effective retry behavior for a job: retry after a usage limit resets, resume after an interruption. */
export interface RetryPolicy {
  usageLimits: boolean;
  afterInterruption: boolean;
}
/** Retry settings given for one launch (CLI flags). Omitted fields fall back to the saved config. */
export type RetryOverrides = Partial<RetryPolicy>;

export interface Worker {
  /** Name the user asked for (built-in or from the config file). */
  name: string;
  adapter: Adapter;
  command: string;
  /** Picked model, or null for the CLI's own default. */
  model: string | null;
  effort: string | null;
  speed: string | null;
  approvals: Approvals;
  transport: "pane" | "structured";
  launchDetail: string | null;
  /** Advice about args that were read as settings, or null. Also part of launchDetail. */
  migration: string | null;
  retry: RetryPolicy;
  /** Args after `--` for the driver. */
  args: (jobDir: string) => string[];
}

function adapterFor(name: string): Adapter | undefined {
  return adapters[aliases[name] ?? name];
}

/** Decode a TOML double-quoted string, including \\uXXXX and \\UXXXXXXXX escapes. Undefined when malformed. */
function tomlBasicString(text: string): string | undefined {
  if (text.length < 2 || !text.startsWith('"') || !text.endsWith('"')) return undefined;
  const simple: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };
  const body = text.slice(1, -1);
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === '"') return undefined;
    if (ch.charCodeAt(0) < 0x20 && ch !== "\t") return undefined;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const esc = body[++i];
    if (esc === undefined) return undefined;
    if (esc in simple) {
      out += simple[esc];
    } else if (esc === "u" || esc === "U") {
      const len = esc === "u" ? 4 : 8;
      const hex = body.slice(i + 1, i + 1 + len);
      if (hex.length !== len || !/^[0-9A-Fa-f]+$/.test(hex)) return undefined;
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return undefined;
      out += String.fromCodePoint(cp);
      i += len;
    } else {
      return undefined;
    }
  }
  return out;
}

/** Decode the value of a Codex `-c service_tier=VALUE` override, which is TOML. */
function tomlString(raw: string, source: string): string {
  const text = raw.trim();
  let decoded: string | undefined;
  if (text.startsWith('"')) {
    decoded = tomlBasicString(text);
  } else if (text.length >= 2 && text.startsWith("'") && text.endsWith("'") && !text.slice(1, -1).includes("'")) {
    decoded = text.slice(1, -1);
  } else if (/^[A-Za-z0-9_.-]+$/.test(text)) {
    decoded = text;
  }
  if (!decoded) throw new Error(`${source} sets service_tier to ${raw}, which rex-pack cannot read as a string; use a plain value like priority or move it to the speed setting`);
  return decoded;
}

function claudeFastMode(raw: string): boolean {
  try {
    const value: unknown = JSON.parse(raw);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const keys = Object.keys(value);
    return keys.length === 1 && keys[0] === "fastMode" && (value as Record<string, unknown>).fastMode === true;
  } catch {
    return false;
  }
}

interface Migrated {
  effort: string | undefined;
  speed: string | undefined;
  /** Args left after the migrated settings are removed. */
  args: string[];
  effortPairs: string[][];
  speedPairs: string[][];
}

/** The effort and speed a worker saves, as fields or as legacy args that rex-pack now reads. */
function configuredSettings(name: string, provider: string, config?: WorkerConfig, speedOnly = false, skipSpeed = false): Migrated {
  const args = config?.args ?? [];
  const remaining: string[] = [];
  const effortPairs: string[][] = [];
  const speedPairs: string[][] = [];
  let effort = speedOnly ? undefined : config?.effort;
  let speed = skipSpeed ? undefined : config?.speed;
  let argsSpeed: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === "--") {
      remaining.push(...args.slice(i));
      break;
    }
    const value = args[i + 1];
    let legacy: string | undefined;
    let legacySpeed: string | undefined;
    let used = 2;
    if (speedOnly) {
      // Effort is not read, so an unrelated effort conflict cannot fail the caller.
    } else if (provider === "claude" && flag === "--effort" && value && !value.startsWith("-")) legacy = value;
    if (speedOnly) {
      // see above
    } else if (provider === "codex" && flag === "-c") legacy = value?.match(/^model_reasoning_effort=(.+)$/)?.[1];
    if (!speedOnly && provider === "grok" && (flag === "--reasoning-effort" || flag === "--effort") && value && !value.startsWith("-")) legacy = value;
    if (skipSpeed) {
      // The caller already has a speed, so the base worker's speed is not read.
    } else if (provider === "codex") {
      const joined = /^(?:-c|--config)=(.*)$/s.exec(flag);
      const compact = flag.startsWith("-c") && flag.length > 2 && !flag.startsWith("-c=");
      const text = compact ? flag.slice(2) : joined ? joined[1] : flag === "-c" || flag === "--config" ? value : undefined;
      const match = text !== undefined ? /^service_tier\s*=(.*)$/s.exec(text) : null;
      if (match) {
        legacySpeed = tomlString(match[1]!, `worker "${name}" args`);
        used = joined || compact ? 1 : 2;
      }
    }
    if (!skipSpeed && provider === "claude") {
      const joined = flag.startsWith("--settings=");
      const text = joined ? flag.slice("--settings=".length) : flag === "--settings" ? value : undefined;
      if (text !== undefined && claudeFastMode(text)) {
        legacySpeed = "fast";
        used = joined ? 1 : 2;
      }
    }
    if (legacySpeed !== undefined) {
      if (config?.speed !== undefined && config.speed !== legacySpeed) {
        throw new Error(`worker "${name}" sets speed ${config.speed} but its args set speed ${legacySpeed}; make the values agree or remove the speed setting from args`);
      }
      if (argsSpeed !== undefined && argsSpeed !== legacySpeed) {
        throw new Error(`worker "${name}" args set speed ${argsSpeed} and ${legacySpeed}; keep one`);
      }
      argsSpeed = legacySpeed;
      speed = legacySpeed;
      speedPairs.push(args.slice(i, i + used));
      i += used - 1;
      continue;
    }
    if (!legacy) {
      remaining.push(flag);
      continue;
    }
    if (config?.effort !== undefined && config.effort !== legacy) {
      throw new Error(`worker "${name}" sets effort ${config.effort} but its args set effort ${legacy}; make the values agree or remove the effort pair from args`);
    }
    effort = legacy;
    effortPairs.push([flag, value!]);
    i++;
  }
  return { effort, speed, args: remaining, effortPairs, speedPairs };
}

function migrationAdvice(owner: string, m: Migrated): string | null {
  const effort = m.effortPairs.length && m.effort ? m.effort : undefined;
  const speed = m.speedPairs.length && m.speed ? m.speed : undefined;
  if (!effort && !speed) return null;
  const pairs = JSON.stringify([...m.effortPairs, ...m.speedPairs].flat());
  const read = [effort ? `effort ${effort}` : "", speed ? `speed ${speed}` : ""].filter(Boolean).join(" and ");
  const argsKey = shellArgument(`${owner}.args`);
  const commands = [
    ...(effort ? [`rex-pack config set ${shellArgument(`${owner}.effort`)} ${shellArgument(effort)}`] : []),
    ...(speed ? [`rex-pack config set ${shellArgument(`${owner}.speed`)} ${shellArgument(speed)}`] : []),
    m.args.length
      ? `rex-pack config set ${argsKey} ${shellArgument(JSON.stringify(m.args))}`
      : `rex-pack config unset ${argsKey}`,
  ];
  return `${owner}: args ${pairs} were read as ${read}; run: ${commands.join(" && ")}`;
}

/** Explicit model, effort, approvals, speed and retry take precedence over the saved defaults. */
export function resolveWorker(
  name: string, config: Config, model?: string, effort?: string, approvals?: Approvals, speed?: string, retry?: RetryOverrides,
): Worker {
  const key = name.toLowerCase();
  const own: WorkerConfig = workerConfig(config, key) ?? {};
  const base = own.use ? adapterFor(own.use) : adapterFor(key);
  if (!base) {
    const known = [...Object.keys(adapters), ...Object.keys(config.workers ?? {})].join(", ");
    throw new Error(
      own.use
        ? `worker "${name}" uses "${own.use}", which is not a worker kind rex-pack can drive (${Object.keys(adapters).join(", ")})`
        : `unknown worker "${name}" (known: ${known}). Add it with \`rex-pack config set ${key}.use <kind>\` if it is a wrapper for one of those.`,
    );
  }
  // The config default only applies to the worker it was set on, or a built-in's default to its aliases.
  const inherited = !own.use && key !== base.name ? workerConfig(config, base.name) : undefined;
  const picked = model ?? own.model ?? inherited?.model;
  // Speed is also inherited by a variant (`use`) from the built-in it is a variant of.
  const baseOwner = key !== base.name ? workerConfig(config, base.name) : undefined;
  const saved = configuredSettings(key, base.name, own);
  const inheritedSettings = configuredSettings(base.name, base.name, inherited, false, speed !== undefined || saved.speed !== undefined);
  // A variant reads only the base worker's speed, and only when it has no speed of its own.
  const baseSettings = inherited ? inheritedSettings
    : speed === undefined && saved.speed === undefined ? configuredSettings(base.name, base.name, baseOwner, true)
    : configuredSettings(base.name, base.name, undefined);
  const pickedEffort = effort ?? saved.effort ?? inheritedSettings.effort;
  const pickedSpeed = speed ?? saved.speed ?? baseSettings.speed;
  const pickedApprovals = approvals ?? own.approvals ?? inherited?.approvals ?? "auto";
  // Retry: launch flag, then this worker, then the built-in it is an alias or variant of, then the global setting.
  const retryFor = (field: keyof RetryPolicy): boolean =>
    retry?.[field] ?? own.retry?.[field] ?? baseOwner?.retry?.[field] ?? config.retry?.[field] ?? true;
  const pickedRetry: RetryPolicy = { usageLimits: retryFor("usageLimits"), afterInterruption: retryFor("afterInterruption") };
  if (pickedApprovals === "ask" && base.neverAsks) {
    throw new Error(`worker "${name}" does not provide ask-first approvals, so approvals ask is unavailable`);
  }
  const supportsStructured = base.structured !== undefined;
  const requested = own.transport ?? inherited?.transport ?? (supportsStructured ? "structured" : "pane");
  if (!supportsStructured && requested === "structured") {
    throw new Error(`worker "${name}" has no structured transport; set ${key}.transport to pane`);
  }
  const transport = saved.args.length ? "pane" : requested;
  if (base.structuredOnly && transport === "pane") {
    throw new Error(`worker "${name}" runs only through its structured transport; remove ${key}.transport and ${key}.args`);
  }
  const detail: string[] = [];
  if (supportsStructured && requested === "structured" && saved.args.length) {
    detail.push(`${key}: additional args require the pane transport`);
  }
  const advice = [
    migrationAdvice(key, saved),
    key !== base.name ? migrationAdvice(base.name, baseSettings) : null,
  ].filter((m): m is string => m !== null);
  detail.push(...advice);
  const effortArgs = base.effortArgs;
  if (pickedEffort === "") throw new Error("effort must not be empty");
  // Structured providers can receive effort through their own protocol even when their CLI has no
  // pane flag for it. A pane launch still needs a known native mapping.
  if (pickedEffort && !effortArgs && transport === "pane") {
    throw new Error(`rex-pack doesn't know how ${base.label} selects effort; remove the effort setting or pass its native flag in args`);
  }
  if (pickedSpeed === "") throw new Error("speed must not be empty");
  if (pickedSpeed) {
    if (!base.speedArgs) {
      throw new Error(`rex-pack doesn't know how ${base.label} selects speed; remove the speed setting or pass its native flag in args`);
    }
    base.validateSpeed?.(pickedSpeed);
  }
  const modelFlag = own.modelFlag ?? base.modelFlag;
  if (picked && !modelFlag) {
    throw new Error(
      `rex-pack doesn't know how ${base.label} selects a model. Set it once with \`rex-pack config set ${key}.modelFlag <flag>\`, or launch without a model to use its default.`,
    );
  }
  return {
    name: key,
    adapter: base,
    command: own.command ?? base.command,
    model: picked ?? null,
    effort: pickedEffort ?? null,
    speed: pickedSpeed ?? null,
    approvals: pickedApprovals,
    transport,
    launchDetail: detail.join("; ") || null,
    migration: advice.join("; ") || null,
    retry: pickedRetry,
    args: (jobDir) => {
      // Options go before a `--` end-of-options separator in the saved args. Speed comes last so it wins.
      const sep = saved.args.indexOf("--");
      const user = sep < 0 ? saved.args : saved.args.slice(0, sep);
      const tail = sep < 0 ? [] : saved.args.slice(sep);
      return [
        ...(picked && modelFlag ? [modelFlag, picked] : []),
        ...base.args,
        ...(base.approvalArgs?.(pickedApprovals, saved.args) ?? []),
        ...(base.jobDirArgs?.(jobDir) ?? []),
        ...user,
        ...(pickedEffort && effortArgs ? effortArgs(pickedEffort) : []),
        ...(pickedSpeed && base.speedArgs ? base.speedArgs(pickedSpeed) : []),
        ...tail,

      ];
    },
  };
}

function shellArgument(value: string): string {
  return /^[A-Za-z0-9_.-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}

/** Every worker name a launch can use: built-ins plus config entries. */
export function listWorkers(config: Config): Array<{
  name: string;
  label: string;
  command: string;
  installed: boolean;
  model: string;
  tested: boolean;
}> {
  const names = [...Object.keys(adapters), ...Object.keys(config.workers ?? {}).filter((n) => !adapters[n])];
  return names.flatMap((n) => {
    try {
      const w = resolveWorker(n, config);
      return [{ name: n, label: w.adapter.label, command: w.command, installed: onPath(w.command), model: w.model ?? CLI_DEFAULT, tested: w.adapter.tested }];
    } catch {
      return [];
    }
  });
}

export function onPath(cmd: string): boolean {
  return spawnSync("sh", ["-c", 'command -v "$1" >/dev/null', "sh", cmd]).status === 0;
}

export function resolveCommand(command: string): string | undefined {
  const candidates = command.includes("/") ? [resolve(command)] : (process.env.PATH ?? "").split(delimiter)
    .map((directory) => resolve(directory, command));
  return candidates.find((candidate) => {
    try {
      accessSync(candidate, constants.X_OK);
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}
