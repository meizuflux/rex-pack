import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  executeUpdates, planUpdates, toPublicTargetPlan, toPublicUpdatePlan, toPublicUpdateReport, UpdateError,
  type ExecutedUpdateReport, type FleetHost, type HostRunner, type RexRestartConfirmRequest, type RunnerDeps,
  type UpdateEvent, type UpdatePlan,
} from "../src/update/index.ts";
import type {
  ActiveRexSessions, GuardedExecResult, ReadVersionOptions, RestartOptions, RexRestartResult, TargetGuard,
} from "../src/update/probe.ts";
import { inventoryFromProbe, RexRemoteRunner, LocalRunner } from "../src/update/probe.ts";
import { defaultCreateRunner } from "../src/update/runner.ts";
import type {
  CliProbeInfo, ExecAction, ExecResult, HostInventory, RexExec, RexServerProbeInfo, TargetSpec,
} from "../src/update/types.ts";

// ---------------------------------------------------------------------------------------------------
// Fixtures

const SECRET = "sk-live-secret-token-1234567890";
const BEARER = "Bearer abcdefghijklmnop123456";

const ok = (stdout: string): ExecResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false, aborted: false, durationMs: 1 });
const fail = (stderr: string, exitCode = 1): ExecResult => ({ exitCode, stdout: "", stderr, timedOut: false, aborted: false, durationMs: 1 });

const LOCAL_ID = "00000000-0000-0000-0000-00000000000a";
const HOST_IDS: Record<string, string> = {
  alpha: "11111111-0000-0000-0000-000000000001",
  beta: "22222222-0000-0000-0000-000000000002",
  gamma: "33333333-0000-0000-0000-000000000003",
};

function serverStatus(hostId: string): string {
  return JSON.stringify({ endpoint: "unix:///tmp/rex.sock", host_id: hostId, rex_version: "0.1.0" });
}

/** Fake `rex` CLI for discovery: alpha and beta answer, gamma is down. */
function fakeRex(remotes: string[] = ["alpha", "beta"], down: string[] = []): RexExec {
  const all = [...remotes, ...down];
  const hosts = {
    home: { label: "", endpoint: "unix:///tmp/rex.sock", this_machine: true, reached: true },
    hosts: all.map((name) => ({
      host: { id: `host:${name}`, label: name, endpoints: [`https://rex-${name}.example.ts.net`], host_id: HOST_IDS[name] },
      from: "home",
      held: false,
    })),
    warnings: [],
  };
  return {
    async runRex(args) {
      const key = args.join(" ");
      if (key === "server status --json --autostart=false") return ok(serverStatus(LOCAL_ID));
      if (key === "hosts --json") return ok(JSON.stringify(hosts));
      if (args[0] === "-S" && args.slice(2).join(" ") === "server status --json --autostart=false") {
        const name = args[1]!;
        if (remotes.includes(name)) return ok(serverStatus(HOST_IDS[name]!));
        return fail("connection refused", 1);
      }
      return fail(`unexpected rex call: ${key}`);
    },
  };
}

function cli(overrides: Partial<CliProbeInfo> = {}, name = "claude"): CliProbeInfo {
  return {
    installed: true,
    resolvedPath: `/home/u/.local/bin/${name}`,
    realPath: `/home/u/.local/bin/${name}`,
    versionRaw: "1.0.0",
    isMiseShim: false,
    miseTool: null,
    npmPrefix: null,
    currentNpmGlobalPrefix: null,
    npmPackage: null,
    npmPrefixWritable: false,
    brewFormula: null,
    piSelfUpdateOverride: null,
    isMuseLauncher: false,
    inUse: false,
    inUseReason: null,
    inUseUnknown: false,
    ...overrides,
  };
}

function rexServer(overrides: Partial<RexServerProbeInfo> = {}): RexServerProbeInfo {
  return {
    installed: true,
    runningVersion: "rex 0.1.0",
    diskVersion: "rex 0.1.0",
    runningBinaryPath: "/home/u/.local/bin/rex",
    pathBinaryPath: "/home/u/.local/bin/rex",
    instanceId: "inst-1",
    hostId: null,
    channel: "preview",
    os: "linux",
    arch: "amd64",
    isRexAppManaged: false,
    brewFormula: null,
    isSystemPackage: false,
    binaryWritable: true,
    binaryMatchesRunning: true,
    serviceManager: "systemd-user",
    activeSessions: 0,
    sessionStateUnknown: false,
    ...overrides,
  };
}

interface Timeline {
  /** `${host}:${target}:${phase}` in order. */
  events: string[];
  /** Start and end times (ms) of each exec, keyed by `${host}:${target}`. */
  spans: Map<string, { start: number; end: number }>;
}

interface FakeHostOptions {
  clis?: Record<string, CliProbeInfo>;
  rexServer?: RexServerProbeInfo;
  probeError?: string;
  probeThrows?: string;
  /** Preflight overrides per target ID (called each time). */
  preflight?: Record<string, (target: TargetSpec) => CliProbeInfo | RexServerProbeInfo>;
  /** Exec result per target ID. Default: success. */
  exec?: Record<string, () => ExecResult>;
  /** Version after an update, per target ID. Default "2.0.0". */
  after?: Record<string, string | null>;
  sessions?: ActiveRexSessions;
  restart?: (opts: RestartOptions) => RexRestartResult;
  delayMs?: number;
  /** Abort this controller while the named target runs. */
  abortDuring?: { target: string; controller: AbortController; reason: unknown };
  /** Host ID the inventory reports. Default: the host's real ID. */
  inventoryHostId?: string | null;
  /** When set, the runner implements execTargetGuarded with this on-host verdict. */
  guard?: (target: TargetSpec, guard: TargetGuard) => { passed: boolean; reason: string | null };
  /** When set, the runner implements unresolvedCleanupWarnings() with these. */
  unresolvedCleanup?: string[];
  /** cleanupWarning attached to each exec result, per target ID. */
  execCleanupWarning?: Record<string, string>;
  /** Delay inside preflight, to spend a target's deadline. */
  preflightDelayMs?: number;
  /** PID the server reports from `server status`. */
  statusPid?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function targetOfAction(action: ExecAction): string {
  if (action.kind === "rex-archive") return "rex-server";
  if (action.file === "mise") return action.args[1] ?? "mise";
  return action.file.split("/").pop() ?? action.file;
}

class FakeRunner implements HostRunner {
  execCalls: ExecAction[] = [];
  execOpts: Array<{ timeoutMs: number }> = [];
  restartCalls: RestartOptions[] = [];
  preflightCalls: string[] = [];
  preflightSignals: Array<AbortSignal | undefined> = [];
  readCalls: ReadVersionOptions[] = [];
  guardCalls: Array<{ target: string; guard: TargetGuard; action: ExecAction }> = [];
  execTargetGuarded?: HostRunner["execTargetGuarded"];
  unresolvedCleanupWarnings?: () => string[];
  readonly name: string;
  readonly opts: FakeHostOptions;
  readonly timeline: Timeline;
  constructor(name: string, opts: FakeHostOptions, timeline: Timeline) {
    this.name = name;
    this.opts = opts;
    this.timeline = timeline;
    if (opts.unresolvedCleanup) {
      const warnings = opts.unresolvedCleanup;
      this.unresolvedCleanupWarnings = () => [...warnings];
    }
    if (opts.guard) {
      const verdictFor = opts.guard;
      this.execTargetGuarded = async (target, action, guard, execOpts): Promise<GuardedExecResult> => {
        this.guardCalls.push({ target: target.id, guard, action });
        const verdict = verdictFor(target, guard);
        if (!verdict.passed) {
          return { ...fail(`not updated: ${verdict.reason}`, 87), guardPassed: false, guardReason: verdict.reason };
        }
        const r = await this.execAction(action, execOpts);
        return { ...r, guardPassed: true, guardReason: null };
      };
    }
  }

  inventory(targets: TargetSpec[]): HostInventory {
    const clis: Record<string, CliProbeInfo> = {};
    for (const t of targets) if (t.kind === "cli") clis[t.id] = this.opts.clis?.[t.id] ?? cli({ installed: false, resolvedPath: null, realPath: null, versionRaw: null }, t.id);
    return {
      hostId: this.opts.inventoryHostId !== undefined ? this.opts.inventoryHostId : HOST_IDS[this.name] ?? null,
      hostLabel: this.name,
      os: "linux",
      arch: "amd64",
      clis,
      rexServer: this.opts.rexServer ?? rexServer({ installed: false }),
      ...(this.opts.probeError ? { probeError: this.opts.probeError } : {}),
    };
  }

