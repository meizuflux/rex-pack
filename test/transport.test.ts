import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { loadConfig, saveConfig, setField, type Config } from "../src/config.ts";
import { callControl, MAX_SOCKET_FRAME, RejectedOperation, serveControl } from "../src/host/control.ts";
import { EventLog, readEvents } from "../src/host/eventlog.ts";
import { hostDirectory } from "../src/host/hoststate.ts";
import { HostSpec, LogEvent, SocketRequest } from "../src/host/protocol.ts";
import { saveScreen, screenPath } from "../src/jobfiles.ts";
import { cleanup, followUp, launch, transportFor, wait, type Ctx } from "../src/jobs.ts";
import { Store, type Job } from "../src/store.ts";
import { HostTransport } from "../src/transports/host.ts";
import { adapters, opencodeAcp, resolveWorker } from "../src/workers.ts";
import { FakeClock, FakeRex } from "./fake-rex.ts";

function setup(t: TestContext, config: Config = {}) {
  const workdir = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-transport-")));
  const store = new Store(":memory:");
  t.after(() => {
    store.close();
    rmSync(workdir, { recursive: true, force: true });
  });
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  const claude = join(workdir, "claude");
  writeFileSync(claude, `#!/bin/sh
[ "$*" = "auth status --json" ] || exit 2
printf '%s\n' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max"}'
`, { mode: 0o700 });
  config = { workers: {
    ...config.workers,
    codex: { transport: "pane", ...config.workers?.codex },
    claude: { command: claude, ...config.workers?.claude },
  } };
  const ctx: Ctx = { store, stateDir: join(workdir, "state"), rex, clock, parentBlock: "block:p", config, skipInstallCheck: true };
  return { ctx, rex, workdir };
}