  async probeHost(targets: TargetSpec[]): Promise<HostInventory> {
    if (this.opts.probeThrows) throw new Error(this.opts.probeThrows);
    await sleep(1);
    return this.inventory(targets);
  }

  async preflightTarget(target: TargetSpec, signal?: AbortSignal): Promise<CliProbeInfo | RexServerProbeInfo> {
    this.preflightCalls.push(target.id);
    this.preflightSignals.push(signal);
    if (this.opts.preflightDelayMs) await sleep(this.opts.preflightDelayMs);
    const override = this.opts.preflight?.[target.id];
    if (override) return override(target);
    const inv = this.inventory([target]);
    return target.kind === "rex-server" ? inv.rexServer : inv.clis[target.id]!;
  }

  async execAction(action: ExecAction, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<ExecResult> {
    this.execCalls.push(action);
    this.execOpts.push({ timeoutMs: opts.timeoutMs });
    const target = targetOfAction(action);
    const key = `${this.name}:${target}`;
    const start = performance.now();
    this.timeline.events.push(`${key}:start`);
    if (this.opts.abortDuring?.target === target) this.opts.abortDuring.controller.abort(this.opts.abortDuring.reason);
    await sleep(this.opts.delayMs ?? 5);
    this.timeline.events.push(`${key}:end`);
    this.timeline.spans.set(key, { start, end: performance.now() });
    if (opts.signal?.aborted) return { ...fail("", 1), exitCode: null, aborted: true };
    const r = this.opts.exec?.[target]?.() ?? ok("done\n");
    const warning = this.opts.execCleanupWarning?.[target];
    return warning ? { ...r, cleanupWarning: warning } as ExecResult : r;
  }

  async readTargetVersion(target: TargetSpec, opts: ReadVersionOptions = {}): Promise<string | null> {
    this.readCalls.push(opts);
    const after = this.opts.after?.[target.id];
    return after === undefined ? "2.0.0" : after;
  }

  async queryRexStatus() {
    if (this.opts.statusPid === undefined) return null;
    return { pid: this.opts.statusPid, hostId: null, instanceId: "inst-1", rexVersion: "0.1.0", sessionCount: 0, endpoint: null };
  }

  async queryActiveRexSessions(): Promise<ActiveRexSessions> {
    return this.opts.sessions ?? { count: 0, unknown: false, sessionIds: [] };
  }

  async restartRexServer(opts: RestartOptions): Promise<RexRestartResult> {
    this.restartCalls.push(opts);
    const key = `${this.name}:restart`;
    const start = performance.now();
    this.timeline.events.push(`${key}:start`);
    await sleep(this.opts.delayMs ?? 5);
    this.timeline.events.push(`${key}:end`);
    this.timeline.spans.set(key, { start, end: performance.now() });
    return this.opts.restart?.(opts) ?? { status: "restarted", note: null, instanceId: "inst-2", rexVersion: opts.expectedVersion };
  }
}

interface Harness {
  deps: RunnerDeps;
  runners: Map<string, FakeRunner>;
  /** Options each createRunner call received, keyed by host name. */
  runnerOpts: Array<{ name: string; hostId: string | null; timeoutMs: number | undefined }>;
  timeline: Timeline;
  stateDir: string;
  events: UpdateEvent[];
}

/** Build deps whose runners come from `hosts` (keyed `local` or remote label). */
function harness(hosts: Record<string, FakeHostOptions>, extra: Partial<RunnerDeps> = {}, rex?: RexExec): Harness {
  const timeline: Timeline = { events: [], spans: new Map() };
  const runners = new Map<string, FakeRunner>();
  const runnerOpts: Harness["runnerOpts"] = [];
  const remotes = Object.keys(hosts).filter((h) => h !== "local");
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "rp-update-runner-")));
  const deps: RunnerDeps = {
    rexExec: rex ?? fakeRex(remotes),
    config: {},
    stateDir,
    env: {},
    // Hermetic: a verified ancestry with no Rex process in it (these tests may run inside Rex).
    processAncestry: () => [{ pid: 4000, ppid: 1, comm: "/bin/zsh" }],
    createRunner: (host: FleetHost, _rex, opts) => {
      const name = host.isLocal ? "local" : host.label;
      runnerOpts.push({ name, hostId: host.hostId, timeoutMs: opts?.timeoutMs });
      const existing = runners.get(name);
      if (existing) return existing;
      const runner = new FakeRunner(name, hosts[name] ?? {}, timeline);
      runners.set(name, runner);
      return runner;
    },
    ...extra,
  };
  return { deps, runners, runnerOpts, timeline, stateDir, events: [] };
}

const CLAUDE = cli({}, "claude");
const CODEX = cli({ resolvedPath: "/home/u/.local/bin/codex", realPath: "/home/u/.local/bin/codex", versionRaw: "codex-cli 0.1.0" }, "codex");
const AGY = cli({ resolvedPath: "/home/u/.local/bin/agy", realPath: "/home/u/.local/bin/agy", versionRaw: "1.0.0" }, "agy");

async function planAndRun(
  h: Harness, planOpts: Parameters<typeof planUpdates>[0], execOpts: Parameters<typeof executeUpdates>[1],
): Promise<{ plan: UpdatePlan; report: ExecutedUpdateReport }> {
  const onEvent = (e: UpdateEvent) => h.events.push(e);
  const plan = await planUpdates({ ...planOpts, onEvent }, h.deps);
  const report = await executeUpdates(plan, { ...execOpts, onEvent }, h.deps);
  return { plan, report };
}

function hostReport(report: ExecutedUpdateReport, label: string) {
  const host = report.hosts.find((h) => (label === "local" ? h.isLocal : h.hostLabel === label));
  assert.ok(host, `no host ${label}`);
  return host;
}

function result(report: ExecutedUpdateReport, host: string, target: string) {
  const r = hostReport(report, host).results.find((x) => x.targetId === target);
  assert.ok(r, `no ${target} on ${host}`);
  return r;
}

const mode = (path: string): number => statSync(path).mode & 0o777;

// ---------------------------------------------------------------------------------------------------
// Ordering and parallelism

test("remote hosts run in parallel, targets run in order with rex-server last, local restart waits for remotes", async () => {
  const remote: FakeHostOptions = { clis: { claude: CLAUDE, codex: CODEX }, rexServer: rexServer(), delayMs: 25 };
  const h = harness({
    local: { clis: { claude: CLAUDE }, rexServer: rexServer(), delayMs: 5 },
    alpha: remote,
    beta: remote,
  });
  const { plan, report } = await planAndRun(h, { only: ["rex-server,claude,codex"] }, { yes: true });

  assert.equal(plan.hosts.length, 3);
  for (const host of plan.hosts) assert.equal(host.targets.at(-1)!.targetId, "rex-server");

  const alpha = h.timeline.spans.get("alpha:claude")!;
  const beta = h.timeline.spans.get("beta:claude")!;
  assert.ok(alpha.start < beta.end && beta.start < alpha.end, "alpha and beta overlap");

  for (const name of ["alpha", "beta"]) {
    const seq = h.timeline.events.filter((e) => e.startsWith(`${name}:`) && e.endsWith(":start"));
    assert.deepEqual(seq, [`${name}:claude:start`, `${name}:codex:start`, `${name}:rex-server:start`, `${name}:restart:start`]);
  }

  // Local CLI runs alongside remotes; the local rex-server waits for every remote host to finish.
  const localClaude = h.timeline.spans.get("local:claude")!;
  const localRex = h.timeline.spans.get("local:rex-server")!;
  const remoteEnd = Math.max(...["alpha", "beta"].map((n) => h.timeline.spans.get(`${n}:restart`)!.end));
  assert.ok(localClaude.start < remoteEnd, "local CLI does not wait for remotes");
  assert.ok(localRex.start >= remoteEnd, "local rex-server waits for remote restarts");

  assert.equal(report.exitCode, 0);
  assert.equal(result(report, "alpha", "claude").status, "updated");
  assert.equal(result(report, "alpha", "claude").afterVersion, "2.0.0");
  assert.equal(result(report, "beta", "rex-server").status, "updated");
  assert.equal(result(report, "local", "rex-server").status, "updated");
  assert.equal(report.summary.updated, 8);
  assert.equal(report.summary.hostsTotal, 3);

  // Logs: 0700 dir, 0600 files, one per executed target.
  assert.ok(report.logDir);
  assert.equal(mode(report.logDir), 0o700);
  const files = readdirSync(report.logDir).sort();
  assert.equal(files.length, 8);
  for (const f of files) assert.equal(mode(join(report.logDir, f)), 0o600);
  assert.ok(result(report, "alpha", "claude").logPath?.startsWith(join(h.stateDir, "updates")));

  const types = h.events.map((e) => e.type);
  assert.ok(types.includes("discovery_done") && types.includes("plan_ready") && types.includes("host_done"));
  assert.equal(h.events.filter((e) => e.type === "target_start").length, 8);
});

test("one failing CLI does not stop later CLIs on that host or other hosts", async () => {
  const h = harness({
    alpha: { clis: { claude: CLAUDE, codex: CODEX }, exec: { claude: () => fail("network error", 3) } },
    beta: { clis: { claude: CLAUDE, codex: CODEX } },
  });
  const { report } = await planAndRun(h, { hosts: ["alpha,beta"], only: ["claude,codex"] }, { yes: true });
  const failed = result(report, "alpha", "claude");
  assert.equal(failed.status, "failed");
  assert.equal(failed.exitCode, 3);
  assert.match(failed.note ?? "", /exit 3: network error/);
  assert.ok(failed.logPath && existsSync(failed.logPath));
  assert.equal(result(report, "alpha", "codex").status, "updated");
  assert.equal(result(report, "beta", "claude").status, "updated");
  assert.equal(result(report, "beta", "codex").status, "updated");
  assert.equal(report.exitCode, 1);
  assert.equal(report.summary.failed, 1);
});

// ---------------------------------------------------------------------------------------------------
// Rechecks and versions

test("pre-execution recheck skips a CLI that became busy, was removed, or changed install", async () => {
  const h = harness({
    alpha: {
      clis: { claude: CLAUDE, codex: CODEX, agy: AGY },
      preflight: {
        claude: () => cli({ inUse: true, inUseReason: "rex-pack job abc" }),
        codex: () => cli({ installed: false, resolvedPath: null, realPath: null, versionRaw: null }, "codex"),
        agy: () => cli({ miseTool: "antigravity-cli", isMiseShim: true }, "agy"),
      },
    },
  });
  const { report } = await planAndRun(h, { hosts: ["alpha"], only: ["claude,codex,agy"] }, { yes: true });
  assert.equal(result(report, "alpha", "claude").status, "skipped");
  assert.equal(result(report, "alpha", "claude").reason, "in_use");
  assert.equal(result(report, "alpha", "codex").reason, "not_installed");
  assert.equal(result(report, "alpha", "agy").reason, "unknown_install_method");
  assert.match(result(report, "alpha", "agy").note ?? "", /install changed since planning/);
  assert.equal(h.runners.get("alpha")!.execCalls.length, 0);
  assert.equal(report.exitCode, 0);
});

test("an inUseUnknown recheck skips without running", async () => {
  const h = harness({ alpha: { clis: { claude: CLAUDE }, preflight: { claude: () => cli({ inUseUnknown: true }) } } });
  const { report } = await planAndRun(h, { hosts: ["alpha"], only: ["claude"] }, { yes: true });
  assert.equal(result(report, "alpha", "claude").reason, "in_use");
  assert.equal(h.runners.get("alpha")!.execCalls.length, 0);
});

test("post-update versions: changed is updated, same is already_latest, unparseable is failed", async () => {
  const h = harness({
    alpha: {
      clis: { claude: CLAUDE, codex: CODEX, agy: AGY },
      after: { claude: "1.1.0", codex: "0.1.0", agy: null },
    },
  });
  const { report } = await planAndRun(h, { hosts: ["alpha"], only: ["claude,codex,agy"] }, { yes: true });
  assert.equal(result(report, "alpha", "claude").status, "updated");
  assert.equal(result(report, "alpha", "claude").beforeVersion, "1.0.0");
  assert.equal(result(report, "alpha", "claude").afterVersion, "1.1.0");
  assert.equal(result(report, "alpha", "codex").status, "already_latest");
  const agy = result(report, "alpha", "agy");
  assert.equal(agy.status, "failed");
  assert.equal(agy.note, "could not verify version after update");
  assert.ok(agy.logPath && existsSync(agy.logPath));
  assert.equal(report.exitCode, 1);
});

// ---------------------------------------------------------------------------------------------------
// Rex server

test("rex-server already on the latest version is not restarted", async () => {
  const h = harness({ alpha: { rexServer: rexServer(), after: { "rex-server": "0.1.0" } } });
  const { report } = await planAndRun(h, { hosts: ["alpha"], only: ["rex-server"] }, { yes: true });
  assert.equal(result(report, "alpha", "rex-server").status, "already_latest");
  assert.equal(h.runners.get("alpha")!.restartCalls.length, 0);
});

test("a session racing the idle restart leaves the update restart_pending with a clear note", async () => {
  const h = harness({
    alpha: {
      rexServer: rexServer(),
      restart: () => ({ status: "skipped_active_sessions", note: "server stop --if-idle refused", instanceId: "inst-1", rexVersion: "0.1.0" }),
    },
  });
  const { report } = await planAndRun(h, { hosts: ["alpha"], only: ["rex-server"] }, { yes: true });
  const r = result(report, "alpha", "rex-server");
  assert.equal(r.status, "restart_pending");
  assert.equal(r.reason, "active_sessions");
  assert.equal(r.note, "updated on disk (2.0.0); restart skipped (session opened)");
  assert.equal(r.diskVersion, "2.0.0");
  assert.equal(h.runners.get("alpha")!.restartCalls[0]!.forceActiveSessions, false);
  assert.equal(h.runners.get("alpha")!.restartCalls[0]!.expectedHostId, HOST_IDS.alpha);
  assert.equal(h.runners.get("alpha")!.restartCalls[0]!.previousInstanceId, "inst-1");
  assert.equal(report.exitCode, 0);
  assert.equal(report.summary.restartPending, 1);
});

test("restart_pending and failed restarts are reported honestly", async () => {
  const h = harness({
    alpha: { rexServer: rexServer(), restart: () => ({ status: "restart_pending", note: null, instanceId: null, rexVersion: null }) },
    beta: { rexServer: rexServer(), restart: () => ({ status: "failed", note: `old instance still up ${SECRET}`, instanceId: null, rexVersion: null }) },
  });
  const { report } = await planAndRun(h, { only: ["rex-server"], hosts: ["alpha,beta"] }, { yes: true });
  assert.equal(result(report, "alpha", "rex-server").note, "updated on disk (2.0.0); restart pending");
  const beta = result(report, "beta", "rex-server");
  assert.equal(beta.status, "failed");
  assert.ok(beta.logPath);
  assert.ok(!beta.note!.includes(SECRET));
  assert.ok(!readFileSync(beta.logPath, "utf8").includes(SECRET));
  assert.equal(report.exitCode, 1);
});

const BUSY: ActiveRexSessions = { count: 2, unknown: false, sessionIds: ["s1", "s2"] };

test("two busy hosts serialize Rex Server prompts; accept restarts with force, decline skips before updating", async () => {
  const h = harness({
    alpha: { rexServer: rexServer(), sessions: BUSY },
    beta: { rexServer: rexServer(), sessions: { count: null, unknown: true, sessionIds: [] } },
  });
  let active = 0;
  let maxActive = 0;
  const asked: RexRestartConfirmRequest[] = [];
  h.deps.confirmPlan = async () => true;
  h.deps.confirmRexRestart = async (req) => {
    asked.push(req);
    active++;
    maxActive = Math.max(maxActive, active);
    await sleep(20);
    active--;
    return req.hostLabel === "alpha";
  };
  const { report } = await planAndRun(h, { hosts: ["alpha,beta"], only: ["rex-server"] }, {});
  assert.equal(asked.length, 2);
  assert.equal(maxActive, 1, "prompts never overlap");
  const alphaReq = asked.find((r) => r.hostLabel === "alpha")!;
  assert.equal(alphaReq.activeSessions, 2);
  assert.equal(alphaReq.currentVersion, "0.1.0");
  const betaReq = asked.find((r) => r.hostLabel === "beta")!;
  assert.equal(betaReq.sessionStateUnknown, true);

  assert.equal(result(report, "alpha", "rex-server").status, "updated");
  assert.equal(h.runners.get("alpha")!.restartCalls[0]!.forceActiveSessions, true);
  const beta = result(report, "beta", "rex-server");
  assert.equal(beta.status, "skipped");
  assert.equal(beta.reason, "user_declined");
  assert.equal(h.runners.get("beta")!.execCalls.length, 0, "declined host binary untouched");
  assert.equal(report.exitCode, 0);
});