test("effort saved by field or legacy pair follows alias and variant precedence", () => {
  const config: Config = { workers: {
    claude: { args: ["--effort", "medium", "--verbose"] },
    opus: { use: "claude", effort: "max" },
    secondary: { use: "claude" },
  } };
  assert.equal(resolveWorker("claude", config).effort, "medium");
  assert.equal(resolveWorker("claude-code", config).effort, "medium");
  assert.deepEqual(resolveWorker("claude-code", config).args("/j"), ["--permission-mode", "auto", "--add-dir", "/j", "--effort", "medium"]);
  assert.equal(resolveWorker("opus", config).effort, "max");
  assert.equal(resolveWorker("secondary", config).effort, null);
  assert.equal(resolveWorker("claude-code", config, undefined, "low").effort, "low");
  assert.equal(resolveWorker("claude-code", { workers: { "claude-code": { effort: "high" }, ...config.workers } }).effort, "high");
  assert.deepEqual(resolveWorker("pi", {}, undefined, "high").args("/j").slice(-2), ["--thinking", "high"]);
  const grok = resolveWorker("grok", { workers: { grok: { args: ["--reasoning-effort", "high"] } } });
  assert.equal(grok.effort, "high");
  assert.equal(grok.transport, "structured");
  assert.throws(() => resolveWorker("agy", {}, undefined, "high"), /doesn't know how .* selects effort/);
  assert.throws(() => resolveWorker("claude", { workers: { claude: { effort: "high", args: ["--effort", "low"] } } },
    undefined, "medium"), /sets effort high but its args set effort low/);
  for (const worker of Object.keys(adapters)) {
    assert.equal(resolveWorker(worker, {}).transport,
      ["claude", "codex", "grok", "opencode", "muse"].includes(worker) ? "structured" : "pane");
  }
  assert.equal(resolveWorker("muse", {}, "muse-wonder-1.0").model, "muse-wonder-1.0");
  assert.equal(resolveWorker("muse", {}, undefined, "low").effort, "low");
  assert.equal(resolveWorker("muse", { workers: { muse: { effort: "medium" } } }).effort, "medium");
});

test("opencode is structured only and selects model and effort through ACP", () => {
  const worker = resolveWorker("opencode", {});
  assert.equal(worker.adapter.structured, "opencode");
  assert.equal(worker.transport, "structured");
  assert.deepEqual(opencodeAcp.args, ["acp"]);
  const picked = resolveWorker("opencode", {}, "opencode/big-pickle", "high");
  assert.equal(picked.model, "opencode/big-pickle");
  assert.equal(picked.effort, "high");
  assert.deepEqual(picked.args("/job"), ["-m", "opencode/big-pickle"]);
  assert.throws(() => resolveWorker("opencode", { workers: { opencode: { transport: "pane" } } }),
    /structured/);
});

test("approval precedence is the launch flag, worker config, and then automatic review", () => {
  const config: Config = { workers: { claude: { approvals: "ask" }, opus: { use: "claude" } } };
  assert.equal(resolveWorker("claude", {}).approvals, "auto");
  assert.equal(resolveWorker("claude", config).approvals, "ask");
  assert.equal(resolveWorker("claude-code", config).approvals, "ask");
  assert.equal(resolveWorker("opus", config).approvals, "auto");
  assert.equal(resolveWorker("claude", config, undefined, undefined, "auto").approvals, "auto");
  for (const name of ["grok", "pi"]) {
    assert.equal(resolveWorker(name, {}).approvals, "auto");
    assert.throws(() => resolveWorker(name, {}, undefined, undefined, "ask"), /approvals ask is unavailable/);
  }
  assert.equal(resolveWorker("muse", {}, undefined, undefined, "ask").approvals, "ask");
});

test("pane approval flags match the posture and respect arguments supplied by the user", () => {
  const jobDir = ["--add-dir", "/j"];
  const sandbox = ["-s", "workspace-write"];
  const codexPolicy = ["-a", "on-request"];
  for (const { worker, auto, ask, explicit } of [
    { worker: "claude", auto: ["--permission-mode", "auto", ...jobDir], ask: jobDir,
      explicit: ["--permission-mode=default"] },
    { worker: "codex", auto: [...sandbox, ...codexPolicy, "--approve-for-me", ...jobDir], ask: [...sandbox, ...codexPolicy, ...jobDir],
      explicit: ["--approve-for-me"] },
    { worker: "agy", auto: ["--mode", "auto", ...jobDir], ask: jobDir,
      explicit: ["--mode", "manual"] },
  ]) {
    const config: Config = { workers: { [worker]: { transport: "pane" } } };
    assert.deepEqual(resolveWorker(worker, config).args("/j"), auto);
    assert.deepEqual(resolveWorker(worker, config, undefined, undefined, "ask").args("/j"), ask);
    assert.deepEqual(resolveWorker(worker, { workers: { [worker]: { args: explicit } } }).args("/j"), [...ask, ...explicit]);
  }
  for (const args of [["-a", "on-request"], ["--ask-for-approval=on-request"], ["-c", 'approval_policy="on-request"']]) {
    assert.deepEqual(resolveWorker("codex", { workers: { codex: { args } } }).args("/j"), [...sandbox, ...jobDir, ...args]);
  }
  const args = ['--config=approvals_reviewer="user"'];
  assert.deepEqual(resolveWorker("codex", { workers: { codex: { args } } }).args("/j"), [...sandbox, ...codexPolicy, ...jobDir, ...args]);
});

test("pane launch emits one resolved Claude or Codex effort argument and preserves other args", async (t) => {
  const { ctx, rex, workdir } = setup(t, { workers: {
    claude: { effort: "high", args: ["--effort", "high", "--verbose"] },
    codex: { args: ["-c", "model_reasoning_effort=medium", "-c", "other=true"] },
  } });
  const configHome = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(workdir, "claude-config");
  t.after(() => {
    if (configHome === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = configHome;
  });
  const claude = await launch(ctx, { worker: "claude", task: "x", workdir });
  assert.equal(claude.transport, "pane");
  assert.deepEqual(rex.opened[0]?.args.slice(-5), ["--add-dir", claude.job_dir, "--verbose", "--effort", "high"]);
  const codex = await launch(ctx, { worker: "codex", task: "x", workdir, effort: "low" });
  assert.equal(codex.transport, "pane");
  assert.deepEqual(rex.opened[1]?.args, [
    "-s", "workspace-write", "-a", "on-request", "--approve-for-me", "--add-dir", codex.job_dir,
    "-c", "other=true", "-c", "model_reasoning_effort=low",
  ]);
  await assert.rejects(transportFor(codex, ctx).respond(codex, "r1", { kind: "approve" }, 1), /answer it in the pane/);
});

test("the config round-trips effort and transport and dispatches to the structured trust check", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const path = join(workdir, "config.json");
  const config = setField(setField({}, "codex.effort", "high"), "codex.transport", "structured");
  saveConfig(config, path);
  assert.deepEqual(loadConfig(path), config);
  assert.throws(() => setField(config, "codex.transport", "host"), /structured/);
  const launched = await launch({ ...ctx, config }, { worker: "codex", task: "x", workdir });
  assert.equal(launched.transport, "host");
  assert.equal(launched.status, "blocked");
  assert.match(launched.detail ?? "", /folder is untrusted/);
  assert.equal(rex.opened.length, 0);
});

test("a pane wait from an earlier prompt cannot finish a newer prompt", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const first = await launch(ctx, { worker: "codex", task: "x", workdir });
  rex.report("done");
  const savingScreen = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const readScreen = rex.screen.bind(rex);
  rex.screen = async () => {
    rex.screen = readScreen;
    savingScreen.resolve();
    await resume.promise;
    return readScreen();
  };

  const waiting = wait(ctx, first.id);
  await savingScreen.promise;
  const second = await followUp(ctx, first.id, "next prompt");
  resume.resolve();
  assert.equal(second.status, "running");
  assert.equal(second.event_seq, first.event_seq + 1);
  assert.notEqual(second.command_id, first.command_id);
  assert.deepEqual(await waiting, second);
});