test("--yes skips a busy Rex server before touching the binary", async () => {
  const h = harness({ alpha: { rexServer: rexServer(), sessions: BUSY } });
  let prompted = false;
  h.deps.confirmRexRestart = async () => (prompted = true);
  const { report } = await planAndRun(h, { hosts: ["alpha"], only: ["rex-server"] }, { yes: true });
  const r = result(report, "alpha", "rex-server");
  assert.equal(r.status, "skipped");
  assert.equal(r.reason, "active_sessions");
  assert.match(r.note ?? "", /2 active Rex sessions/);
  assert.equal(h.runners.get("alpha")!.execCalls.length, 0);
  assert.equal(prompted, false);
  assert.equal(report.exitCode, 0);
});

test("--yes --force-rex-restart updates and force-restarts a busy Rex server", async () => {
  const h = harness({ alpha: { rexServer: rexServer(), sessions: BUSY } });
  const { report } = await planAndRun(h, { hosts: ["alpha"], only: ["rex-server"] }, { yes: true, forceRexRestart: true });
  assert.equal(result(report, "alpha", "rex-server").status, "updated");
  assert.equal(h.runners.get("alpha")!.execCalls.length, 1);
  assert.equal(h.runners.get("alpha")!.restartCalls[0]!.forceActiveSessions, true);
});

test("--force-rex-restart without --yes is a usage error (exit 2)", async () => {
  const h = harness({ alpha: { rexServer: rexServer() } });
  const plan = await planUpdates({ hosts: ["alpha"], only: ["rex-server"] }, h.deps);
  await assert.rejects(executeUpdates(plan, { forceRexRestart: true }, h.deps), (err: unknown) => {
    assert.ok(err instanceof UpdateError);
    assert.equal(err.exitCode, 2);
    assert.match(err.message, /--force-rex-restart requires --yes/);
    return true;
  });
  assert.equal(h.runners.get("alpha")!.execCalls.length, 0);
});

// ---------------------------------------------------------------------------------------------------
// Confirmation and dry run

test("declining the main confirmation runs nothing and creates no logs", async () => {
  const h = harness({ alpha: { clis: { claude: CLAUDE } } });
  let asked = 0;
  h.deps.confirmPlan = async () => {
    asked++;
    return false;
  };
  const { report } = await planAndRun(h, { hosts: ["alpha"], only: ["claude"] }, {});
  assert.equal(asked, 1);
  assert.equal(result(report, "alpha", "claude").reason, "user_declined");
  assert.equal(h.runners.get("alpha")!.execCalls.length, 0);
  assert.equal(report.logDir, null);
  assert.equal(existsSync(join(h.stateDir, "updates")), false);
  assert.equal(report.exitCode, 0);
});

test("dry run never prompts, runs, or logs, and exits 0 when every host is reachable", async () => {
  const h = harness({ alpha: { clis: { claude: CLAUDE }, rexServer: rexServer(), sessions: BUSY } });
  let prompted = false;
  h.deps.confirmPlan = async () => (prompted = true);
  h.deps.confirmRexRestart = async () => (prompted = true);
  const { report } = await planAndRun(h, { hosts: ["alpha"], only: ["claude,rex-server"] }, { dryRun: true });
  assert.equal(report.dryRun, true);
  assert.equal(report.logDir, null);
  assert.equal(report.exitCode, 0);
  assert.equal(prompted, false);
  assert.equal(h.runners.get("alpha")!.execCalls.length, 0);
  assert.equal(h.runners.get("alpha")!.preflightCalls.length, 0);
  assert.equal(existsSync(join(h.stateDir, "updates")), false);
  assert.equal(result(report, "alpha", "claude").status, "planned");
  assert.equal(result(report, "alpha", "claude").displayCommand, "/home/u/.local/bin/claude update");
});

test("dry run exits 1 when a selected host is unreachable or its probe fails, keeping every host", async () => {
  const h = harness({ alpha: { clis: { claude: CLAUDE } }, beta: { probeThrows: `boom ${SECRET}` } }, {}, fakeRex(["alpha", "beta"], ["gamma"]));
  const plan = await planUpdates({ only: ["claude"] }, h.deps);
  const labels = plan.hosts.map((x) => x.hostLabel);
  assert.ok(labels.includes("gamma") && labels.includes("beta") && labels.includes("alpha"));
  const gamma = plan.hosts.find((x) => x.hostLabel === "gamma")!;
  assert.equal(gamma.status, "unreachable");
  assert.equal(gamma.targets[0]!.reason, "host_unreachable");
  const beta = plan.hosts.find((x) => x.hostLabel === "beta")!;
  assert.equal(beta.status, "probe_failed");
  assert.ok(!beta.error!.includes(SECRET));
  assert.ok(!JSON.stringify(toPublicUpdatePlan(plan)).includes(SECRET));

  const report = await executeUpdates(plan, { dryRun: true }, h.deps);
  assert.equal(report.exitCode, 1);
  assert.equal(report.logDir, null);
  assert.equal(existsSync(join(h.stateDir, "updates")), false);
});

test("an inventory probeError keeps the host as probe_failed", async () => {
  const h = harness({ alpha: { probeError: "probe script crashed" } });
  const report = await executeUpdates(await planUpdates({ hosts: ["alpha"], only: ["claude"] }, h.deps), { dryRun: true }, h.deps);
  assert.equal(hostReport(report, "alpha").status, "probe_failed");
  assert.equal(report.exitCode, 1);
});

test("a real run writes a host failure log for unreachable hosts and exits 1", async () => {
  const h = harness({ alpha: { clis: { claude: CLAUDE } } }, {}, fakeRex(["alpha"], ["gamma"]));
  const { report } = await planAndRun(h, { only: ["claude"] }, { yes: true });
  const gamma = hostReport(report, "gamma");
  assert.equal(gamma.status, "unreachable");
  const logPath = gamma.results[0]!.logPath!;
  assert.ok(logPath.endsWith("-probe.log"));
  assert.equal(mode(logPath), 0o600);
  assert.match(readFileSync(logPath, "utf8"), /status: unreachable/);
  assert.match(gamma.error ?? "", /\(log: .*-probe\.log\)/);
  assert.equal(result(report, "alpha", "claude").status, "updated");
  assert.equal(report.exitCode, 1);
});

// ---------------------------------------------------------------------------------------------------
// Secrets and cancellation

test("secrets never reach log files, error strings, or the public JSON report", async () => {
  const h = harness({
    alpha: {
      clis: { claude: CLAUDE, codex: CODEX },
      exec: {
        claude: () => ({ ...fail(`Authorization: ${BEARER}\nfailed with token=${SECRET}`, 2), stdout: `using key ${SECRET}\n` }),
        codex: () => ok(`downloaded with ${BEARER} and ${SECRET}\n`),
      },
    },
  });
  const { report } = await planAndRun(h, { hosts: ["alpha"], only: ["claude,codex"] }, { yes: true });
  const claude = result(report, "alpha", "claude");
  assert.equal(claude.status, "failed");
  for (const r of hostReport(report, "alpha").results) {
    const log = readFileSync(r.logPath!, "utf8");
    assert.equal(mode(r.logPath!), 0o600);
    assert.ok(!log.includes(SECRET), "log has no sk- token");
    assert.ok(!log.includes("abcdefghijklmnop123456"), "log has no bearer token");
    assert.match(log, /command: /);
    assert.match(log, /exit code: /);
  }
  assert.ok(!claude.note!.includes(SECRET) && !claude.note!.includes("abcdefghijklmnop123456"));
  const json = JSON.stringify(toPublicUpdateReport(report));
  assert.ok(!json.includes(SECRET));
  assert.ok(!json.includes("abcdefghijklmnop123456"));
});

test("SIGTERM abort mid-run stops later targets and exits 143", async () => {
  const controller = new AbortController();
  const h = harness({
    alpha: { clis: { claude: CLAUDE, codex: CODEX }, abortDuring: { target: "claude", controller, reason: "SIGTERM" } },
  });
  const plan = await planUpdates({ hosts: ["alpha"], only: ["claude,codex"] }, h.deps);
  const report = await executeUpdates(plan, { yes: true, signal: controller.signal }, h.deps);
  assert.equal(report.exitCode, 143);
  assert.equal(result(report, "alpha", "claude").note, "cancelled");
  assert.equal(result(report, "alpha", "codex").status, "skipped");
  assert.equal(h.runners.get("alpha")!.execCalls.length, 1);
});

test("SIGINT abort exits 130", async () => {
  const controller = new AbortController();
  const h = harness({ alpha: { clis: { claude: CLAUDE }, abortDuring: { target: "claude", controller, reason: new Error("SIGINT") } } });
  const plan = await planUpdates({ hosts: ["alpha"], only: ["claude"] }, h.deps);
  const report = await executeUpdates(plan, { yes: true, signal: controller.signal }, h.deps);
  assert.equal(report.exitCode, 130);
});

// ---------------------------------------------------------------------------------------------------
// Round 1 review regressions

test("#1: inventory from a different host ID marks the host probe_failed and never attributes it", async () => {
  const h = harness({ alpha: { clis: { claude: CLAUDE }, inventoryHostId: HOST_IDS.beta! } });
  const plan = await planUpdates({ hosts: ["alpha"], only: ["claude"] }, h.deps);
  const alpha = plan.hosts.find((x) => x.hostLabel === "alpha")!;
  assert.equal(alpha.status, "probe_failed");
  assert.equal(alpha.error, "host identity mismatch");
  assert.equal(alpha.hostId, HOST_IDS.alpha, "the verified ID stays; the other host's ID is never adopted");
  assert.ok(alpha.targets.every((t) => t.status !== "planned"));
  const report = await executeUpdates(plan, { yes: true }, h.deps);
  assert.equal(h.runners.get("alpha")!.execCalls.length, 0);
  assert.equal(report.exitCode, 1);
});

test("#1: runners are pinned to the verified host ID and a remote host without one never runs", async () => {
  const h = harness({ alpha: { clis: { claude: CLAUDE } } });
  await planAndRun(h, { hosts: ["alpha"], only: ["claude"], timeoutMs: 7_000 }, { yes: true, timeoutMs: 7_000 });
  assert.ok(h.runnerOpts.length >= 2);
  for (const o of h.runnerOpts) {
    assert.equal(o.hostId, HOST_IDS.alpha);
    assert.equal(o.timeoutMs, 7_000, "probes get the configured budget, not a fixed 120s");
  }

  const remote = defaultCreateRunner({
    id: HOST_IDS.alpha!, label: "alpha", aliases: ["alpha"], isLocal: false, selector: "alpha",
    hostId: HOST_IDS.alpha!, endpoint: null, reachable: true, unreachableReason: null,
  }, fakeRex(), { timeoutMs: 9_000 });
  assert.ok(remote instanceof RexRemoteRunner);
  const fields = remote as unknown as { expectedHostId: string | null; probeTimeoutMs: number };
  assert.equal(fields.expectedHostId, HOST_IDS.alpha);
  assert.equal(fields.probeTimeoutMs, 9_000);
  const local = defaultCreateRunner({
    id: "local", label: "me", aliases: [], isLocal: true, selector: null, hostId: LOCAL_ID, endpoint: null,
    reachable: true, unreachableReason: null,
  }, fakeRex(), { timeoutMs: 9_000 });
  assert.ok(local instanceof LocalRunner);
  assert.equal((local as unknown as { probeTimeoutMs: number }).probeTimeoutMs, 9_000);

  // A hand-built plan whose remote host has no verified ID: planned targets fail, nothing is created or run.
  const unpinned = harness({ alpha: { clis: { claude: CLAUDE } } });
  const plan = await planUpdates({ hosts: ["alpha"], only: ["claude"] }, unpinned.deps);
  const copy: UpdatePlan = { ...plan, hosts: plan.hosts.map((x) => ({ ...x, hostId: null })) };
  const before = unpinned.runnerOpts.length;
  const report = await executeUpdates(copy, { yes: true }, unpinned.deps);
  assert.equal(unpinned.runnerOpts.length, before, "no runner for an unverified host");
  const r = result(report, "alpha", "claude");
  assert.equal(r.status, "failed");
  assert.match(r.note ?? "", /host identity not verified/);
  assert.ok(r.logPath && existsSync(r.logPath));
  assert.equal(report.exitCode, 1);
});

test("#7 #17: restart gets serviceVerified and Homebrew verification reads the stable link", async () => {
  const brew = rexServer({
    brewFormula: "rex",
    runningBinaryPath: "/opt/homebrew/Cellar/rex/0.1.0/bin/rex",
    pathBinaryPath: "/opt/homebrew/Cellar/rex/0.1.0/bin/rex",
    stableLinkPath: "/opt/homebrew/bin/rex",
    serviceVerified: true,
  });
  const h = harness({ alpha: { rexServer: brew }, beta: { rexServer: rexServer() } });
  const { report } = await planAndRun(h, { hosts: ["alpha,beta"], only: ["rex-server"] }, { yes: true });
  const alpha = h.runners.get("alpha")!;
  assert.equal(alpha.restartCalls[0]!.serviceVerified, true);
  assert.equal(alpha.readCalls[0]!.stableLinkPath, "/opt/homebrew/bin/rex");
  assert.equal(alpha.readCalls[0]!.binaryPath, "/opt/homebrew/bin/rex");
  assert.equal(h.runners.get("beta")!.restartCalls[0]!.serviceVerified, false, "unverified service is never stopped");
  assert.equal(result(report, "alpha", "rex-server").status, "updated");
});

test("#13: the guarded exec runs the update in the same on-host check, with the fresh guard values", async () => {
  const fresh = cli({ realPath: "/home/u/.local/share/claude/versions/1.0.0", resolvedExecutable: "/home/u/.local/bin/claude" });
  const h = harness({
    alpha: {
      clis: { claude: fresh, codex: CODEX },
      guard: (target) => (target.id === "codex"
        ? { passed: false, reason: "it is in use by a running process" }
        : { passed: true, reason: null }),
    },
  });
  const { report } = await planAndRun(h, { hosts: ["alpha"], only: ["claude,codex"] }, { yes: true });
  const runner = h.runners.get("alpha")!;
  assert.equal(runner.guardCalls.length, 2);
  const claudeGuard = runner.guardCalls.find((c) => c.target === "claude")!;
  assert.deepEqual(claudeGuard.guard, {
    expectedRealPath: "/home/u/.local/share/claude/versions/1.0.0",
    expectedExecutable: "/home/u/.local/bin/claude",
    expectedNpmPrefix: null,
  });
  assert.equal(result(report, "alpha", "claude").status, "updated");
  const codex = result(report, "alpha", "codex");
  assert.equal(codex.status, "skipped");
  assert.equal(codex.reason, "in_use");
  assert.equal(codex.note, "not updated: it is in use by a running process");
  assert.deepEqual(runner.execCalls.map(targetOfAction), ["claude"], "a refused guard never runs the updater");
  assert.equal(report.exitCode, 0);
});

for (const [reason, expected] of [
  ["it is no longer installed", "not_installed"],
  ["it now resolves to a different installation", "unknown_install_method"],
  ["its npm prefix changed", "unknown_install_method"],
  ["Pi has a custom update command (or its settings could not be read)", "custom_update_override"],
] as const) {
  test(`#13: a guard refusal (${reason}) is a clean skip`, async () => {
    const h = harness({ alpha: { clis: { claude: CLAUDE }, guard: () => ({ passed: false, reason }) } });
    const { report } = await planAndRun(h, { hosts: ["alpha"], only: ["claude"] }, { yes: true });
    const r = result(report, "alpha", "claude");
    assert.equal(r.status, "skipped");
    assert.equal(r.reason, expected);
    assert.equal(r.note, `not updated: ${reason}`);
    assert.equal(h.runners.get("alpha")!.execCalls.length, 0);
  });
}

test("#13: the recheck compares structured actions, not their redacted display strings", async () => {
  const h = harness({ alpha: { clis: { claude: CLAUDE } } });
  const plan = await planUpdates({ hosts: ["alpha"], only: ["claude"] }, h.deps);
  const t = plan.hosts[0]!.targets[0]!;
  assert.equal(t.action?.kind, "argv");
  // Same display string, different action (as two secrets masked to *** would be).
  t.action = { ...(t.action as Extract<ExecAction, { kind: "argv" }>), env: { API_TOKEN: "a-different-secret" } };
  t.displayCommand = "/home/u/.local/bin/claude update";
  const report = await executeUpdates(plan, { yes: true }, h.deps);
  const r = result(report, "alpha", "claude");
  assert.equal(r.status, "skipped");
  assert.match(r.note ?? "", /install changed since planning/);
  assert.equal(h.runners.get("alpha")!.execCalls.length, 0);
});

test("#26: an unreadable fresh baseline never falls back to the plan's version", async () => {
  const h = harness({ alpha: { clis: { claude: CLAUDE }, preflight: { claude: () => cli({ versionRaw: "Requires Node >= 22.0.0" }) } } });
  const { plan, report } = await planAndRun(h, { hosts: ["alpha"], only: ["claude"] }, { yes: true });
  assert.equal(plan.hosts[0]!.targets[0]!.currentVersion, "1.0.0");
  const r = result(report, "alpha", "claude");
  assert.equal(r.status, "failed");
  assert.equal(r.beforeVersion, null);
  assert.match(r.note ?? "", /could not read the current version/);
  assert.equal(h.runners.get("alpha")!.execCalls.length, 0);
  assert.ok(r.logPath && existsSync(r.logPath), "a failure log is written");
  assert.equal(report.exitCode, 1);
});