test("cleanup keeps the pane reference and worktree after an unconfirmed close, even with force", async (t) => {
  const { ctx, rex, workdir } = setup(t);
  const git = (...args: string[]) => execFileSync("git", ["-C", workdir, ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "init", "--allow-empty");
  const job = await launch(ctx, { worker: "codex", task: "x", workdir, worktree: true });
  rex.closeWorks = false;
  const first = await cleanup(ctx, job.id, true);
  assert.equal(first.pane, "unconfirmed");
  assert.equal(first.worktree, "kept");
  assert.match(first.reason ?? "", /still listed/);
  assert.ok(existsSync(job.workdir));
  assert.equal(ctx.store.get(job.id).block_id, job.block_id);
  assert.equal(ctx.store.get(job.id).branch, job.branch);
  assert.equal(ctx.store.get(job.id).status, "running");
  assert.ok(git("branch", "--list", job.branch!).includes(job.branch!));

  rex.closeWorks = true;
  const second = await cleanup(ctx, job.id);
  assert.deepEqual([second.pane, second.worktree], ["closed", "removed"]);
  assert.equal(ctx.store.get(job.id).block_id, null);
  assert.equal(ctx.store.get(job.id).status, "cancelled");
  assert.ok(!existsSync(job.workdir));
});

test("host schemas bind socket decisions and exclude secret answers from resolution events", () => {
  const token = "a".repeat(64);
  assert.ok(SocketRequest.safeParse({ op: "respond", token, id: "r1", seq: 2, decision: { kind: "approve" } }).success);
  assert.ok(!SocketRequest.safeParse({ op: "respond", token, id: "r1", decision: { kind: "approve" } }).success);
  assert.ok(!SocketRequest.safeParse({ op: "respond", token, id: "r1", seq: 2, decision: { kind: "cancel" } }).success);
  assert.ok(!SocketRequest.safeParse({ op: "hello", token: "short" }).success);

  const resolved = { seq: 3, at: "2026-01-01T00:00:00Z", type: "request.resolved", id: "r1", outcome: "answer", by: "cli" };
  assert.ok(LogEvent.safeParse(resolved).success);
  assert.ok(!LogEvent.safeParse({ ...resolved, answers: { q1: "secret" } }).success);
  const policy = { ...resolved, by: "policy", outcome: "deny",
    native: { method: "mcpServer/elicitation/request", nativeId: "2", nativeTurnId: null } };
  assert.ok(LogEvent.safeParse(policy).success);
  assert.ok(!LogEvent.safeParse({ ...policy, native: { ...policy.native, content: "secret" } }).success);
  const spec = {
    version: 1, jobId: "job", stateDir: "/state", hostDir: "/state/hosts/job", jobDir: "/state/jobs/job", workdir: "/work",
    provider: "codex", command: "/bin/codex", model: null, effort: "low", trust: { folder: true, hooks: false, reason: "test" },
    configHome: "/config", configDirEnv: "/config", cliDecisions: false,
  };
  assert.ok(HostSpec.safeParse(spec).success);
  assert.ok(!HostSpec.safeParse({ ...spec, command: "codex" }).success);
});

// What HostSpec fills in for a spec written before automatic retry and host epochs existed.
const specDefaults = { retry: { usageLimits: true, afterInterruption: true }, epoch: 1 };

test("host specs round-trip the approval posture and config paths", () => {
  const base = {
    version: 1, jobId: "job", stateDir: "/state", hostDir: "/state/hosts/job", jobDir: "/state/jobs/job", workdir: "/work",
    command: "/bin/worker", model: null, effort: null, trust: { folder: true, hooks: true, reason: "test" },
    configHome: "/config", cliDecisions: false,
  };
  for (const provider of ["claude", "codex"]) {
    for (const configDirEnv of [null, "/config", ""]) {
      for (const approvals of ["auto", "ask"]) {
        const spec = { ...base, provider, configDirEnv, approvals };
        assert.deepEqual(HostSpec.parse(JSON.parse(JSON.stringify(spec))), { ...spec, ...specDefaults });
      }
    }
    assert.equal(HostSpec.parse({ ...base, provider, configDirEnv: null }).approvals, "ask");
    assert.equal(HostSpec.safeParse({ ...base, provider, configDirEnv: null, approvals: "invalid" }).success, false);
    assert.equal(HostSpec.safeParse({ ...base, provider }).success, false);
    assert.equal(HostSpec.safeParse({ ...base, provider, configDirEnv: "relative" }).success, false);
  }
});

test("tool log events and HostSpec header fields remain backwards-compatible and strictly validated", (t) => {
  const baseTool = {
    seq: 1,
    at: "2026-11-28T00:00:00.000Z",
    type: "tool",
    nativeTurnId: "n1",
    id: "t1",
    status: "completed",
    title: "npm test",
  };
  assert.deepEqual(LogEvent.parse(baseTool), baseTool);

  const enrichedTool = {
    ...baseTool,
    kind: "test",
    summary: "npm test",
    paths: ["test/transport.test.ts"],
    exitCode: 0,
    durationMs: 325,
    lines: { added: 4, removed: 1 },
    tests: { passed: 10, failed: 0, skipped: 1, total: 11 },
    progress: { current: 1, total: 2, label: "testing" },
  };
  assert.deepEqual(LogEvent.parse(enrichedTool), enrichedTool);

  assert.equal(LogEvent.safeParse({ ...baseTool, status: "progress" }).success, false);
  assert.equal(LogEvent.safeParse({ ...baseTool, kind: "unknown" }).success, false);
  assert.equal(LogEvent.safeParse({ ...baseTool, durationMs: -1 }).success, false);
  assert.equal(LogEvent.safeParse({ ...baseTool, progress: { current: 1, total: 0 } }).success, false);
  assert.equal(LogEvent.safeParse({ ...baseTool, lines: { added: 1, removed: 0, extra: 1 } }).success, false);

  const baseSpec = {
    version: 1, jobId: "job", stateDir: "/state", hostDir: "/state/hosts/job", jobDir: "/state/jobs/job", workdir: "/work",
    provider: "codex", command: "/bin/codex", model: null, effort: null, approvals: "ask",
    trust: { folder: true, hooks: true, reason: "test" }, configHome: "/config", configDirEnv: null, cliDecisions: false,
  };
  assert.deepEqual(HostSpec.parse(JSON.parse(JSON.stringify(baseSpec))), { ...baseSpec, ...specDefaults });
  const withHeader = { ...baseSpec, worker: "codex-high", label: "reskin", branch: "feat/tui" };
  assert.deepEqual(HostSpec.parse(JSON.parse(JSON.stringify(withHeader))), { ...withHeader, ...specDefaults });
  assert.equal(HostSpec.safeParse({ ...baseSpec, worker: "" }).success, false);
  assert.equal(HostSpec.safeParse({ ...baseSpec, label: "" }).success, false);
  assert.equal(HostSpec.safeParse({ ...baseSpec, branch: "" }).success, false);

  const hostDir = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-eventlog-")));
  t.after(() => rmSync(hostDir, { recursive: true, force: true }));
  const log = new EventLog(hostDir);
  const appended = log.append(
    { type: "tool", nativeTurnId: "n1", id: "t1", status: "started", title: "npm test", kind: "test", summary: "npm test" },
    "2026-11-28T00:00:00.000Z",
  );
  assert.equal(appended.seq, 1);
  assert.equal(appended.at, "2026-11-28T00:00:00.000Z");
  assert.deepEqual(readEvents(hostDir), [appended]);
});

test("HostTransport.report names the model from the log and keeps the worker's text", (t) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-report-")));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const transport = new HostTransport(new FakeRex(new FakeClock()), stateDir);
  const ready = (model: string | null) => ({ type: "session.ready", model, account: null, effective: {} });
  const started = (nativeTurnId: string) => ({ type: "turn.started", turn: 1, nativeTurnId, effective: {} });
  const model = (nativeTurnId: string, name: string) => ({ type: "model", nativeTurnId, model: name });
  const ended = (extra: object = {}) => ({ type: "turn.ended", turn: 1, status: "completed", report: null, ...extra });

  const cases: { name: string; events: object[]; snapshot: string | null; turn?: null; expected: string | null }[] = [
    { name: "turn.ended model wins", snapshot: "body\n", expected: "Model: from-ended\n\nbody\n",
      events: [ready("session"), started("n1"), model("n1", "from-event"), ended({ model: "from-ended" })] },
    { name: "the last model event for the turn's native ID wins", snapshot: "body", expected: "Model: last\n\nbody",
      events: [ready("session"), started("n1"), model("n1", "first"), model("n1", "last"), model("n2", "other"), ended()] },
    { name: "the session model is next", snapshot: "body", expected: "Model: session\n\nbody",
      events: [ready("session"), started("n1"), model("n2", "other"), ended()] },
    { name: "unknown when the provider names no model", snapshot: "body", expected: "Model: unknown\n\nbody",
      events: [ready(null), started("n1"), ended()] },
    { name: "a worker Model line with CRLF and a blank line is replaced, the rest kept byte for byte",
      snapshot: "Model: requested\r\n\r\nline 1\r\n\r\n  Model: not a header\nlast", expected: "Model: session\n\nline 1\r\n\r\n  Model: not a header\nlast",
      events: [ready("session"), started("n1"), ended()] },
    { name: "no turn gives no report", snapshot: "body", turn: null, expected: null,
      events: [ready("session"), started("n1"), ended()] },
    { name: "a missing snapshot gives no report", snapshot: null, expected: null,
      events: [ready("session"), started("n1"), ended()] },
  ];
  for (const [index, c] of cases.entries()) {
    const id = `report-${index}`;
    const hostDir = join(stateDir, "hosts", id);
    mkdirSync(join(hostDir, "turns", "1"), { recursive: true });
    writeFileSync(join(hostDir, "events.jsonl"), c.events
      .map((event, i) => JSON.stringify(LogEvent.parse({ seq: i + 1, at: "2026-01-01T00:00:00.000Z", ...event })) + "\n").join(""));
    if (c.snapshot !== null) writeFileSync(join(hostDir, "turns", "1", "result.md"), c.snapshot);
    const job = { id, turn: c.turn === undefined ? 1 : c.turn } as Job;
    assert.equal(transport.report(job), c.expected, c.name);
  }
});