test("#14: unresolved remote cleanup is reported, blocks the local Rex Server step, and exits 1", async () => {
  const leftover = `could not confirm cleanup of Rex session rex-pack-update-abc on alpha: token=${SECRET}`;
  const h = harness({
    local: { rexServer: rexServer() },
    alpha: { clis: { claude: CLAUDE }, unresolvedCleanup: [leftover] },
  });
  const plan = await planUpdates({ only: ["claude,rex-server"], hosts: ["local,alpha"] }, h.deps);
  assert.equal(plan.cleanupWarnings?.length, 1);
  assert.ok(!plan.cleanupWarnings![0]!.includes(SECRET));
  assert.equal(plan.hosts.find((x) => x.hostLabel === "alpha")!.cleanupWarnings?.length, 1);
  const dry = await executeUpdates(plan, { dryRun: true }, h.deps);
  assert.equal(dry.exitCode, 1, "a dry run with leftovers exits 1");
  assert.equal(dry.cleanupWarnings?.length, 1);

  const report = await executeUpdates(plan, { yes: true }, h.deps);
  assert.equal(result(report, "alpha", "claude").status, "updated");
  const localRex = result(report, "local", "rex-server");
  assert.equal(localRex.status, "skipped");
  assert.match(localRex.note ?? "", /temporary sessions on other hosts may still be open/);
  assert.equal(h.runners.get("local")!.execCalls.length, 0);
  assert.equal(h.runners.get("local")!.restartCalls.length, 0);
  assert.equal(report.cleanupWarnings?.length, 1);
  assert.equal(hostReport(report, "alpha").cleanupWarnings?.length, 1);
  assert.ok(!JSON.stringify(toPublicUpdateReport(report)).includes(SECRET));
  assert.equal(report.exitCode, 1);
});

test("#14: a cleanupWarning on an exec result is surfaced when the runner tracks none itself", async () => {
  const h = harness({ alpha: { clis: { claude: CLAUDE }, execCleanupWarning: { claude: "could not confirm cleanup on alpha" } } });
  const { report } = await planAndRun(h, { hosts: ["alpha"], only: ["claude"] }, { yes: true });
  assert.equal(result(report, "alpha", "claude").status, "updated");
  assert.deepEqual(hostReport(report, "alpha").cleanupWarnings, ["could not confirm cleanup on alpha"]);
  assert.deepEqual(report.cleanupWarnings, ["could not confirm cleanup on alpha"]);
  assert.equal(report.exitCode, 1);
});

test("#16: a forced local restart is deferred when this process runs inside the local Rex server", async () => {
  const inside = harness({ local: { rexServer: rexServer(), sessions: BUSY } }, { env: { REX_BLOCK: "block:abc" } });
  const { report } = await planAndRun(inside, { localOnly: true, only: ["rex-server"] }, { yes: true, forceRexRestart: true });
  const r = result(report, "local", "rex-server");
  assert.equal(r.status, "restart_pending");
  assert.equal(r.note, "updated on disk (2.0.0); restart deferred (coordinator is running inside this Rex server)");
  assert.equal(inside.runners.get("local")!.execCalls.length, 1, "the disk is updated");
  assert.equal(inside.runners.get("local")!.restartCalls.length, 0, "the coordinator's server is never stopped");
  assert.equal(report.exitCode, 0);

  const outside = harness({ local: { rexServer: rexServer(), sessions: BUSY } }, { env: {} });
  const ran = await planAndRun(outside, { localOnly: true, only: ["rex-server"] }, { yes: true, forceRexRestart: true });
  assert.equal(result(ran.report, "local", "rex-server").status, "updated");
  assert.equal(outside.runners.get("local")!.restartCalls.length, 1);
});

test("#19: one deadline per target covers preflight, exec, and restart", async () => {
  const slow = harness({ alpha: { clis: { claude: CLAUDE }, preflightDelayMs: 120 } });
  const { report } = await planAndRun(slow, { hosts: ["alpha"], only: ["claude"] }, { yes: true, timeoutMs: 60 });
  const r = result(report, "alpha", "claude");
  assert.equal(r.status, "failed");
  assert.equal(r.note, "timed out");
  assert.ok(r.logPath && existsSync(r.logPath));
  assert.equal(slow.runners.get("alpha")!.execCalls.length, 0);
  assert.ok(slow.runners.get("alpha")!.preflightSignals[0] instanceof AbortSignal, "preflight gets a deadline signal");
  assert.equal(report.exitCode, 1);

  const h = harness({ alpha: { clis: { claude: CLAUDE }, rexServer: rexServer(), preflightDelayMs: 30 } });
  await planAndRun(h, { hosts: ["alpha"], only: ["claude,rex-server"] }, { yes: true, timeoutMs: 1_000 });
  const runner = h.runners.get("alpha")!;
  for (const o of runner.execOpts) assert.ok(o.timeoutMs <= 975, `exec budget ${o.timeoutMs} is what is left`);
  assert.ok(runner.restartCalls[0]!.timeoutMs <= 975, `restart budget ${runner.restartCalls[0]!.timeoutMs} is what is left`);
});

test("#22: a failed fleet listing is kept on the plan and report and exits 1; --local is unaffected", async () => {
  const base = fakeRex(["alpha"]);
  const broken: RexExec = {
    async runRex(args, opts) {
      if (args.join(" ") === "hosts --json") return fail("rex hosts: connection refused", 1);
      return base.runRex(args, opts);
    },
  };
  const h = harness({ local: { clis: { claude: CLAUDE } } }, {}, broken);
  const plan = await planUpdates({ only: ["claude"] }, h.deps);
  assert.match(plan.discoveryError ?? "", /Could not list Rex hosts/);
  assert.ok((plan.warnings ?? []).length > 0);
  assert.equal(toPublicUpdatePlan(plan).discoveryError, plan.discoveryError);
  const dry = await executeUpdates(plan, { dryRun: true }, h.deps);
  assert.equal(dry.discoveryError, plan.discoveryError);
  assert.equal(dry.exitCode, 1);
  const run = await executeUpdates(plan, { yes: true }, h.deps);
  assert.equal(result(run, "local", "claude").status, "updated");
  assert.equal(run.exitCode, 1, "an incomplete fleet is not a success");

  const local = await planUpdates({ localOnly: true, only: ["claude"] }, h.deps);
  assert.equal(local.discoveryError, null);
  assert.equal((await executeUpdates(local, { dryRun: true }, h.deps)).exitCode, 0);
});

test("#23: a target that fails at preflight gets a redacted 0600 failure log", async () => {
  const h = harness({ alpha: { clis: { claude: CLAUDE }, preflight: { claude: () => cli({ probeError: `probe died token=${SECRET}` }) } } });
  const { report } = await planAndRun(h, { hosts: ["alpha"], only: ["claude"] }, { yes: true });
  const r = result(report, "alpha", "claude");
  assert.equal(r.status, "failed");
  assert.ok(r.logPath);
  assert.ok(r.logPath.endsWith("-claude.log"));
  assert.equal(mode(r.logPath), 0o600);
  const log = readFileSync(r.logPath, "utf8");
  assert.match(log, /status: failed/);
  assert.ok(!log.includes(SECRET));
  assert.equal(report.exitCode, 1);
});

test("#28: a busy skip or a decline keeps an existing disk != running restart visible", async () => {
  const pending = rexServer({ runningVersion: "rex 0.1.0", diskVersion: "rex 0.2.0" });
  const yes = harness({ alpha: { rexServer: pending, sessions: BUSY } });
  const skipped = await planAndRun(yes, { hosts: ["alpha"], only: ["rex-server"] }, { yes: true });
  const r = result(skipped.report, "alpha", "rex-server");
  assert.equal(r.status, "restart_pending");
  assert.equal(r.reason, "active_sessions");
  assert.equal(r.beforeVersion, "0.1.0");
  assert.equal(r.afterVersion, "0.2.0");
  assert.equal(r.diskVersion, "0.2.0");
  assert.equal(r.note, "disk already at 0.2.0, running 0.1.0; restart skipped (active sessions)");
  assert.equal(yes.runners.get("alpha")!.execCalls.length, 0, "the disk is left untouched");
  assert.equal(skipped.report.summary.restartPending, 1);

  const ask = harness({ alpha: { rexServer: pending, sessions: BUSY } }, { confirmPlan: async () => true, confirmRexRestart: async () => false });
  const declined = await planAndRun(ask, { hosts: ["alpha"], only: ["rex-server"] }, {});
  const d = result(declined.report, "alpha", "rex-server");
  assert.equal(d.status, "restart_pending");
  assert.equal(d.reason, "user_declined");
  assert.equal(ask.runners.get("alpha")!.execCalls.length, 0);

  const same = harness({ alpha: { rexServer: rexServer(), sessions: BUSY } });
  const plain = await planAndRun(same, { hosts: ["alpha"], only: ["rex-server"] }, { yes: true });
  assert.equal(result(plain.report, "alpha", "rex-server").status, "skipped", "no pending restart when disk == running");
});