test("saveScreen replaces the file, keeps 400 lines, and gives up on a hung pane", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-screen-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rex = new FakeRex(new FakeClock());
  const newJob = (name: string) => {
    const job = { job_dir: join(root, "jobs", name) };
    mkdirSync(job.job_dir, { recursive: true });
    return job;
  };

  const linked = newJob("linked");
  const target = join(root, "keep.txt");
  writeFileSync(target, "keep");
  symlinkSync(target, screenPath(linked));
  rex.screenText = Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join("\n");
  await saveScreen(rex, linked, "pane");
  assert.equal(readFileSync(target, "utf8"), "keep");
  const lines = readFileSync(screenPath(linked), "utf8").split("\n");
  assert.equal(lines.length, 400);
  assert.deepEqual([lines[0], lines.at(-1)], ["line 101", "line 500"]);

  const previous = openSync(screenPath(linked), "r");
  try {
    rex.screenText = "newer";
    await saveScreen(rex, linked, "pane");
    assert.equal(readFileSync(previous, "utf8"), lines.join("\n"));
    assert.equal(readFileSync(screenPath(linked), "utf8"), "newer");
  } finally {
    closeSync(previous);
  }

  const hung = newJob("hung");
  rex.screen = () => new Promise<string>(() => {});
  const began = Date.now();
  await saveScreen(rex, hung, "pane");
  const elapsed = Date.now() - began;
  assert.ok(elapsed >= 1400 && elapsed < 3000, `returned after ${elapsed} ms`);
  assert.equal(existsSync(screenPath(hung)), false);
  await saveScreen(rex, hung, null);
  assert.equal(existsSync(screenPath(hung)), false);
  assert.deepEqual(readdirSync(join(root, "jobs")).filter((name) => name.startsWith(".screen-")), []);
});