// ---------------------------------------------------------------------------------------------------
// Round 2 review regressions (runner)

test("R1-16: a forced local restart is deferred when the ancestry shows the local Rex server, even with a clean env", async () => {
  const cases: Array<[string, RunnerDeps["processAncestry"], number | undefined, boolean]> = [
    ["an ancestor is the server PID", () => [{ pid: 500, ppid: 400, comm: "/bin/zsh" }, { pid: 400, ppid: 1, comm: "/opt/x/server-launcher" }], 400, true],
    ["an ancestor is a rex process", () => [{ pid: 500, ppid: 400, comm: "-zsh" }, { pid: 400, ppid: 1, comm: "/Users/u/.local/bin/rex" }], undefined, true],
    ["the ancestry cannot be read", () => null, undefined, true],
    ["a verified ancestry outside Rex", () => [{ pid: 500, ppid: 1, comm: "/usr/sbin/sshd" }], 400, false],
  ];
  for (const [what, processAncestry, statusPid, deferred] of cases) {
    const h = harness({ local: { rexServer: rexServer(), sessions: BUSY, ...(statusPid ? { statusPid } : {}) } }, { env: {}, processAncestry });
    const { report } = await planAndRun(h, { localOnly: true, only: ["rex-server"] }, { yes: true, forceRexRestart: true });
    const r = result(report, "local", "rex-server");
    assert.equal(r.status, deferred ? "restart_pending" : "updated", what);
    assert.equal(h.runners.get("local")!.restartCalls.length, deferred ? 0 : 1, what);
    if (deferred) assert.match(r.note ?? "", /restart deferred/, what);
  }
});

test("R1-19: nested version reads and the restart get the target's deadline signal, not just the caller's", async () => {
  const h = harness({ alpha: { clis: { claude: CLAUDE }, rexServer: rexServer() } });
  await planAndRun(h, { hosts: ["alpha"], only: ["claude,rex-server"] }, { yes: true, timeoutMs: 5_000 });
  const runner = h.runners.get("alpha")!;
  assert.equal(runner.readCalls.length, 2);
  for (const c of runner.readCalls) {
    assert.ok(c.signal instanceof AbortSignal, "the version read gets the deadline signal");
    assert.ok((c.timeoutMs ?? Infinity) <= 5_000);
  }
  assert.ok(runner.restartCalls[0]!.signal instanceof AbortSignal, "the restart gets the deadline signal");
});

test("R1-23: targets that failed during planning get failure logs, alone or next to other work", async () => {
  const failing = cli({ probeError: `probe died token=${SECRET}` });
  const only = harness({ alpha: { clis: { claude: failing } } });
  const a = await planAndRun(only, { hosts: ["alpha"], only: ["claude"] }, { yes: true });
  const r = result(a.report, "alpha", "claude");
  assert.equal(r.status, "failed");
  assert.ok(a.report.logDir, "a log directory is created even with nothing planned");
  assert.ok(r.logPath && existsSync(r.logPath));
  assert.equal(mode(r.logPath), 0o600);
  assert.ok(!readFileSync(r.logPath, "utf8").includes(SECRET));
  assert.equal(a.report.exitCode, 1);

  const mixed = harness({ alpha: { clis: { claude: failing, codex: CODEX } } });
  const b = await planAndRun(mixed, { hosts: ["alpha"], only: ["claude,codex"] }, { yes: true });
  assert.equal(result(b.report, "alpha", "codex").status, "updated");
  const failed = result(b.report, "alpha", "claude");
  assert.ok(failed.logPath && existsSync(failed.logPath), "the initially failed target has a log in a mixed run");
});

test("R1-26: the Rex server is never updated or restarted without verified running and disk versions", async () => {
  for (const missing of [{ runningVersion: null }, { diskVersion: null }] as const) {
    const h = harness({ alpha: { rexServer: rexServer(missing) } });
    const { report } = await planAndRun(h, { hosts: ["alpha"], only: ["rex-server"] }, { yes: true });
    const r = result(report, "alpha", "rex-server");
    assert.equal(r.status, "failed", JSON.stringify(missing));
    assert.match(r.note ?? "", /could not read the (running|installed) Rex Server version/);
    assert.equal(h.runners.get("alpha")!.execCalls.length, 0);
    assert.equal(h.runners.get("alpha")!.restartCalls.length, 0);
  }
});

test("R1-28: a busy host keeps a pending Homebrew restart visible", async () => {
  const brew = rexServer({
    brewFormula: "rex", runningVersion: "rex 1.0.0", diskVersion: "rex 1.1.0", binaryMatchesRunning: false,
    runningBinaryPath: "/opt/homebrew/Cellar/rex/1.0.0/bin/rex", pathBinaryPath: "/opt/homebrew/Cellar/rex/1.1.0/bin/rex",
    stableLinkPath: "/opt/homebrew/bin/rex", serviceManager: "launchd", os: "darwin", arch: "arm64",
  });
  const h = harness({ alpha: { rexServer: brew, sessions: { count: 1, unknown: false, sessionIds: ["s1"] } } });
  const { report } = await planAndRun(h, { hosts: ["alpha"], only: ["rex-server"] }, { yes: true });
  const r = result(report, "alpha", "rex-server");
  assert.equal(r.status, "restart_pending");
  assert.equal(r.diskVersion, "1.1.0");
  assert.equal(h.runners.get("alpha")!.execCalls.length, 0);
});

test("R2-31: targets that resolve to the same installation and method are updated once, with every name kept", async () => {
  const shared = cli({ resolvedPath: "/opt/team/bin/codex", realPath: "/opt/team/bin/codex", versionRaw: "codex-cli 0.1.0" }, "codex");
  const config = { workers: { team: { use: "codex", command: "/opt/team/bin/codex" } } };
  const h = harness({ alpha: { clis: { codex: shared, team: shared }, guard: () => ({ passed: true, reason: null }) } }, { config });
  const { plan, report } = await planAndRun(h, { hosts: ["alpha"], only: ["codex,team"] }, { yes: true });
  const targets = plan.hosts[0]!.targets.filter((t) => t.kind === "cli");
  assert.equal(targets.length, 1, JSON.stringify(targets.map((t) => t.targetId)));
  assert.equal(targets[0]!.targetId, "codex");
  assert.ok(targets[0]!.aliases.includes("team"), "the folded target keeps the worker name");
  const runner = h.runners.get("alpha")!;
  assert.equal(runner.execCalls.length, 1, "one installer run for one installation");
  assert.equal(runner.guardCalls.length, 1);
  assert.ok(runner.guardCalls[0]!.target === "codex");
  assert.equal(result(report, "alpha", "codex").status, "updated");

  // When one of them is in use, the shared installation is not updated through the other.
  const busy = harness({
    alpha: { clis: { codex: shared, team: { ...shared, inUse: true, inUseReason: "1 active rex-pack job" } } },
  }, { config });
  const b = await planAndRun(busy, { hosts: ["alpha"], only: ["codex,team"] }, { yes: true });
  const codex = result(b.report, "alpha", "codex");
  assert.equal(codex.status, "skipped");
  assert.equal(codex.reason, "in_use");
  assert.equal(busy.runners.get("alpha")!.execCalls.length, 0);
});

// ---------------------------------------------------------------------------------------------------
// Round 3 regressions

test("R1-26: a Homebrew Rex server with an unread disk version is never upgraded or restarted", async () => {
  const brew = rexServer({
    brewFormula: "rex", runningVersion: "rex 1.0.0", diskVersion: null, os: "darwin", arch: "arm64", serviceManager: "launchd",
    runningBinaryPath: "/opt/homebrew/Cellar/rex/1.0.0/bin/rex", pathBinaryPath: "/opt/homebrew/bin/rex",
    stableLinkPath: "/opt/homebrew/bin/rex", binaryMatchesRunning: false, serviceVerified: true,
  });
  const h = harness({ alpha: { rexServer: brew } });
  const { report } = await planAndRun(h, { hosts: ["alpha"], only: ["rex-server"] }, { yes: true });
  const r = result(report, "alpha", "rex-server");
  assert.equal(r.status, "failed");
  assert.match(r.note ?? "", /could not read the installed Rex Server version/);
  assert.equal(h.runners.get("alpha")!.execCalls.length, 0, "brew upgrade never ran");
  assert.equal(h.runners.get("alpha")!.restartCalls.length, 0);
});