test("control socket takes one authenticated frame and answers with one reply line", async (t) => {
  const hostDir = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-control-")));
  t.after(() => rmSync(hostDir, { recursive: true, force: true }));
  const token = "ab".repeat(32);
  writeFileSync(join(hostDir, "token"), token + "\n", { mode: 0o600 });
  const socketPath = join(hostDir, "host.sock");
  const control = await serveControl(socketPath, hostDir, token, (op) => {
    if (op.op === "hello") return { ready: true };
    if (op.op === "interrupt") return;
    throw new Error("not handled");
  });
  t.after(() => control.close());
  const exchange = (payload: string) => new Promise<unknown>((resolve, reject) => {
    let reply = "";
    const connection = createConnection(socketPath);
    connection.setEncoding("utf8");
    connection.once("connect", () => connection.write(payload));
    connection.on("data", (chunk: string) => { reply += chunk; });
    connection.once("error", reject);
    connection.once("close", () => resolve(JSON.parse(reply)));
  });
  const frame = (op: Record<string, unknown>) => JSON.stringify({ token, ...op }) + "\n";

  assert.deepEqual(await exchange(frame({ op: "hello" })), { ok: true, value: { ready: true } });
  assert.deepEqual(await exchange(frame({ op: "interrupt" })), { ok: true });
  assert.deepEqual(await exchange(frame({ op: "hello", token: "0".repeat(64) })), { ok: false, error: "invalid host token" });
  assert.deepEqual(await exchange(frame({ op: "unknown" })), { ok: false, error: "invalid host request" });
  assert.deepEqual(await exchange(frame({ op: "shutdown" })), { ok: false, error: "not handled" });
  assert.deepEqual(await exchange(frame({ op: "hello" }) + frame({ op: "hello" })), { ok: false, error: "expected one JSONL frame" });
  assert.deepEqual(await exchange("x".repeat(MAX_SOCKET_FRAME + 1)), { ok: false, error: "expected one JSONL frame" });

  assert.deepEqual(await callControl(hostDir, socketPath, { op: "hello" }, 2000), { ready: true });
  await assert.rejects(callControl(hostDir, socketPath, { op: "shutdown" }, 2000), RejectedOperation);
});

test("control socket: an async handler answers past the idle timer, and a rejected promise is an error reply", async (t) => {
  const hostDir = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-control-")));
  t.after(() => rmSync(hostDir, { recursive: true, force: true }));
  const token = "ab".repeat(32);
  writeFileSync(join(hostDir, "token"), token + "\n", { mode: 0o600 });
  const socketPath = join(hostDir, "host.sock");
  const control = await serveControl(socketPath, hostDir, token, (op) => {
    if (op.op === "hello") return new Promise((resolve) => setTimeout(() => resolve({ ready: true }), 2500));
    if (op.op === "shutdown") return Promise.reject(new Error("refused later"));
    return { sync: true };
  });
  t.after(() => control.close());
  assert.deepEqual(await callControl(hostDir, socketPath, { op: "hello" }, 5000), { ready: true });
  await assert.rejects(callControl(hostDir, socketPath, { op: "shutdown" }, 2000), (error: Error) =>
    error instanceof RejectedOperation && error.message === "refused later");
  assert.deepEqual(await callControl(hostDir, socketPath, { op: "interrupt" }, 2000), { sync: true });
});

test("an old host that rejects the steer flag gets the send again without it", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-oldhost-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const job = { id: "old-host-job" } as Job;
  const hostDir = hostDirectory(stateDir, job.id);
  mkdirSync(hostDir, { recursive: true });
  writeFileSync(join(hostDir, "token"), "ab".repeat(32) + "\n", { mode: 0o600 });
  const socketPath = join(root, "old.sock");
  const frames: Record<string, unknown>[] = [];
  const server = createServer((client) => {
    let data = "";
    client.on("data", (chunk) => {
      data += chunk.toString();
      if (!data.includes("\n")) return;
      const frame = JSON.parse(data) as Record<string, unknown>;
      frames.push(frame);
      client.end(JSON.stringify("steer" in frame
        ? { ok: false, error: "invalid host request" }
        : { ok: true, value: { turn: 1, sentAt: 123 } }) + "\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  t.after(() => server.close());
  new EventLog(hostDir).append({ type: "host.started", pid: process.pid, startedAt: "x", socketPath });
  const transport = new HostTransport(new FakeRex(new FakeClock()), stateDir);
  assert.deepEqual(await transport.send(job, "more", "cmd-1", { steer: true }), { turn: 1, sentAt: 123 });
  assert.equal(frames.length, 2);
  assert.equal(frames[0]?.steer, true);
  assert.equal("steer" in frames[1]!, false);
});

const sp = (w: ReturnType<typeof resolveWorker>) => w.args("/j");

test("speed precedence is flag, own saved, then base worker for aliases and variants", () => {
  const config: Config = { workers: {
    codex: { speed: "priority", effort: "high", model: "m1", args: ["--search"] },
    mine: { use: "codex" },
    own: { use: "codex", speed: "flex" },
  } };
  assert.equal(resolveWorker("codex", config).speed, "priority");
  assert.equal(resolveWorker("codex", config, undefined, undefined, undefined, "fast").speed, "fast");
  assert.equal(resolveWorker("mine", config).speed, "priority");
  assert.equal(resolveWorker("own", config).speed, "flex");
  assert.equal(resolveWorker("own", config, undefined, undefined, undefined, "fast").speed, "fast");
  // A variant inherits only the speed.
  const variant = resolveWorker("mine", config);
  assert.equal(variant.effort, null);
  assert.equal(variant.model, null);
  assert.ok(!sp(variant).includes("--search"));
  assert.ok(!sp(variant).includes("model_reasoning_effort=high"));
  const alias = resolveWorker("claude-code", { workers: { claude: { speed: "fast" } } });
  assert.equal(alias.speed, "fast");
  assert.equal(resolveWorker("claude", {}).speed, null);
});

test("a built-in alias with its own speed ignores the base worker's conflicting speed", () => {
  const config = { workers: { claude: { speed: "invalid", args: ["--settings", '{"fastMode":true}'] } } };
  assert.equal(resolveWorker("claude-code", config, undefined, undefined, undefined, "fast").speed, "fast");
});

test("codex passes any speed as a TOML string and keeps it before --", () => {
  assert.deepEqual(sp(resolveWorker("codex", {}, undefined, "high", undefined, "priority")).slice(-4),
    ["-c", "model_reasoning_effort=high", "-c", 'service_tier="priority"']);
  assert.deepEqual(sp(resolveWorker("codex", {}, undefined, undefined, undefined, "true")).slice(-2), ["-c", 'service_tier="true"']);
  assert.deepEqual(sp(resolveWorker("codex", {}, undefined, undefined, undefined, 'a "b"')).slice(-2), ["-c", 'service_tier="a \\"b\\""']);
  const w = resolveWorker("codex", { workers: { codex: { args: ["--search", "--", "-x"] } } }, undefined, "low", undefined, "flex");
  assert.deepEqual(sp(w).slice(-7), ["--search", "-c", "model_reasoning_effort=low", "-c", 'service_tier="flex"', "--", "-x"]);
});

test("speed is refused where it has no setting, is empty, or is not fast for Claude", () => {
  for (const name of ["agy", "pi", "grok", "muse"]) {
    assert.throws(() => resolveWorker(name, {}, undefined, undefined, undefined, "fast"), /doesn't know how .* selects speed/, name);
  }
  assert.throws(() => resolveWorker("claude", {}, undefined, undefined, undefined, "priority"), /Claude speed must be fast/);
  assert.throws(() => resolveWorker("codex", {}, undefined, undefined, undefined, ""), /speed must not be empty/);
  const claude = resolveWorker("claude", {}, undefined, undefined, undefined, "fast");
  assert.equal(claude.speed, "fast");
  assert.ok(!sp(claude).some((a) => a.startsWith("--settings")));
});

test("legacy speed args migrate for codex and claude", () => {
  for (const args of [
    ["-c", "service_tier=priority"], ["--config", "service_tier=priority"], ["--config=service_tier=priority"],
    ["-c=service_tier=priority"], ["-cservice_tier =priority"], ["-c", 'service_tier="priority"'], ["-c", "service_tier='priority'"],
  ]) {
    const w = resolveWorker("codex", { workers: { codex: { args } } });
    assert.equal(w.speed, "priority", JSON.stringify(args));
    assert.equal(w.transport, "structured");
    assert.match(w.migration ?? "", /rex-pack config set codex\.speed priority && rex-pack config unset codex\.args/);
  }
  assert.equal(resolveWorker("codex", { workers: { codex: { args: ["-c", 'service_tier="a b"'] } } }).speed, "a b");
  assert.throws(() => resolveWorker("codex", { workers: { codex: { args: ["-c", "service_tier=[1,2]"] } } }), /cannot read/);
  assert.throws(() => resolveWorker("codex", { workers: { codex: { args: ["-c", 'service_tier="oops'] } } }), /cannot read/);
  for (const args of [["--settings", '{"fastMode":true}'], ['--settings={"fastMode":true}']]) {
    const w = resolveWorker("claude", { workers: { claude: { args } } });
    assert.equal(w.speed, "fast");
    assert.equal(w.transport, "structured");
    assert.deepEqual(sp(w), ["--permission-mode", "auto", "--add-dir", "/j"]);
  }
  for (const value of ["/tmp/s.json", '{"fastMode":true,"env":{}}', '{"fastMode":false}', "[true]"]) {
    const w = resolveWorker("claude", { workers: { claude: { args: ["--settings", value] } } });
    assert.equal(w.speed, null);
    assert.equal(w.transport, "pane");
    assert.ok(sp(w).includes(value));
  }
  // After --, args are not options.
  const after = resolveWorker("codex", { workers: { codex: { args: ["--", "-c", "service_tier=fast"] } } });
  assert.equal(after.speed, null);
});

test("compact -cservice_tier and TOML \\U escapes migrate", () => {
  for (const args of [["-cservice_tier=priority"], ["-c", 'service_tier="\\U00000070riority"'], ["-c", 'service_tier="\\u0070riority"']]) {
    const w = resolveWorker("codex", { workers: { codex: { args } } });
    assert.equal(w.speed, "priority", JSON.stringify(args));
    assert.match(w.migration ?? "", /rex-pack config set codex\.speed priority && rex-pack config unset codex\.args/);
  }
  for (const bad of ['"\\UD800DC00"', '"\\U00110000"', '"\\U0000007"', '"\\x41"']) {
    assert.throws(() => resolveWorker("codex", { workers: { codex: { args: ["-c", `service_tier=${bad}`] } } }), /cannot read/, bad);
  }
});

test("a use variant never reads base settings it does not inherit", () => {
  const conflictingSpeed = { speed: "flex", args: ["-c", "service_tier=priority"] };
  const own = resolveWorker("v", { workers: { codex: conflictingSpeed, v: { use: "codex", speed: "fast" } } });
  assert.equal(own.speed, "fast");
  const flag = resolveWorker("v", { workers: { codex: conflictingSpeed, v: { use: "codex" } } }, undefined, undefined, undefined, "flex");
  assert.equal(flag.speed, "flex");
  const ownArgs = resolveWorker("v", { workers: { codex: conflictingSpeed, v: { use: "codex", args: ["-c", "service_tier=flex"] } } });
  assert.equal(ownArgs.speed, "flex");
  for (const base of [
    { effort: "high", args: ["-c", "model_reasoning_effort=low"] },
    { effort: "high", speed: "priority", args: ["-c", "model_reasoning_effort=low"] },
  ]) {
    const w = resolveWorker("v", { workers: { codex: base, v: { use: "codex" } } });
    assert.equal(w.effort, null);
    assert.equal(w.speed, base.speed ?? null);
  }
  // The base's own speed conflict still matters when the variant needs it.
  assert.throws(() => resolveWorker("v", { workers: { codex: conflictingSpeed, v: { use: "codex" } } }), /sets speed flex but its args set speed priority/);
});

test("speed args conflicts are refused", () => {
  assert.throws(() => resolveWorker("codex", { workers: { codex: { speed: "flex", args: ["-c", "service_tier=priority"] } } }),
    /sets speed flex but its args set speed priority/);
  assert.throws(() => resolveWorker("codex", { workers: { codex: { args: ["-c", "service_tier=a", "--config=service_tier=b"] } } }),
    /set speed a and b/);
});

test("effort and speed migrate together, per owner, without hiding either", () => {
  const both = resolveWorker("codex", { workers: { codex: {
    args: ["-c", "model_reasoning_effort=high", "--search", "-c", "service_tier=priority"],
  } } });
  assert.equal(both.effort, "high");
  assert.equal(both.speed, "priority");
  assert.equal(both.transport, "pane");
  assert.match(both.migration ?? "", /read as effort high and speed priority; run: rex-pack config set codex\.effort high && rex-pack config set codex\.speed priority && rex-pack config set codex\.args '\["--search"\]'/);
  const mixed = resolveWorker("mine", { workers: {
    codex: { args: ["-c", "service_tier=priority"] },
    mine: { use: "codex", args: ["-c", "model_reasoning_effort=low"] },
  } });
  assert.equal(mixed.speed, "priority");
  assert.equal(mixed.effort, "low");
  assert.match(mixed.migration ?? "", /mine: .*config set mine\.effort low .*; codex: .*config set codex\.speed priority && rex-pack config unset codex\.args/);
});

test("pane launch passes the requested speed to the Claude pane wrapper and records it as unconfirmed", async (t) => {
  const { ctx, rex, workdir } = setup(t, { workers: { claude: { transport: "pane" } } });
  const configHome = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(workdir, "claude-config");
  t.after(() => {
    if (configHome === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = configHome;
  });
  const fast = await launch(ctx, { worker: "claude", task: "x", workdir, effort: "high", speed: "fast" });
  assert.equal(fast.transport, "pane");
  const args = rex.opened[0]!.args;
  // wrapper argv: ... report, speed, command, ...claude args
  assert.equal(args[args.indexOf(join(workdir, "claude")) - 1], "fast", JSON.stringify(args));
  assert.deepEqual([fast.effort, fast.requested_speed, fast.speed, fast.speed_note], ["high", "fast", null, null]);
  const plain = await launch(ctx, { worker: "claude", task: "x", workdir });
  const plainArgs = rex.opened[1]!.args;
  assert.equal(plainArgs[plainArgs.indexOf(join(workdir, "claude")) - 1], "", JSON.stringify(plainArgs));
  assert.deepEqual([plain.effort, plain.requested_speed, plain.speed], [null, null, null]);
});

test("host specs take an optional speed, and old specs and event logs without speed still parse", () => {
  const base = {
    version: 1, jobId: "job", stateDir: "/state", hostDir: "/state/hosts/job", jobDir: "/state/jobs/job", workdir: "/work",
    provider: "codex", command: "/bin/worker", model: null, effort: null, trust: { folder: true, hooks: true, reason: "test" },
    configHome: "/config", configDirEnv: null, cliDecisions: false,
  };
  assert.equal("speed" in HostSpec.parse(base), false);
  assert.equal(HostSpec.parse({ ...base, speed: "priority" }).speed, "priority");
  assert.equal(HostSpec.safeParse({ ...base, speed: "" }).success, false);
  assert.equal(HostSpec.safeParse({ ...base, speed: null }).success, false);
  assert.equal(HostSpec.safeParse({ ...base, speed: undefined }).success, false);
  const at = "2026-01-01T00:00:00.000Z";
  const legacyReady = LogEvent.parse({ seq: 1, at, type: "session.ready", model: "m", account: null, effective: {} });
  assert.equal("speed" in legacyReady, false);
  const legacyEnded = LogEvent.parse({ seq: 2, at, type: "turn.ended", turn: 1, status: "completed", report: null });
  assert.equal("speed" in legacyEnded || "speed_note" in legacyEnded, false);
  const ended = LogEvent.parse({ seq: 3, at, type: "turn.ended", turn: 1, status: "completed", report: null, speed: null, speed_note: "x" });
  assert.deepEqual(ended.type === "turn.ended" && [ended.speed, ended.speed_note], [null, "x"]);
});

test("HostTransport.report adds Effort and Speed only from the pinned turn's evidence", (t) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-report-speed-")));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const transport = new HostTransport(new FakeRex(new FakeClock()), stateDir);
  const cases: { name: string; ready: object; ended: object; effort: string | null; expected: string }[] = [
    { name: "nothing extra is byte-identical", ready: {}, ended: {}, effort: null, expected: "Model: m\n\nbody" },
    { name: "ready speed alone is not turn evidence", ready: { speed: "fast" }, ended: {}, effort: null, expected: "Model: m\n\nbody" },
    { name: "effort only", ready: {}, ended: {}, effort: "high", expected: "Model: m\nEffort: high\n\nbody" },
    { name: "confirmed speed", ready: {}, ended: { speed: "fast" }, effort: "high", expected: "Model: m\nEffort: high\nSpeed: fast\n\nbody" },
    { name: "speed with note", ready: {}, ended: { speed: "fast", speed_note: "cooldown" }, effort: null,
      expected: "Model: m\nSpeed: fast (cooldown)\n\nbody" },
    { name: "null speed with note", ready: {}, ended: { speed: null, speed_note: "cooldown" }, effort: null,
      expected: "Model: m\nSpeed: unverified (cooldown)\n\nbody" },
    { name: "null speed alone says nothing", ready: {}, ended: { speed: null }, effort: null, expected: "Model: m\n\nbody" },
  ];
  for (const [index, c] of cases.entries()) {
    const id = `speed-${index}`;
    const hostDir = join(stateDir, "hosts", id);
    mkdirSync(join(hostDir, "turns", "1"), { recursive: true });
    const events = [
      { type: "session.ready", model: "m", account: null, effective: {}, ...c.ready },
      { type: "turn.ended", turn: 1, status: "completed", report: null, ...c.ended },
    ];
    writeFileSync(join(hostDir, "events.jsonl"), events
      .map((event, i) => JSON.stringify(LogEvent.parse({ seq: i + 1, at: "2026-01-01T00:00:00.000Z", ...event })) + "\n").join(""));
    writeFileSync(join(hostDir, "turns", "1", "result.md"), "body");
    assert.equal(transport.report({ id, turn: 1, effort: c.effort } as Job), c.expected, c.name);
  }
});

test("a legacy job row without effort or speed reports exactly as before", (t) => {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-report-legacy-")));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const transport = new HostTransport(new FakeRex(new FakeClock()), stateDir);
  const hostDir = join(stateDir, "hosts", "old");
  mkdirSync(join(hostDir, "turns", "1"), { recursive: true });
  writeFileSync(join(hostDir, "events.jsonl"), [
    { seq: 1, at: "2026-01-01T00:00:00.000Z", type: "session.ready", model: "m", account: null, effective: {} },
    { seq: 2, at: "2026-01-01T00:00:01.000Z", type: "turn.ended", turn: 1, status: "completed", report: null },
  ].map((event) => JSON.stringify(event) + "\n").join(""));
  writeFileSync(join(hostDir, "turns", "1", "result.md"), "body");
  assert.equal(transport.report({ id: "old", turn: 1 } as Job), "Model: m\n\nbody");
});