test("R3-32: an unlinked Homebrew keg is skipped, never replaced from a release archive", async () => {
  const keg = rexServer({
    brewFormula: "rex", stableLinkPath: null, os: "darwin", arch: "arm64", serviceManager: "launchd",
    runningBinaryPath: "/opt/homebrew/Cellar/rex/0.1.0/bin/rex", pathBinaryPath: "/opt/homebrew/Cellar/rex/0.1.0/bin/rex",
  });
  const h = harness({ alpha: { rexServer: keg } });
  const { report } = await planAndRun(h, { hosts: ["alpha"], only: ["rex-server"] }, { yes: true });
  const r = result(report, "alpha", "rex-server");
  assert.equal(r.status, "skipped");
  assert.equal(r.method, "homebrew");
  assert.equal(h.runners.get("alpha")!.execCalls.length, 0, "nothing was downloaded or replaced");
});

test("R4 R1-25: specs carry worker names fixed against every configured target, so a retargeted ID is not Codex's", async () => {
  const seen = new Map<string, readonly string[] | undefined>();
  const h = harness({
    alpha: {
      clis: { codex: CODEX },
      guard: (target) => {
        seen.set(target.id, (target as TargetSpec & { workerNames?: readonly string[] }).workerNames);
        return { passed: true, reason: null };
      },
    },
  }, { config: { workers: { codex: { use: "pi" } } } as never });
  // Only codex is selected: the scope still comes from the full list, where Pi owns the `codex` worker.
  const { report } = await planAndRun(h, { hosts: ["alpha"], only: ["codex"] }, { yes: true });
  assert.equal(result(report, "alpha", "codex").status, "updated");
  assert.deepEqual(seen.get("codex"), [], "a job for worker `codex` runs Pi and never marks Codex busy");
});

// ---------------------------------------------------------------------------------------------------
// Round 5 regressions

test("R5-33 a waiting job for any CLI folded into a shared installation keeps it skipped in preflight and the guard", async () => {
  const shared = cli({ resolvedPath: "/opt/shared/bin/agent", realPath: "/opt/shared/bin/agent", versionRaw: "1.0.0" });
  // A job for Codex (by provider only, or by worker name only) while Claude survives the fold.
  const busyFor = (target: TargetSpec, pair: [string | null, string | null, number]): boolean => {
    const raw = { v: 1, os: "linux", arch: "amd64", clis: { [target.id]: { installed: true } }, ps: { ok: true, counts: {} }, rex: null };
    return inventoryFromProbe(raw, [target], "alpha", { jobs: { state: "ok", names: {}, pairs: [pair] } }).clis[target.id]!.inUse;
  };
  for (const pair of [["codex", null, 1], [null, "codex", 1]] as Array<[string | null, string | null, number]>) {
    const seen: TargetSpec[] = [];
    // Preflight: the waiting Codex job is already there.
    const pre = harness({
      alpha: {
        clis: { claude: shared, codex: shared },
        preflight: { claude: (t) => { seen.push(t); return { ...shared, inUse: busyFor(t, pair) }; } },
        guard: () => ({ passed: true, reason: null }),
      },
    });
    const p = await planAndRun(pre, { hosts: ["alpha"], only: ["claude,codex"] }, { yes: true });
    const targets = p.plan.hosts[0]!.targets.filter((t) => t.kind === "cli");
    assert.equal(targets.length, 1, JSON.stringify(targets.map((t) => t.targetId)));
    assert.equal(targets[0]!.targetId, "claude");
    assert.ok(targets[0]!.aliases.includes("codex"));
    assert.equal(seen.length, 1, "preflight ran on the merged target");
    const r = result(p.report, "alpha", "claude");
    assert.equal(r.status, "skipped", JSON.stringify(pair));
    assert.equal(r.reason, "in_use");
    assert.equal(pre.runners.get("alpha")!.execCalls.length, 0, "the updater never ran");

    // Final guard: the job starts waiting after preflight.
    const late = harness({
      alpha: {
        clis: { claude: shared, codex: shared },
        guard: (t) => (busyFor(t, pair) ? { passed: false, reason: "it is in use by an active rex-pack job" } : { passed: true, reason: null }),
      },
    });
    const g = await planAndRun(late, { hosts: ["alpha"], only: ["claude,codex"] }, { yes: true });
    assert.equal(late.runners.get("alpha")!.guardCalls.length, 1);
    assert.equal(late.runners.get("alpha")!.execCalls.length, 0, `the guard refused ${JSON.stringify(pair)}`);
    assert.notEqual(result(g.report, "alpha", "claude").status, "updated");
  }
});

// ---------------------------------------------------------------------------------------------------
// Round 6 regressions

test("R5-33 (R6) folded member IDs are kept apart from worker aliases: a `pi` worker on the folded Codex still marks the shared install busy", async () => {
  const shared = cli({ resolvedPath: "/opt/shared/bin/agent", realPath: "/opt/shared/bin/agent", versionRaw: "1.0.0" });
  // `codex` is a worker alias of Claude AND the folded target's ID; Codex owns the `pi` worker.
  const config = { workers: { codex: { use: "claude" }, pi: { use: "codex" } } } as never;
  const busyFor = (target: TargetSpec, jobs: { names: Record<string, number>; pairs?: Array<[string | null, string | null, number]> }): boolean => {
    const raw = { v: 1, os: "linux", arch: "amd64", clis: { [target.id]: { installed: true } }, ps: { ok: true, counts: {} }, rex: null };
    return inventoryFromProbe(raw, [target], "alpha", { jobs: { state: "ok", ...jobs } }).clis[target.id]!.inUse;
  };
  const cases = [
    { names: { pi: 1 }, pairs: [["codex", "pi", 1]] as Array<[string | null, string | null, number]> },
    { names: { codex: 1 }, pairs: [["codex", null, 1]] as Array<[string | null, string | null, number]> },
    { names: { codex: 1 } }, // legacy provider-only row, no pair data
  ];
  for (const jobs of cases) {
    const label = JSON.stringify(jobs);
    const seen: TargetSpec[] = [];
    const pre = harness({
      alpha: {
        clis: { claude: shared, codex: shared },
        preflight: { claude: (t) => { seen.push(t); return { ...shared, inUse: busyFor(t, jobs) }; } },
        guard: () => ({ passed: true, reason: null }),
      },
    }, { config });
    const p = await planAndRun(pre, { hosts: ["alpha"], only: ["claude,codex"] }, { yes: true });
    const targets = p.plan.hosts[0]!.targets.filter((t) => t.kind === "cli");
    assert.equal(targets.length, 1, JSON.stringify(targets.map((t) => t.targetId)));
    assert.equal(targets[0]!.targetId, "claude");
    assert.equal(seen.length, 1, "preflight ran on the merged target");
    const scoped = seen[0] as TargetSpec & { workerNames?: readonly string[]; providers?: readonly string[] };
    assert.ok(scoped.workerNames?.includes("pi"), `pi worker counts: ${JSON.stringify(scoped.workerNames)}`);
    assert.ok(scoped.providers?.includes("codex"), `codex provider counts: ${JSON.stringify(scoped.providers)}`);
    assert.ok(!scoped.providers?.includes("pi"), `pi is a worker name, not a folded provider: ${JSON.stringify(scoped.providers)}`);
    assert.equal(result(p.report, "alpha", "claude").status, "skipped", label);
    assert.equal(result(p.report, "alpha", "claude").reason, "in_use", label);
    assert.equal(pre.runners.get("alpha")!.execCalls.length, 0, `preflight refused ${label}`);
    // Public JSON never carries the internal member IDs.
    assert.equal("mergedTargetIds" in toPublicTargetPlan(targets[0]!), false);

    const late = harness({
      alpha: {
        clis: { claude: shared, codex: shared },
        guard: (t) => (busyFor(t, jobs) ? { passed: false, reason: "it is in use by an active rex-pack job" } : { passed: true, reason: null }),
      },
    }, { config });
    const g = await planAndRun(late, { hosts: ["alpha"], only: ["claude,codex"] }, { yes: true });
    assert.equal(late.runners.get("alpha")!.guardCalls.length, 1);
    assert.equal(late.runners.get("alpha")!.execCalls.length, 0, `the guard refused ${label}`);
    const r = result(g.report, "alpha", "claude");
    assert.equal(r.status, "skipped", label);
    assert.equal(r.reason, "in_use", label);
  }
});
