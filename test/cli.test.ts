import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { main } from "../src/cli.ts";
import type { Config } from "../src/config.ts";
import { randomUUID } from "node:crypto";
import { HostTransport } from "../src/transports/host.ts";
import { providers } from "../src/providers/index.ts";
import { hostDirectory, socketFor, stopRecordPath, turnInputPath, writeStopIntent } from "../src/host/hoststate.ts";
import { readEvents } from "../src/host/eventlog.ts";
import { HostSpec, LogEvent } from "../src/host/protocol.ts";
import { briefPath, resultPath, transportFor, type Ctx, type ObservedJob } from "../src/jobs.ts";
import type { OpenPane } from "../src/rex.ts";
import { Job, Store } from "../src/store.ts";
import { UsageSelectionError } from "../src/usage/accounts.ts";
import { UsageReportSchema, type UsageReport } from "../src/usage/types.ts";
import { FakeClock, FakeRex } from "./fake-rex.ts";

const command = {
  nativeId: "command", method: "item/commandExecution/requestApproval", kind: "command",
  blocking: true, title: "Run command", command: "pwd",
};
const question = {
  nativeId: "question", method: "item/tool/requestUserInput", kind: "question",
  blocking: false, title: "Ask questions", questions: [{ id: "q1", text: "Which option?", secret: true }],
};
const failure = { class: "usage_limit", code: "fixture-limit", message: "out of turns", retryable: true };

function fixture(t: TestContext, script?: unknown, cliDecisions?: boolean, options: {
  // Track each pane on its own: a closed pane is gone while a newer one stays open, and closing a
  // pane stops only that pane's host. Resume tests need this; the default keeps one shared flag.
  perBlock?: boolean;
} = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-cli-")));
  const stateDir = join(root, "state");
  const workdir = join(root, "work");
  mkdirSync(join(stateDir, "jobs"), { recursive: true });
  mkdirSync(workdir);
  const clock = new FakeClock();
  const rex = new FakeRex(clock);
  const ctx: Ctx = {
    rex, clock, stateDir, parentBlock: "parent", store: new Store(join(stateDir, "jobs.sqlite")),
    config: { workers: { codex: script ? { transport: "structured", command: process.execPath } : { transport: "pane" } } },
    skipInstallCheck: true,
    ...(cliDecisions === undefined ? {} : { hostOptions: { cliDecisions: () => cliDecisions } }),
  };

  let host: ChildProcessWithoutNullStreams | undefined;
  // Every host this fixture started, by pane, so tests can run more than one job.
  const hosts = new Map<string, ChildProcessWithoutNullStreams>();
  const running = (child: ChildProcessWithoutNullStreams | undefined) => !!child && child.exitCode === null && child.signalCode === null;
  const alive = () => running(host);
  const scriptPath = join(root, "fake.json");
  const openBlocks = new Set<string>();
  if (script) {
    writeFileSync(scriptPath, JSON.stringify(script));
    const open = rex.open.bind(rex);
    const close = rex.close.bind(rex);
    rex.open = async (opts: OpenPane) => {
      const block = await open(opts);
      rex.screenText = "";
      host = spawn(opts.command, [...opts.args, "--fake", scriptPath], { cwd: opts.dir, env: { PATH: process.env.PATH ?? "" } });
      hosts.set(block, host);
      host.stdout.on("data", (data: Buffer) => { rex.screenText += data.toString(); });
      host.stderr.on("data", (data: Buffer) => { rex.screenText += data.toString(); });
      return block;
    };
    rex.alive = async (block?: string) => running(block === undefined ? host : hosts.get(block) ?? host);
    rex.close = async (block) => {
      await close(block);
      if (!rex.present) host?.kill("SIGHUP");
    };
    if (options.perBlock) {
      const open = rex.open.bind(rex);
      rex.open = async (opts: OpenPane) => {
        const block = await open(opts);
        openBlocks.add(block);
        return block;
      };
      rex.close = async (block) => {
        rex.calls.push(["close", block]);
        if (rex.unreachable) throw new Error("rex block close failed: no server");
        if (!rex.closeWorks) return;
        openBlocks.delete(block);
        hosts.get(block)?.kill("SIGHUP");
      };
      rex.exists = async (block?: string) => !rex.unreachable && block !== undefined && openBlocks.has(block);
      rex.alive = async (block?: string) => {
        if (rex.unreachable || rex.queriesFail) return null;
        return running(block === undefined ? host : hosts.get(block));
      };
    }
  }
  t.after(async () => {
    for (const job of ctx.store.list()) {
      if (script && running(job.block_id ? hosts.get(job.block_id) : host)) await transportFor(job, ctx).stop(job);
      rmSync(socketFor(hostDirectory(stateDir, job.id), job.id), { force: true });
    }
    for (const child of new Set([...hosts.values(), ...(host ? [host] : [])])) {
      if (!running(child)) continue;
      child.kill("SIGKILL");
      await once(child, "exit");
    }
    ctx.store.close();
    rmSync(root, { recursive: true, force: true });
  });

  async function run(argv: string[], config?: Config) {
    let out = "";
    let err = "";
    const code = await main(argv, {
      ctx: () => ctx,
      loadConfig: () => config ?? ctx.config,
      stdout: { write: (chunk) => { out += String(chunk); return true; } },
      stderr: { write: (chunk) => { err += String(chunk); return true; } },
    });
    return { code, out, err };
  }
  const start = (action: "launch" | "run", timeout = "5s", ...flags: string[]) =>
    run([action, "-w", "codex", "-d", workdir, "-t", "test task", "--trust", "--timeout", timeout, ...flags]);
  return {
    root, ctx, rex, run, start,
    // The next launch's host reads this script instead. A running host keeps the one it read.
    setScript: (next: unknown) => writeFileSync(scriptPath, JSON.stringify(next)),
    typeInHost: (text: string) => host?.stdin.write(text), endInput: () => host?.stdin.end(),
    killHost: async () => {
      assert(host && alive());
      const exited = once(host, "exit");
      host.kill("SIGKILL");
      await exited;
    },
    /** The host process currently running a pane, if any. */
    hostOf: (block: string) => hosts.get(block),
    openBlocks,
  };
}

test("decisions require JOB and REQ; pane jobs direct the user to the pane", async (t) => {
  const f = fixture(t);
  for (const cmd of ["approve", "deny", "answer"]) {
    const reply = await f.run([cmd, "anything"]);
    assert.equal(reply.code, 2);
    assert.match(reply.err, /needs JOB and REQ/);
  }
  const launched = await f.start("launch");
  assert.equal(launched.code, 0, launched.err);
  const { id } = JSON.parse(launched.out);
  for (const args of [["approve"], ["deny"], ["answer"]]) {
    const reply = await f.run([...args, id, "r1"]);
    assert.equal(reply.code, 2);
    assert.match(reply.err, /answer it in the worker pane/);
  }
  for (const args of [["launch", "-e", "high"], ["run", "--effort", "high"]]) {
    const reply = await f.run([args[0]!, "-w", "agy", "-t", "x", ...args.slice(1), "--trust-hooks"]);
    assert.equal(reply.code, 2);
    assert.match(reply.err, /doesn't know how .* selects effort/);
  }
  assert.equal((await f.run(["result", id])).code, 1);
  assert.equal((await f.run(["wait", id, "--timeout", "0ms"])).code, 124);
  assert.equal((await f.run(["cancel", id])).code, 0);
  assert.equal((await f.run(["wait", id])).code, 11);
});

test("blocked run and wait expose the same request as status; the host owns the decision gate", async (t) => {
  const f = fixture(t, { turns: [{ requests: [command], report: "approved report" }] });
  const run = await f.start("run", "5s", "--approvals", "ask");
  assert.equal(run.code, 10, `${run.out}\n${run.err}\n${f.rex.screenText}`);
  const job: ObservedJob = JSON.parse(run.out);
  const spec = join(hostDirectory(f.ctx.stateDir, job.id), "spec.json");
  assert.equal(JSON.parse(readFileSync(spec, "utf8")).approvals, "ask");
  const request = job.requests?.[0]!;
  assert.equal(request.id, "r1");
  assert.equal(request.command, "pwd");
  assert.equal(job.turn, 1);
  const wait = await f.run(["wait", job.id, "--close"]);
  const status = await f.run(["status", job.id]);
  assert.equal(wait.code, 10);
  assert(f.rex.present);
  assert.equal(JSON.parse(wait.out)[0].block_id, job.block_id);
  assert.equal(status.code, 0);
  assert.deepEqual(JSON.parse(wait.out)[0].requests, job.requests);
  assert.deepEqual(JSON.parse(status.out).requests, job.requests);
  assert.equal(JSON.parse(status.out).failure, null);
  const events = await f.run(["status", "--events", job.id]);
  assert.match(events.out, /Turn 1 accepted \(cli\)/);
  assert.match(events.out, /r1 Run command/);
  const approval = await f.run(["approve", job.id, request.id, "--seq", String(request.seq)]);
  assert.equal(approval.code, 2);
  assert.match(approval.err, /answer it in the worker pane/);
  assert.equal((await f.run(["wait", job.id])).code, 10);
});

test("decisions use the displayed sequence and explain modern Codex denial text", async (t) => {
  const f = fixture(t, { turns: [{ requests: [command], report: "{decisions}" }] }, true);
  const started = await f.start("run");
  assert.equal(started.code, 10, started.out);
  const job: ObservedJob = JSON.parse(started.out);
  const request = job.requests?.[0]!;
  const wrong = await f.run(["approve", job.id, request.id, "--seq", String(request.seq + 1)]);
  assert.equal(wrong.code, 2);
  assert.match(wrong.err, /sequence mismatch/);
  const denied = await f.run(["deny", job.id, request.id, "--seq", String(request.seq), "--message", "test denial"]);
  assert.equal(denied.code, 0, denied.err);
  assert.match(JSON.parse(denied.out).note, /does not carry denial text/);
  assert.doesNotMatch(denied.out, /test denial/);
  assert.equal((await f.run(["wait", job.id])).code, 0);
  assert.equal((await f.run(["result", job.id, "--keep"])).out, "Model: fake-model\n\ndeny");
  const duplicate = await f.run(["approve", job.id, request.id]);
  assert.equal(duplicate.code, 2);
  assert.match(duplicate.err, /already resolved by cli/);
});

test("nonblocking questions are visible, and text and JSON answers stay out of CLI output and events", async (t) => {
  const multi = { ...question, nativeId: "multi", blocking: true, questions: [...question.questions, { id: "q2", text: "Which size?", secret: false }] };
  const f = fixture(t, { turns: [{ requests: [question], report: "{decisions}" }, { requests: [multi], report: "{decisions}" }] }, true);
  const first = await f.start("run", "100ms");
  assert.equal(first.code, 124, first.out);
  const job: ObservedJob = JSON.parse(first.out);
  const { id, seq } = job.requests?.[0]!;
  const answer = await f.run(["answer", job.id, id, "--seq", String(seq), "private answer"]);
  assert.equal(answer.code, 0, answer.err);
  assert.doesNotMatch(answer.out, /private answer/);
  assert.equal((await f.run(["wait", job.id])).code, 0);
  assert.equal((await f.run(["send", job.id, "next"])).code, 0);
  const next = await f.run(["wait", job.id]);
  assert.equal(next.code, 10, next.out);
  const request = JSON.parse(next.out)[0].requests[0];
  const invalid = await f.run(["answer", job.id, request.id, "--json", "private answer"]);
  assert.equal(invalid.code, 2);
  assert.doesNotMatch(invalid.err, /private answer/);
  const many = await f.run(["answer", job.id, request.id, "--json", '{"q1":"private answer","q2":"large"}']);
  assert.equal(many.code, 0, many.err);
  assert.equal((await f.run(["wait", job.id])).code, 0);
  assert.equal((await f.run(["result", job.id])).out, "Model: fake-model\n\nanswer");
  assert.doesNotMatch((await f.run(["status", job.id, "--events"])).out, /private answer|large/);
});

test("run returns typed failures and preserves their exit code before and after wait", async (t) => {
  const f = fixture(t, { turns: [{ startFailure: failure }, {}] });
  const started = await f.start("launch");
  assert.equal(started.code, 0, started.out);
  const job: ObservedJob = JSON.parse(started.out);
  let status;
  const deadline = Date.now() + 2000;
  do {
    status = JSON.parse((await f.run(["status", job.id])).out);
    if (!status.failure) await sleep(10);
  } while (!status.failure && Date.now() < deadline);
  assert.deepEqual(status.failure, failure);
  const waited = await f.run(["wait", job.id]);
  assert.equal(waited.code, 11);
  assert.deepEqual(JSON.parse(waited.out)[0].failure, failure);
  assert.deepEqual(JSON.parse((await f.run(["status", job.id])).out).failure, failure);
  assert.equal((await f.run(["send", job.id, "next"])).code, 0);
  assert.equal(JSON.parse((await f.run(["wait", job.id])).out)[0].status, "no_result");

  const failed = fixture(t, { openFailure: failure });
  const run = await failed.start("run");
  assert.equal(run.code, 11, run.out);
  assert.deepEqual(JSON.parse(run.out).failure, failure);
  assert.equal(JSON.parse(run.out).block_id, null);
});

/** `run` prints the job JSON, a blank line, then the report. */
function splitRun(out: string): { job: { id: string; turn: number | null }; text: string } {
  const end = out.indexOf("\n}\n");
  return { job: JSON.parse(out.slice(0, end + 2)), text: out.slice(end + 4).replace(/^\n/, "") };
}

test("run captures the report and closes by default, with --keep available for follow-up", async (t) => {
  const report = "Model: worker-guess\r\n\r\nSaved report 📝\r\n";
  const closed = fixture(t, { model: "session-model", turns: [{ model: "served-model", report }] });
  const run = await closed.start("run");
  assert.equal(run.code, 0, run.err);
  const displayed = "Model: served-model\n\nSaved report 📝\r\n";
  assert.equal(splitRun(run.out).text, displayed);
  const [job] = closed.ctx.store.list();
  assert(job);
  assert.equal(job.block_id, null);
  assert.equal(closed.rex.present, false);
  assert.equal((await closed.run(["result", job.id])).out, displayed);
  assert.doesNotMatch(readFileSync(briefPath(job), "utf8"), /Model:/);
  assert.deepEqual(readFileSync(resultPath(job)), Buffer.from(report));
  const transport = transportFor(job, closed.ctx);
  assert.equal(transport.name, "host");
  assert.deepEqual(readFileSync(transport.reportPath(job, 1)), Buffer.from(report));
  const rejected = await closed.run(["send", job.id, "next"]);
  assert.equal(rejected.code, 2);
  assert.match(rejected.err, /cannot resume because its worker pane is closed/);

  const kept = fixture(t, { turns: [{ report: "first" }, { report: "next" }] });
  assert.equal((await kept.start("run", "5s", "--keep")).code, 0);
  const [open] = kept.ctx.store.list();
  assert(open?.block_id);
  assert.equal(kept.rex.present, true);
  assert.equal((await kept.run(["send", open.id, "next"])).code, 0);
  assert.equal((await kept.run(["wait", open.id, "--close"])).code, 0);
  assert.equal(kept.rex.present, false);
  assert.equal((await kept.run(["result", open.id])).out, "Model: fake-model\n\nnext");
});

test("a structured worker receives the brief text as its first turn", async (t) => {
  const f = fixture(t, { turns: [{ report: "{text}" }] });
  const run = await f.start("run");
  assert.equal(run.code, 0, run.err);
  const [job] = f.ctx.store.list();
  assert(job);
  assert.equal(splitRun(run.out).text, "Model: fake-model\n\n" + readFileSync(briefPath(job), "utf8"));
});

test("OpenCode refuses ask before opening a pane", async (t) => {
  const f = fixture(t);
  const workdir = join(f.root, "work");
  f.ctx.config = { workers: { opencode: { transport: "structured", command: process.execPath } } };
  const ask = await f.run(["run", "-w", "opencode", "-d", workdir, "-t", "task", "--approvals", "ask"]);
  assert.equal(ask.code, 2);
  assert.match(ask.err, /approvals ask|ask-first/i);
  assert.equal(f.rex.opened.length, 0);
});

test("structured OpenCode needs no folder trust and gates project plugins", async (t) => {
  const f = fixture(t, { turns: [{ model: "opencode-served", report: "opencode report" }] });
  const workdir = join(f.root, "work");
  f.ctx.config = { workers: { opencode: { transport: "structured", command: process.execPath } } };

  // OpenCode has no folder-trust prompt, so a clean folder launches without --trust.
  const run = await f.run(["run", "-w", "opencode", "-d", workdir, "-t", "task", "-m", "opencode/big-pickle", "-e", "high", "--timeout", "5s"]);
  assert.equal(run.code, 0, `${run.out}\n${run.err}`);
  const { job, text } = splitRun(run.out) as { job: { id: string; provider: string; effort: string; transport: string }; text: string };
  assert.equal(job.provider, "opencode");
  assert.equal(job.effort, "high");
  assert.equal(job.transport, "host");
  assert.match(text, /Model: opencode-served/);
  const spec = JSON.parse(readFileSync(join(hostDirectory(f.ctx.stateDir, job.id), "spec.json"), "utf8"));
  assert.equal(spec.provider, "opencode");
  assert.equal(spec.model, "opencode/big-pickle");
  assert.equal(spec.effort, "high");

  // Project plugins run code, so they keep the hook gate.
  writeFileSync(join(workdir, "opencode.json"), JSON.stringify({ plugin: ["./plugin.ts"] }));
  const blocked = await f.run(["run", "-w", "opencode", "-d", workdir, "-t", "task", "--timeout", "5s"]);
  assert.equal(blocked.code, 10, `${blocked.out}\n${blocked.err}`);
  const blockedJob = JSON.parse(blocked.out.slice(0, blocked.out.indexOf("\n}\n") + 2));
  assert.equal(blockedJob.status, "blocked");
  assert.match(blockedJob.detail, /trust-hooks/);
  assert.equal((await f.run(["run", "-w", "opencode", "-d", workdir, "-t", "task", "--trust-hooks", "--timeout", "5s"])).code, 0);
});

test("result closes a settled host pane unless --keep, and leaves a blocked job's pane alone", async (t) => {
  const f = fixture(t, { turns: [{ report: "first" }, { report: "next" }] });
  const { id } = JSON.parse((await f.start("launch")).out);
  assert.equal((await f.run(["wait", id])).code, 0);
  const kept = await f.run(["result", id, "--keep"]);
  assert.equal(kept.out, "Model: fake-model\n\nfirst");
  assert(f.ctx.store.get(id).block_id);
  assert.equal(f.rex.present, true);
  assert.equal((await f.run(["send", id, "next"])).code, 0);
  assert.equal((await f.run(["wait", id])).code, 0);
  const closed = await f.run(["result", id]);
  assert.equal(closed.code, 0, closed.err);
  assert.equal(closed.out, "Model: fake-model\n\nnext");
  assert.equal(f.ctx.store.get(id).block_id, null);
  assert.equal(f.rex.present, false);
  assert.equal((await f.run(["result", id])).out, closed.out);

  const blocked = fixture(t, { turns: [{ requests: [command], report: "later" }] });
  const run = await blocked.start("run");
  assert.equal(run.code, 10, run.out);
  const job: ObservedJob = JSON.parse(run.out);
  const none = await blocked.run(["result", job.id]);
  assert.equal(none.code, 1);
  assert.equal(none.out, "");
  assert.match(none.err, /no result yet .* \(status blocked\)/);
  assert.equal(blocked.ctx.store.get(job.id).block_id, job.block_id);
  assert.equal(blocked.rex.present, true);
});

test("run reads its exact report even when a CLI follow-up advances the row before wait returns", async (t) => {
  const f = fixture(t, { turns: [
    { model: "first-model", report: "first snapshot" }, { model: "second-model", report: "second snapshot" },
  ] });
  const screen = f.rex.screen.bind(f.rex);
  f.rex.screen = async () => {
    f.rex.screen = screen;
    const [first] = f.ctx.store.list();
    assert.equal(first?.turn, 1);
    assert.equal((await f.run(["send", first.id, "next"])).code, 0);
    assert.equal((await f.run(["wait", first.id])).code, 0);
    return screen();
  };
  const run = await f.start("run");
  assert.equal(run.code, 0, run.out);
  assert.equal(splitRun(run.out).job.turn, 1);
  assert.equal(splitRun(run.out).text, "Model: first-model\n\nfirst snapshot");
  const [current] = f.ctx.store.list();
  assert.equal(current?.turn, 2);
  assert(current.block_id);
  assert.equal(f.rex.present, true);
  assert.equal((await f.run(["result", current.id])).out, "Model: second-model\n\nsecond snapshot");
  const transport = transportFor(current, f.ctx);
  assert.equal(transport.name, "host");
  const end = transport.events(current).find((event) => event.type === "turn.ended" && event.turn === 2);
  assert.equal(current.event_seq, end?.seq);
});

test("a shutdown interruption settles the turn even if Rex cannot close its pane", async (t) => {
  const f = fixture(t, { turns: [{ requests: [command], ending: "hold" }] });
  const run = await f.start("run");
  assert.equal(run.code, 10, run.out);
  const { id, block_id } = JSON.parse(run.out);
  f.rex.closeWorks = false;
  const unconfirmed = JSON.parse((await f.run(["cancel", id])).out);
  assert.equal(unconfirmed.status, "blocked");
  assert.equal(unconfirmed.block_id, block_id);
  assert.match(unconfirmed.detail, /unconfirmed/);
  const waited = JSON.parse((await f.run(["wait", id])).out)[0];
  assert.equal(waited.status, "cancelled");
  assert.equal(waited.block_id, block_id);
  assert.match(waited.detail, /interrupted by CLI shutdown/);
  assert.deepEqual(waited.requests, []);
  assert(waited.event_seq > unconfirmed.event_seq);
  f.rex.closeWorks = true;
  const cancelled = JSON.parse((await f.run(["cancel", id])).out);
  assert.equal(cancelled.status, "cancelled");
  assert.equal((await f.run(["wait", id])).code, 11);
});

test("workers --check calls passive commands and suppresses account output", async (t) => {
  const f = fixture(t);
  const previous = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  t.after(() => {
    if (previous !== undefined) process.env.CLAUDE_CONFIG_DIR = previous;
  });
  const codex = join(f.root, "codex");
  const claude = join(f.root, "claude");
  const muse = join(f.root, "muse");
  const opencode = join(f.root, "opencode");
  const missingOpencode = join(f.root, "missing-opencode");
  writeFileSync(codex, '#!/bin/sh\n[ "$*" = "login status" ] || exit 2\necho "person@example.test" >&2\n', { mode: 0o700 });
  writeFileSync(claude, '#!/bin/sh\n[ "$*" = "auth status --json" ] || exit 2\n' +
    '[ -z "${CLAUDE_CONFIG_DIR+x}" ] || exit 3\n' +
    `echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"pro","email":"person@example.test"}'\n`, { mode: 0o700 });
  writeFileSync(muse, '#!/bin/sh\n[ "$*" = "usage" ] || exit 2\necho "Window: 1% used"\n', { mode: 0o700 });
  // Empty saved connections are inconclusive: ACP authenticate and a credential list do not prove
  // that a provider will accept a turn, so OpenCode must not report signed_in.
  writeFileSync(opencode, '#!/bin/sh\necho "[]"\n', { mode: 0o700 });
  const config = { workers: {
    codex: { command: codex }, claude: { command: claude }, muse: { command: muse },
    opencode: { command: opencode }, "opencode-missing": { use: "opencode", command: missingOpencode },
  } };
  const listed = await f.run(["workers"], config);
  assert.equal(listed.code, 0);
  assert.equal(JSON.parse(listed.out).some((worker: { check?: object }) => "check" in worker), false);
  const checked = await f.run(["workers", "--check"], config);
  assert.equal(checked.code, 0, checked.err);
  assert.doesNotMatch(checked.out + checked.err, /person@example/);
  assert.doesNotMatch(checked.out + checked.err, /Window: 1% used/);
  const workers = JSON.parse(checked.out);
  for (const name of ["claude", "codex", "muse"]) {
    assert.equal(workers.find((worker: { name: string }) => worker.name === name).check.status, "signed_in");
  }
  assert.equal(workers.find((worker: { name: string }) => worker.name === "opencode").check.status, "unverified");
  assert.equal(workers.find((worker: { name: string }) => worker.name === "opencode-missing").check.status, "not_installed");
});

test("wait and status settle a dead host after pane closure or an abandoned CLI shutdown", async (t) => {
  for (const origin of ["pane", "eof", "cli"] as const) {
    const f = fixture(t, { turns: [{ requests: [command], ending: "hold" }] });
    const job: ObservedJob = JSON.parse((await f.start("run")).out);
    assert.equal(job.status, "blocked");
    if (origin === "pane") await f.rex.close(job.block_id!);
    else if (origin === "eof") f.endInput();
    else {
      const abandoned = t.mock.method(f.rex, "close", async () => { throw new Error("cancelling CLI lost Rex connection"); });
      assert.equal((await transportFor(job, f.ctx).stop(job)), "unconfirmed");
      abandoned.mock.restore();
      assert(await f.rex.exists(job.block_id!));
    }
    const deadline = Date.now() + 5000;
    while (await f.rex.alive(job.block_id!)) {
      assert(Date.now() < deadline, "host should exit");
      await sleep(10);
    }
    const expected = origin === "cli" ? "cancelled" : "exited";
    assert.equal(JSON.parse((await f.run(["status", job.id])).out).job.status, expected);
    assert.equal(JSON.parse((await f.run(["wait", job.id])).out)[0].status, expected);
    assert.equal(f.ctx.store.get(job.id).status, expected);
    if (origin === "cli") assert.equal(f.ctx.store.get(job.id).block_id, job.block_id);
  }
});

for (const diedDuringSend of [true, false]) {
  test(`an unaccepted first prompt settles when the host dies ${diedDuringSend ? "during launch" : "after launch returns"}`, async (t) => {
    const f = fixture(t, { turns: [{}] });
    const original = HostTransport.prototype.send;
    const send = t.mock.method(HostTransport.prototype, "send", async function (this: HostTransport, job, text, id) {
      assert.equal(f.ctx.store.get(job.id).pending_command_id, id);
      if (!diedDuringSend) throw new Error("send connection failed");
      await f.killHost();
      return original.call(this, job, text, id);
    });
    const launch = await f.start("launch");
    send.mock.restore();
    const { id, status } = JSON.parse(launch.out);
    assert.equal(status, diedDuringSend ? "exited" : "launching");
    if (!diedDuringSend) {
      const live = JSON.parse((await f.run(["wait", id])).out)[0];
      assert.equal(live.status, "launching");
      assert(live.pending_command_id);
      await f.killHost();
    }
    for (const action of ["wait", "status", "wait"]) {
      const output = JSON.parse((await f.run([action, id])).out);
      const job = action === "status" ? output.job : output[0];
      assert.equal(job.status, "exited");
      assert.equal(job.turn, null);
      assert.equal(job.pending_command_id, null);
      assert.match(job.detail, /host exited before accepting/);
    }
    assert.equal(f.ctx.store.get(id).status, "exited");
  });
}

test("a structured prompt is durable before send and wait recovers a turn accepted before the CLI exited", async (t) => {
  const f = fixture(t, { turns: [{ report: "first" }, { report: "second" }] });
  const original = HostTransport.prototype.send;
  const send = t.mock.method(HostTransport.prototype, "send", async function (this: HostTransport, job, text, id) {
    assert.equal(f.ctx.store.get(job.id).pending_command_id, id);
    return original.call(this, job, text, id);
  });
  const launch = await f.start("launch");
  send.mock.restore();
  const first: ObservedJob = JSON.parse(launch.out);
  assert.equal(first.status, "running", first.detail ?? "");
  assert.equal(JSON.parse((await f.run(["wait", first.id])).out)[0].status, "done");
  const id = randomUUID();
  const finished = f.ctx.store.update(first.id, { pending_command_id: id });
  const transport = transportFor(finished, f.ctx);
  const turn = await transport.send(finished, "orphaned CLI turn", id);
  assert.equal((await transport.wait({ ...finished, turn: turn.turn, status: "running" }, { timeoutMs: 5000 })).status, "done");
  assert.equal((await f.run(["result", first.id])).out, "Model: fake-model\n\nsecond");
  const recovered: ObservedJob = JSON.parse((await f.run(["wait", first.id])).out)[0];
  assert.equal(recovered.turn, 2);
  assert.equal(recovered.status, "done");
  assert.equal(recovered.command_id, id);
  assert.equal(recovered.pending_command_id, null);
});

test("bulk cleanup reconciles the latest completed structured pane turn", async (t) => {
  const f = fixture(t, { turns: [{ report: "first" }, { report: "second" }] });
  const row: ObservedJob = JSON.parse((await f.start("launch")).out);
  const transport = transportFor(row, f.ctx);
  assert.equal(transport.name, "host");
  assert.equal((await transport.wait(row, { timeoutMs: 5000 })).status, "done");
  f.typeInHost("second turn\n");
  const deadline = Date.now() + 5000;
  while (!transport.events(row).some((event) => event.type === "turn.ended" && event.turn === 2)) {
    assert(Date.now() < deadline, "pane turn should finish");
    await sleep(10);
  }
  assert.equal(f.ctx.store.get(row.id).status, "running");
  const cleaned = await f.run(["cleanup", "--done"]);
  assert.equal(JSON.parse(cleaned.out)[0].pane, "closed");
  const saved = f.ctx.store.get(row.id);
  assert.equal(saved.status, "done");
  assert.equal(saved.turn, 2);
  assert.equal((await f.run(["result", row.id])).out, "Model: fake-model\n\nsecond");
});

test("the CLI launch spec uses the provider registry decision gate by default", async (t) => {
  const f = fixture(t, {});
  assert.equal(providers.codex.cliDecisions, false);
  assert.equal(providers.claude.cliDecisions, false);
  const restore = Object.getOwnPropertyDescriptor(providers.codex, "cliDecisions")!;
  Object.defineProperty(providers.codex, "cliDecisions", { ...restore, value: true });
  try {
    f.ctx.config = { workers: { codex: { ...f.ctx.config.workers?.codex, approvals: "ask" } } };
    const row: ObservedJob = JSON.parse((await f.start("launch", "5s", "--approvals", "auto")).out);
    const path = join(hostDirectory(f.ctx.stateDir, row.id), "spec.json");
    const spec = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(spec.cliDecisions, true);
    assert.equal(spec.approvals, "auto");
  } finally {
    Object.defineProperty(providers.codex, "cliDecisions", restore);
  }
});

test("status --events transcript is identical before and after tool enrichment for command, Claude tool, and approval", async (t) => {
  const baselineTools = [
    { id: "cmd-1", status: "started", title: "npm test -- --token PRIVATE_MARKER" },
    { id: "cmd-1", status: "completed", title: "npm test -- --token PRIVATE_MARKER" },
    { id: "cl-1", status: "started", title: "Edit" },
    { id: "cl-1", status: "completed", title: "Edit" },
  ];
  const enrichedTools = [
    {
      id: "cmd-1", status: "started", title: "npm test -- --token PRIVATE_MARKER",
      kind: "test", summary: "npm test", progress: { current: 1, total: 2, label: "testing" },
    },
    {
      id: "cmd-1", status: "completed", title: "npm test -- --token PRIVATE_MARKER",
      kind: "test", summary: "npm test", exitCode: 1, durationMs: 1200,
      tests: { passed: 3, failed: 1, total: 4 },
    },
    {
      id: "cl-1", status: "started", title: "Edit",
      kind: "edit", summary: "src/host/render.ts", paths: ["src/host/render.ts"],
    },
    {
      id: "cl-1", status: "completed", title: "Edit",
      kind: "edit", summary: "src/host/render.ts", paths: ["src/host/render.ts"],
      lines: { added: 12, removed: 3 }, durationMs: 400,
    },
  ];

  async function runScenario(tools: object[]) {
    const f = fixture(t, { turns: [{ tools, requests: [command], report: "{decisions}" }] }, true);
    const started = await f.start("run", "5s", "--keep");
    assert.equal(started.code, 10, `${started.out}\n${started.err}`);
    const job: ObservedJob = JSON.parse(started.out);
    const req = job.requests?.[0]!;
    assert(req);
    assert.equal((await f.run(["approve", job.id, req.id, "--seq", String(req.seq)])).code, 0);
    assert.equal((await f.run(["wait", job.id])).code, 0);
    const events = await f.run(["status", "--events", job.id]);
    assert.equal(events.code, 0, events.err);
    const rawLog = readFileSync(join(hostDirectory(f.ctx.stateDir, job.id), "events.jsonl"), "utf8");
    return { transcript: events.out, rawLog };
  }

  const normalize = (transcript: string) =>
    transcript
      .replace(/^(\d+) \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /gm, "$1 <TS> ")
      .replace(/\(pid \d+\)/g, "(pid <PID>)");

  const baseline = await runScenario(baselineTools);
  const enriched = await runScenario(enrichedTools);

  assert.equal(normalize(enriched.transcript), normalize(baseline.transcript));
  assert(enriched.transcript.includes("[started] npm test -- --token PRIVATE_MARKER"), enriched.transcript);
  assert(enriched.transcript.includes("[completed] npm test -- --token PRIVATE_MARKER"), enriched.transcript);
  assert(enriched.transcript.includes("[started] Edit"), enriched.transcript);
  assert(enriched.transcript.includes("[completed] Edit"), enriched.transcript);
  assert(enriched.transcript.includes("┌ r1 Run command"), enriched.transcript);
  assert(enriched.transcript.includes("r1 approve (cli)"), enriched.transcript);
  assert(enriched.rawLog.includes('"kind":"test"'), enriched.rawLog);
  assert(enriched.rawLog.includes('"lines":{"added":12,"removed":3}'), enriched.rawLog);
  assert(enriched.rawLog.includes('"tests":{"passed":3,"failed":1,"total":4}'), enriched.rawLog);
});

test("--speed is a long flag only, is refused for workers without it, and migration advice reaches stderr on launch and run", async (t) => {
  const f = fixture(t);
  const refused = await f.run(["launch", "-w", "agy", "-t", "x", "--speed", "fast", "--trust-hooks"]);
  assert.equal(refused.code, 2);
  assert.match(refused.err, /doesn't know how .* selects speed/);
  const empty = await f.run(["launch", "-w", "codex", "-t", "x", "--speed", ""]);
  assert.match(empty.err, /speed must not be empty/);
  const claude = await f.run(["launch", "-w", "claude", "-t", "x", "--speed", "priority"]);
  assert.match(claude.err, /Claude speed must be fast/);
  const config: Config = { workers: { codex: { transport: "pane", args: ["-c", "service_tier=priority"] } } };
  f.ctx.config = config;
  for (const action of ["launch", "run"] as const) {
    const reply = await f.start(action, "0ms");
    const notes = reply.err.split("\n").filter((line) => line.includes("were read as speed priority"));
    assert.equal(notes.length, 1, `${action}: ${reply.err}`);
    assert.match(notes[0]!, /rex-pack config set codex\.speed priority && rex-pack config unset codex\.args/);
  }
  assert.match((await f.run(["help"])).out, /--speed SPEED/);
});

test("fake host round trip: speed is requested, confirmed per turn, cleared on follow-up, and reported", async (t) => {
  const f = fixture(t, {
    readySpeed: "priority",
    turns: [
      { report: "first", speed: "priority", speedNote: "cooldown mid-turn" },
      { delayMs: 400, report: "second", speed: "priority" },
      { report: "third", speed: null },
    ],
  });
  const run = await f.start("launch", "5s", "--speed", "priority");
  assert.equal(run.code, 0, run.err);
  const [launched] = f.ctx.store.list();
  assert(launched);
  assert.deepEqual([launched.requested_speed, launched.speed, launched.speed_note, launched.effort], ["priority", null, null, null]);
  const spec = HostSpec.parse(JSON.parse(readFileSync(join(hostDirectory(f.ctx.stateDir, launched.id), "spec.json"), "utf8")));
  assert.equal(spec.speed, "priority");
  const ready = readEvents(hostDirectory(f.ctx.stateDir, launched.id)).find((event) => event.type === "session.ready");
  assert.equal(ready?.type === "session.ready" && ready.speed, "priority");

  assert.equal((await f.run(["wait", launched.id])).code, 0);
  let job = f.ctx.store.get(launched.id);
  assert.deepEqual([job.requested_speed, job.speed, job.speed_note], ["priority", "priority", "cooldown mid-turn"]);
  const status = JSON.parse((await f.run(["status", launched.id])).out);
  assert.deepEqual([status.job.requested_speed, status.job.speed, status.job.speed_note, status.job.effort],
    ["priority", "priority", "cooldown mid-turn", null]);
  assert.equal((await f.run(["result", launched.id, "--keep"])).out,
    "Model: fake-model\nSpeed: priority (cooldown mid-turn)\n\nfirst");

  // A follow-up clears the previous turn's speed until its own turn ends.
  assert.equal((await f.run(["send", launched.id, "again"])).code, 0);
  job = f.ctx.store.get(launched.id);
  assert.deepEqual([job.speed, job.speed_note, job.requested_speed], [null, null, "priority"]);
  assert.equal((await f.run(["wait", launched.id])).code, 0);
  job = f.ctx.store.get(launched.id);
  assert.deepEqual([job.speed, job.speed_note], ["priority", null]);

  // An explicit null from the provider clears speed and reports it as unverified only with a note.
  assert.equal((await f.run(["send", launched.id, "third"])).code, 0);
  assert.equal((await f.run(["wait", launched.id])).code, 0);
  job = f.ctx.store.get(launched.id);
  assert.deepEqual([job.speed, job.speed_note, job.requested_speed], [null, null, "priority"]);
  assert.equal((await f.run(["result", launched.id, "--keep"])).out, "Model: fake-model\n\nthird");
  const events = (await f.run(["status", launched.id, "--events"])).out;
  assert.match(events, /Ready · fake-model · speed priority/);
  assert.match(events, /Turn 1 completed · fake-model · speed priority · cooldown mid-turn/);
});

test("fake host report shows Effort and an unverified speed note, and stays byte-identical without either", async (t) => {
  const f = fixture(t, { turns: [{ report: "body", speedNote: "downgraded" }] });
  const run = await f.start("run", "5s", "--effort", "high", "--keep");
  assert.equal(run.code, 0, run.err);
  assert.equal(splitRun(run.out).text, "Model: fake-model\nEffort: high\nSpeed: unverified (downgraded)\n\nbody");
  const [job] = f.ctx.store.list();
  assert.deepEqual([job!.effort, job!.speed, job!.speed_note], ["high", null, "downgraded"]);
  const plain = fixture(t, { turns: [{ report: "body" }] });
  assert.equal(splitRun((await plain.start("run")).out).text, "Model: fake-model\n\nbody");
});

test("a ready speed is not copied onto a turn that reported none", async (t) => {
  const f = fixture(t, { readySpeed: "fast", turns: [{ report: "body" }] });
  const run = await f.start("run", "5s", "--speed", "fast", "--keep");
  assert.equal(run.code, 0, run.err);
  const [job] = f.ctx.store.list();
  assert(job);
  const ended = readEvents(hostDirectory(f.ctx.stateDir, job.id)).find((event) => event.type === "turn.ended");
  assert(ended);
  assert.equal("speed" in ended || "speed_note" in ended, false);
  assert.deepEqual([job.requested_speed, job.speed, job.speed_note], ["fast", null, null]);
  assert.equal(splitRun(run.out).text, "Model: fake-model\n\nbody");
});

// ---- rex-pack usage ----

const usageReport: UsageReport = {
  version: 1,
  generatedAt: "2026-11-29T12:00:00.000Z",
  groups: [{
    title: "claude", provider: "claude", workers: [{ name: "claude", model: "cli-default" }],
    status: "ok", plan: "Max", reason: null, source: "claude sdk",
    readAt: "2026-11-29T12:00:00.000Z", asOf: null, flags: [], minLeftPercent: 42,
    windows: [{
      id: "five_hour", label: "5-hour", kind: "5h", durationMins: 300, scope: null,
      usedPercent: 58, leftPercent: 42, resetsAt: "2026-11-29T15:00:00.000Z",
    }],
  }],
};

async function runUsage(argv: string[], extra: { isTTY?: boolean; env?: NodeJS.ProcessEnv; usage?: (c: Config, o: unknown) => Promise<UsageReport>; config?: () => Config } = {}) {
  let out = "";
  let err = "";
  const calls: unknown[] = [];
  const code = await main(["usage", ...argv], {
    ctx: () => { throw new Error("ctx must not be called"); },
    loadConfig: extra.config ?? (() => ({ workers: {} }) as Config),
    usage: (async (c: Config, o: unknown) => { calls.push(o); return (extra.usage ?? (async () => usageReport))(c, o); }) as never,
    env: extra.env ?? {},
    stdout: { write: (chunk) => { out += String(chunk); return true; }, isTTY: extra.isTTY ?? false, columns: 80 },
    stderr: { write: (chunk) => { err += String(chunk); return true; } },
  });
  return { code, out, err, calls };
}

test("usage --json prints a valid report without needing ctx", async () => {
  const r = await runUsage(["--json"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(UsageReportSchema.parse(JSON.parse(r.out)), usageReport);
});

test("usage chart is plain ASCII on a non-TTY, colored with FORCE_COLOR, and NO_COLOR wins", async () => {
  const plain = await runUsage([]);
  assert.equal(plain.code, 0, plain.err);
  assert.doesNotMatch(plain.out, /\x1b/);
  assert.match(plain.out, /^[\n\x20-\x7e]*$/);
  const forced = await runUsage([], { env: { FORCE_COLOR: "1" } });
  assert.match(forced.out, /\x1b/);
  const none = await runUsage([], { env: { FORCE_COLOR: "1", NO_COLOR: "1" } });
  assert.doesNotMatch(none.out, /\x1b/);
  const ascii = await runUsage(["--ascii"], { isTTY: true });
  assert.match(ascii.out, /^[\n\x20-\x7e]*$/);
});

test("usage rejects a bad --timeout with a fixed message", async () => {
  for (const bad of ["nope", "0", "30d", "50ms"]) {
    const r = await runUsage(["--timeout", bad]);
    assert.equal(r.code, 2);
    assert.equal(r.err, "rex-pack: usage: --timeout must be between 100ms and 10m\n");
    assert.equal(r.calls.length, 0);
  }
  const ok = await runUsage(["--timeout", "5s"]);
  assert.equal(ok.code, 0);
  assert.equal((ok.calls[0] as { timeoutMs: number }).timeoutMs, 5000);
});

test("usage passes worker names and reports unknown workers without leaking", async () => {
  const ok = await runUsage(["claude", "codex", "--json"]);
  assert.deepEqual((ok.calls[0] as { names: string[] }).names, ["claude", "codex"]);
  const bad = await runUsage(["sk-secret-worker"], { usage: async () => { throw new UsageSelectionError(); } });
  assert.equal(bad.code, 2);
  assert.equal(bad.err, "rex-pack: usage: unknown worker\n");
  assert.doesNotMatch(bad.out + bad.err, /sk-secret/);
  const badConfig = await runUsage([], { config: () => { throw new Error("sk-secret in config"); } });
  assert.equal(badConfig.code, 2);
  assert.equal(badConfig.err, "rex-pack: usage: invalid rex-pack config\n");
  const badArgs = await runUsage(["--bogus"]);
  assert.equal(badArgs.err, "rex-pack: usage: invalid arguments\n");
});

test("usage hides unexpected errors in text and json modes", async () => {
  for (const argv of [[], ["--json"]]) {
    const r = await runUsage(argv, { usage: async () => { throw new Error("sk-secret-token-1234567890 person@example.test"); } });
    assert.equal(r.code, 1);
    assert.equal(r.err, "rex-pack: usage: couldn't read usage\n");
    assert.equal(r.out, "");
    assert.doesNotMatch(r.out + r.err, /sk-secret|person@example/);
  }
});

test("usage forwards an abort signal and exits 130 on SIGINT", async () => {
  let signal: AbortSignal | undefined;
  const pending = runUsage(["--json"], {
    usage: (_c, o) => new Promise<UsageReport>((resolve) => {
      signal = (o as { signal: AbortSignal }).signal;
      signal.addEventListener("abort", () => resolve(usageReport));
    }),
  });
  await new Promise((r) => setImmediate(r));
  process.emit("SIGINT");
  const r = await pending;
  assert.equal(signal!.aborted, true);
  assert.equal(r.code, 130);
  assert.equal(r.out, "");
});

test("help lists usage and the usage config field", async () => {
  let out = "";
  assert.equal(await main(["help"], { stdout: { write: (c) => { out += String(c); return true; } } }), 0);
  assert.match(out, /rex-pack usage \[WORKER\.\.\.\]/);
  assert.match(out, /usage \(local\)/);
  assert.match(out, /--speed SPEED/);
});

test("launch and run behave identically with no playbooks folder, an empty one, or saved playbooks", async (t) => {
  const saved = process.env.REX_PACK_CONFIG;
  t.after(() => { if (saved === undefined) delete process.env.REX_PACK_CONFIG; else process.env.REX_PACK_CONFIG = saved; });
  const valid = "---\ndescription: Default\nroles:\n  plan: { worker: claude, effort: high }\n---\nBody\n";
  const states: Array<(root: string) => void> = [
    () => {},
    (root) => mkdirSync(join(root, "playbooks")),
    (root) => {
      mkdirSync(join(root, "playbooks"));
      writeFileSync(join(root, "playbooks", "default.md"), valid);
      writeFileSync(join(root, "playbooks", "broken.md"), "not front matter\n");
    },
  ];
  const observe = async (action: "launch" | "run", script: unknown, prepare: (root: string) => void) => {
    const f = fixture(t, script);
    prepare(f.root);
    process.env.REX_PACK_CONFIG = join(f.root, "config.json");
    const r = await f.start(action);
    const rows = f.ctx.store.list();
    assert.equal(rows.length, 1);
    // Generated values differ per run: ids, timestamps, command ids, and the fixture root.
    const ids = new Set(rows.flatMap((row) => [row.id, row.command_id, row.pending_command_id]).filter((v): v is string => !!v));
    const normalize = (text: string) => {
      let out = text.split(f.root).join("<ROOT>");
      for (const id of ids) out = out.split(id).join("<ID>");
      return out.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<TIME>").replace(/"command_id": "[^"]+"/g, '"command_id": "<ID>"');
    };
    const stored = rows.map((row) => normalize(JSON.stringify({
      ...row, id: "<ID>", created_at: "<TIME>", sent_at: row.sent_at && "<TIME>", finished_at: row.finished_at && "<TIME>",
      command_id: row.command_id && "<ID>", pending_command_id: row.pending_command_id && "<ID>",
    }, null, 2)));
    return { status: rows[0]!.status, code: r.code, out: normalize(r.out), err: normalize(r.err), stored };
  };
  for (const [action, script, status, code] of [
    ["launch", undefined, "running", 0],
    ["run", { turns: [{ report: "done" }] }, "done", 0],
  ] as const) {
    const seen = [];
    for (const prepare of states) seen.push(await observe(action, script, prepare));
    // Expected outcomes first, so identical failures can't pass the comparison.
    for (const s of seen) {
      assert.equal(s.code, code, s.err);
      assert.equal(s.status, status);
      assert.equal(s.err, "");
      assert(s.out.length > 0);
    }
    assert.deepEqual(seen[1], seen[0], `${action}: empty playbooks folder`);
    assert.deepEqual(seen[2], seen[0], `${action}: saved playbooks`);
  }
});

/** Finish the pane worker's current turn: write its report, then report done after the clock moves on. */
function finishPaneTurn(f: ReturnType<typeof fixture>, id: string, text: string) {
  writeFileSync(resultPath(f.ctx.store.get(id)), text);
  f.rex.report("done", { app: "codex" });
}

const typedPrompts = (f: ReturnType<typeof fixture>) => f.rex.calls.filter((c) => c[0] === "type").map((c) => c[2]);

test("outage regression: a pane worker's wait during a Rex outage is 124 and running, then done once Rex is back", async (t) => {
  const f = fixture(t);
  const launched = await f.start("launch");
  assert.equal(launched.code, 0, launched.err);
  const { id } = JSON.parse(launched.out);
  assert.equal(f.ctx.store.get(id).status, "running");
  f.rex.report("working", { app: "codex" });

  f.rex.unreachable = true;
  const during = await f.run(["wait", id, "--timeout", "200ms"]);
  assert.equal(during.code, 124, `${during.out}${during.err}`);
  const [row] = JSON.parse(during.out);
  assert.equal(row.status, "running");
  assert.match(row.detail, /Rex is unreachable/);
  assert.equal(f.ctx.store.get(id).status, "running");
  assert.equal(f.ctx.store.get(id).finished_at, null);
  assert.equal(f.ctx.store.get(id).block_id, row.block_id);

  f.rex.unreachable = false;
  finishPaneTurn(f, id, "Model: m\n\nfirst report\n");
  const after = await f.run(["wait", id, "--timeout", "5s"]);
  assert.equal(after.code, 0, `${after.out}${after.err}`);
  assert.equal(JSON.parse(after.out)[0].status, "done");
  assert.equal((await f.run(["result", id, "--keep"])).out, "Model: m\n\nfirst report\n");
});

test("a pane worker whose process really exited is still exited (11)", async (t) => {
  const f = fixture(t);
  const launched = await f.start("launch");
  const { id } = JSON.parse(launched.out);
  f.rex.isAlive = false;
  const waited = await f.run(["wait", id, "--timeout", "5s"]);
  assert.equal(waited.code, 11, waited.out);
  assert.equal(f.ctx.store.get(id).status, "exited");

  const gone = fixture(t);
  const second = JSON.parse((await gone.start("launch")).out).id;
  gone.rex.present = false;
  assert.equal((await gone.run(["wait", second, "--timeout", "5s"])).code, 11);
  assert.equal(gone.ctx.store.get(second).status, "exited");
});

test("a pending approval stays blocked with its sequence across a Rex disconnect, and is answered once afterwards", async (t) => {
  const f = fixture(t, { turns: [{ requests: [command], report: "{decisions}" }] }, true);
  const started = await f.start("run");
  assert.equal(started.code, 10, started.out);
  const job: ObservedJob = JSON.parse(started.out);
  const request = job.requests?.[0]!;

  f.rex.unreachable = true;
  for (let i = 0; i < 2; i++) {
    const waited = await f.run(["wait", job.id, "--timeout", "300ms"]);
    assert.equal(waited.code, 10, `${waited.out}${waited.err}`);
    const [row] = JSON.parse(waited.out);
    assert.equal(row.status, "blocked");
    assert.deepEqual(row.requests.map((r: { id: string; seq: number }) => [r.id, r.seq]), [[request.id, request.seq]]);
    assert.equal(f.ctx.store.get(job.id).status, "blocked");
  }
  f.rex.unreachable = false;

  const approved = await f.run(["approve", job.id, request.id, "--seq", String(request.seq)]);
  assert.equal(approved.code, 0, approved.err);
  assert.equal((await f.run(["wait", job.id])).code, 0);
  const again = await f.run(["approve", job.id, request.id, "--seq", String(request.seq)]);
  assert.equal(again.code, 2);
  assert.match(again.err, /already resolved by cli/);
  const decisions = readEvents(hostDirectory(f.ctx.stateDir, job.id))
    .filter((event) => event.type === "request.resolved" && event.id === request.id);
  assert.deepEqual(decisions.map((event) => event.type === "request.resolved" && [event.outcome, event.by]), [["approve", "cli"]],
    "the request was answered exactly once");
});

test("a parent that reconnects twice follows the same job, reads each report once, and sends its next step once", async (t) => {
  const f = fixture(t);
  const launched = await f.start("launch");
  const { id } = JSON.parse(launched.out);
  const reports: string[] = [];
  const sentSteps: string[] = [];

  // The surviving parent's loop: wait on the original job ID; on a turn it has not handled yet
  // (keyed by when that turn's prompt was sent), read the report once and take its next step once.
  const handled = new Set<string>();
  async function reconnect(next: string | null) {
    const waited = await f.run(["wait", id, "--timeout", "200ms"]);
    if (waited.code === 124) return "running";
    assert.equal(waited.code, 0, `${waited.out}${waited.err}`);
    const row = JSON.parse(waited.out)[0];
    if (!handled.has(row.sent_at)) {
      handled.add(row.sent_at);
      reports.push((await f.run(["result", id, "--keep"])).out);
      if (next) {
        const sent = await f.run(["send", id, next]);
        assert.equal(sent.code, 0, sent.err);
        sentSteps.push(next);
      }
    }
    return "done";
  }

  f.rex.report("working", { app: "codex" });
  f.rex.unreachable = true;
  assert.equal(await reconnect("step two"), "running", "Rex is down: nothing settles");
  f.rex.unreachable = false;
  finishPaneTurn(f, id, "Model: m\n\nreport one\n");
  assert.equal(await reconnect("step two"), "done");

  f.rex.report("working", { app: "codex" });
  f.rex.unreachable = true;
  assert.equal(await reconnect(null), "running");
  f.rex.unreachable = false;
  finishPaneTurn(f, id, "Model: m\n\nreport two\n");
  assert.equal(await reconnect(null), "done");
  // A later reconnect sees the same settled turn and does nothing new.
  assert.equal(await reconnect("must not be sent"), "done");

  assert.deepEqual(reports, ["Model: m\n\nreport one\n", "Model: m\n\nreport two\n"]);
  assert.deepEqual(sentSteps, ["step two"]);
  assert.equal(f.ctx.store.list().length, 1, "no duplicate jobs");
  assert.equal(f.rex.opened.length, 1, "no duplicate panes");
  const prompts = typedPrompts(f);
  assert.equal(prompts.length, 2, `prompts: ${JSON.stringify(prompts)}`);
  assert.match(String(prompts[0]), /^Read .*brief\.md and do what it says\.$/);
  assert.equal(prompts[1], "step two");
});

test("cancel while the pane is still opening records the stop before any host folder, and launch never sends the brief", async (t) => {
  const f = fixture(t);
  const open = f.rex.open.bind(f.rex);
  let cancelled: { code: number; out: string; err: string } | undefined;
  f.rex.open = async (o) => {
    const [row] = f.ctx.store.list();
    assert.equal(row!.block_id, null);
    cancelled = await f.run(["cancel", row!.id]);
    assert(existsSync(stopRecordPath(f.ctx.stateDir, row!.id)), "the stop record exists before the pane does");
    assert.equal(existsSync(hostDirectory(f.ctx.stateDir, row!.id)), false);
    return open(o);
  };
  const launched = await f.start("launch");
  assert.equal(launched.code, 0, launched.err);
  const job = JSON.parse(launched.out);
  assert.equal(cancelled?.code, 0, cancelled?.err);
  assert.match(JSON.parse(cancelled!.out).detail, /still opening; closure is unconfirmed/);
  const row = f.ctx.store.get(job.id);
  assert.equal(row.status, "launching");
  assert.equal(row.block_id, "block:w1", "the unconfirmed close keeps the pane ID");
  assert.notEqual(row.cancel_requested_at, null);
  assert.equal(row.sent_at, null);
  assert.deepEqual(typedPrompts(f), [], "the brief was never sent");
  const sent = await f.run(["send", job.id, "go"]);
  assert.notEqual(sent.code, 0);
  assert.match(sent.err, /was stopped/);
  assert.deepEqual(typedPrompts(f), []);
  // A second cancel can now close the pane it knows about.
  assert.equal((await f.run(["cancel", job.id])).code, 0);
  assert.equal(f.ctx.store.get(job.id).status, "cancelled");
});

test("--[no-]retry-* flags override saved config, and the launch persists retry, worker, native session and epoch", async (t) => {
  const f = fixture(t, { nativeSessionId: "thread-1", identifyAfterOpen: "thread-2", turns: [{ report: "done" }] });
  const structured = { transport: "structured" as const, command: process.execPath };
  // Saved: usage-limit retry off for everyone, resume off for codex.
  const saved: Config = { retry: { usageLimits: false }, workers: { codex: { ...structured, retry: { afterInterruption: false } } } };
  const raw = (id: string) => {
    using db = new DatabaseSync(join(f.ctx.stateDir, "jobs.sqlite"));
    return db.prepare("SELECT retry_usage_limits AS u, retry_after_interruption AS a FROM jobs WHERE id = ?").get(id);
  };
  const cases: { config: Config; flags: string[]; expect: [boolean, boolean] }[] = [
    { config: saved, flags: [], expect: [false, false] },
    { config: saved, flags: ["--retry-usage-limits"], expect: [true, false] },
    { config: saved, flags: ["--retry-after-interruption", "--retry-usage-limits"], expect: [true, true] },
    { config: { workers: { codex: structured } }, flags: [], expect: [true, true] },
    { config: { workers: { codex: structured } }, flags: ["--no-retry-usage-limits"], expect: [false, true] },
    { config: { workers: { codex: structured } }, flags: ["--no-retry-usage-limits", "--no-retry-after-interruption"], expect: [false, false] },
  ];
  for (const [index, { config, flags, expect }] of cases.entries()) {
    const label = `${index}: ${flags.join(" ") || "(no flags)"}`;
    f.ctx.config = config;
    const before = new Set(f.ctx.store.list().map((job) => job.id));
    const ran = await f.start("run", "5s", ...flags);
    assert.equal(ran.code, 0, `${label}: ${ran.err}`);
    const job = f.ctx.store.list().find((row) => !before.has(row.id));
    assert(job, label);
    assert.deepEqual(
      [job.retry_usage_limits, job.retry_after_interruption, job.worker_name, job.host_epoch, job.status],
      [...expect, "codex", 1, "done"], label,
    );
    // Stored as 0/1, never as text or left NULL.
    assert.deepEqual({ ...raw(job.id) }, { u: expect[0] ? 1 : 0, a: expect[1] ? 1 : 0 }, label);
    // The session ID the provider confirmed after readiness replaces the one it opened with.
    assert.equal(job.native_session_id, "thread-2", label);
    // The host gets the same resolved settings, at epoch 1.
    const spec = HostSpec.parse(JSON.parse(readFileSync(join(hostDirectory(f.ctx.stateDir, job.id), "spec.json"), "utf8")));
    assert.deepEqual([spec.retry, spec.epoch, spec.worker], [{ usageLimits: expect[0], afterInterruption: expect[1] }, 1, "codex"], label);
  }
  // A launch reports the ID the session opened with before any later one arrives.
  f.ctx.config = { workers: { codex: structured } };
  const launched = await f.start("launch", "5s", "--no-retry-after-interruption");
  assert.equal(launched.code, 0, launched.err);
  const row = JSON.parse(launched.out);
  assert.ok(["thread-1", "thread-2"].includes(row.native_session_id), row.native_session_id);
  assert.deepEqual([row.retry_usage_limits, row.retry_after_interruption, row.host_epoch], [true, false, 1]);
  assert.equal((await f.run(["wait", row.id])).code, 0);
  assert.equal(f.ctx.store.get(row.id).native_session_id, "thread-2");
  // A flag given a value is a usage error, not a silent true.
  const valued = await f.start("launch", "5s", "--retry-usage-limits=false");
  assert.notEqual(valued.code, 0);
});

test("a pane worker persists its worker name and retry flags with no host epoch or native session", async (t) => {
  const f = fixture(t);
  f.ctx.config = { retry: { afterInterruption: false }, workers: { codex: { transport: "pane" } } };
  const launched = await f.start("launch", "5s", "--no-retry-usage-limits");
  assert.equal(launched.code, 0, launched.err);
  const row = f.ctx.store.get(JSON.parse(launched.out).id);
  assert.deepEqual(
    [row.worker_name, row.retry_usage_limits, row.retry_after_interruption, row.host_epoch, row.native_session_id],
    ["codex", false, false, null, null],
  );
});

// --- PR 3: usage-limit waiting and exit code 12 ---

const limit = { class: "usage_limit", code: "fake-limit", message: "You've hit your limit", retryable: true };
const NUDGE = "Continue where you left off. Check what is already in the workspace before repeating any work, then finish and write your report.";
// A usage-limit continuation needs a known account and model that the provider confirms again at wakeup.
const limitedIdentity = { accountFingerprint: "a".repeat(64), effectiveModel: "fake-model-1" };
const limitedScript = (resetInMs = 1500) => ({
  ...limitedIdentity, verifyIdentityResult: limitedIdentity,
  confirmTurn: "immediate", turns: [{ failAfterConfirm: limit, resetInMs }, { report: "continued: {text}" }],
});

function hostEvents(f: ReturnType<typeof fixture>, id: string): LogEvent[] {
  const job = f.ctx.store.get(id);
  const transport = transportFor(job, f.ctx);
  assert(transport instanceof HostTransport);
  return transport.events(job);
}

async function untilEvent(f: ReturnType<typeof fixture>, id: string, match: (event: LogEvent) => boolean) {
  const deadline = Date.now() + 8000;
  for (;;) {
    const found = hostEvents(f, id).find(match);
    if (found) return found;
    if (Date.now() > deadline) throw new Error("timed out waiting for a host event");
    await sleep(20);
  }
}

test("usage limit: wait exits 12 at once with reset_at, keeps the pane, and a later wait follows the continuation to done", async (t) => {
  const f = fixture(t, limitedScript());
  const launched = await f.start("launch");
  assert.equal(launched.code, 0, launched.err);
  const { id } = JSON.parse(launched.out);
  const began = Date.now();
  const waited = await f.run(["wait", id, "--close", "--timeout", "30s"]);
  assert(Date.now() - began < 5000, `wait took ${Date.now() - began} ms`);
  assert.equal(waited.code, 12, waited.out + waited.err);
  const [row] = JSON.parse(waited.out);
  const waiting = hostEvents(f, id).find((event) => event.type === "turn.waiting");
  assert(waiting?.type === "turn.waiting");
  assert.deepEqual([row.status, row.reset_at, row.wait_reason, row.failure.class, row.turn],
    ["waiting", waiting.resetAt, "usage_limit", "usage_limit", 1]);
  // turn.waiting is the turn's only settlement: no failed turn.ended came first.
  assert.deepEqual(hostEvents(f, id).filter((event) => event.type === "turn.ended"), []);
  // --close leaves a waiting job's pane open: the worker resumes in it.
  assert.equal(f.ctx.store.get(id).block_id, row.block_id);
  assert.equal(f.rex.present, true);
  const status = JSON.parse((await f.run(["status", id])).out);
  assert.deepEqual([status.job.status, status.job.reset_at, status.failure.class], ["waiting", waiting.resetAt, "usage_limit"]);
  // A follow-up is refused while the host waits.
  const refused = await f.run(["send", id, "something else"]);
  assert.notEqual(refused.code, 0);

  // Until the host wakes, another wait still reports the wait at once.
  const again = await f.run(["wait", id, "--timeout", "15s"]);
  assert.equal(again.code, 12, again.out + again.err);
  // After the reset, wait follows the deterministic continuation to done and clears the wait.
  await untilEvent(f, id, (event) => event.type === "turn.accepted" && event.turn === 2);
  assert(Date.now() >= Date.parse(waiting.resetAt));
  const done = await f.run(["wait", id, "--timeout", "15s"]);
  assert.equal(done.code, 0, done.out + done.err);
  const [finished] = JSON.parse(done.out);
  assert.deepEqual([finished.status, finished.turn, finished.reset_at, finished.wait_reason], ["done", 2, null, null]);
  const accepted = hostEvents(f, id).find((event) => event.type === "turn.accepted" && event.turn === 2);
  assert(accepted?.type === "turn.accepted");
  assert.deepEqual([accepted.by, accepted.rootTurn, accepted.continuationId], ["retry", 1, waiting.continuationId]);
  assert.equal((await f.run(["result", id, "--keep"])).out, `Model: fake-model\n\ncontinued: ${NUDGE}`);
});

test("usage limit: run exits 12 and keeps the pane, and a first wait after the wakeup follows turn 2 to done", async (t) => {
  const f = fixture(t, limitedScript(800));
  const run = await f.start("run", "30s");
  assert.equal(run.code, 12, run.out + run.err);
  const [job] = f.ctx.store.list();
  assert(job);
  assert.equal(f.rex.present, true);
  assert(job.block_id);
  // Nobody waits until the continuation has finished.
  await untilEvent(f, job.id, (event) => event.type === "turn.ended" && event.turn === 2);
  assert.equal(f.ctx.store.get(job.id).turn, 1);
  const late = await f.run(["wait", job.id]);
  assert.equal(late.code, 0, late.out + late.err);
  const [row] = JSON.parse(late.out);
  assert.deepEqual([row.status, row.turn, row.reset_at], ["done", 2, null]);

  // A fresh launch whose first wait comes only after the wakeup.
  const g = fixture(t, limitedScript(300));
  const { id } = JSON.parse((await g.start("launch")).out);
  await untilEvent(g, id, (event) => event.type === "turn.ended" && event.turn === 2);
  const first = await g.run(["wait", id]);
  assert.equal(first.code, 0, first.out + first.err);
  assert.deepEqual(JSON.parse(first.out).map((r: ObservedJob) => [r.status, r.turn]), [["done", 2]]);
});

test("usage limit: wait on several jobs exits 12 as soon as one waits, while the others keep running", async (t) => {
  const f = fixture(t, limitedScript(60_000));
  const limited = JSON.parse((await f.start("launch")).out).id;
  f.setScript({ turns: [{ delayMs: 4000, report: "slow done" }] });
  const slow = JSON.parse((await f.start("launch")).out).id;
  const began = Date.now();
  const waited = await f.run(["wait", limited, slow, "--timeout", "30s"]);
  const elapsed = Date.now() - began;
  assert.equal(waited.code, 12, waited.out + waited.err);
  assert(elapsed < 3000, `wait took ${elapsed} ms, but should not wait for the slow job`);
  const rows: ObservedJob[] = JSON.parse(waited.out);
  assert.deepEqual(rows.map((row) => [row.id, row.status]), [[limited, "waiting"], [slow, "running"]]);
  assert(rows[0]?.reset_at);
  // The slow job was not stopped: it finishes on its own.
  const slowDone = await f.run(["wait", slow, "--timeout", "15s"]);
  assert.equal(slowDone.code, 0, slowDone.out + slowDone.err);
  assert.equal((await f.run(["result", slow, "--keep"])).out, "Model: fake-model\n\nslow done");
  // Exit codes rank errors above waiting, and waiting above still running.
  assert.equal((await f.run(["wait", limited, slow])).code, 12);
});

test("usage limit: --no-retry-usage-limits, retry.usageLimits false, or no reset time fail at once with 11", async (t) => {
  const flagged = fixture(t, limitedScript());
  const run = await flagged.start("run", "10s", "--no-retry-usage-limits");
  assert.equal(run.code, 11, run.out + run.err);
  const failed = splitRun(run.out).job as ObservedJob;
  assert.deepEqual([failed.status, failed.failure?.class, failed.reset_at, failed.retry_usage_limits], ["error", "usage_limit", null, false]);

  const configured = fixture(t, limitedScript());
  const config: Config = { workers: { codex: { transport: "structured", command: process.execPath, retry: { usageLimits: false } } } };
  configured.ctx.config = config;
  const { id } = JSON.parse((await configured.run(
    ["launch", "-w", "codex", "-d", join(configured.root, "work"), "-t", "test task", "--trust"], config)).out);
  const waited = await configured.run(["wait", id], config);
  assert.equal(waited.code, 11, waited.out + waited.err);
  assert.equal(JSON.parse(waited.out)[0].failure.class, "usage_limit");
  assert.deepEqual(hostEvents(configured, id).filter((event) => event.type === "turn.waiting"), []);

  const noReset = fixture(t, { confirmTurn: "immediate", turns: [{ failAfterConfirm: limit }, {}] });
  const started = Date.now();
  const none = await noReset.start("run", "30s");
  assert.equal(none.code, 11, none.out + none.err);
  assert(Date.now() - started < 5000);
  const [row] = noReset.ctx.store.list();
  assert.deepEqual([row?.status, row?.failure?.class, row?.reset_at], ["error", "usage_limit", null]);
});

test("usage limit: cancel during a wait records the stop, ends the turn, and the wakeup never sends", async (t) => {
  const f = fixture(t, limitedScript(1200));
  const { id } = JSON.parse((await f.start("launch")).out);
  assert.equal((await f.run(["wait", id])).code, 12);
  const cancelled = await f.run(["cancel", id]);
  assert.equal(cancelled.code, 0, cancelled.err);
  assert.equal(JSON.parse(cancelled.out).status, "cancelled");
  // P3-10: a cancelled job no longer waits, so it keeps no reset time or promise to resume.
  const stored = f.ctx.store.get(id);
  assert.deepEqual([stored.status, stored.reset_at, stored.wait_reason, stored.detail], ["cancelled", null, null, null]);
  assert(existsSync(stopRecordPath(f.ctx.stateDir, id)));
  assert.notEqual(f.ctx.store.get(id).cancel_requested_at, null);
  await sleep(1800);
  const events = hostEvents(f, id);
  assert.deepEqual(events.filter((event) => event.type === "turn.accepted").map((event) => event.turn), [1]);
  assert.deepEqual(events.filter((event) => event.type === "turn.ended").map((event) => event.type === "turn.ended" && [event.turn, event.status]),
    [[1, "interrupted"]]);
  const after = await f.run(["wait", id]);
  assert.equal(after.code, 11);
  assert.equal(JSON.parse(after.out)[0].status, "cancelled");
});

// --- PR 4: interruption resume ---

const RESUME_NUDGE_TEXT = "The previous run was interrupted before finishing. Inspect the workspace and any partial changes before repeating anything, then finish and write your report.";
// A resumable worker: a confirmed turn on a known session, account and model, which hangs until the
// host is killed. The resumed session reports the turn interrupted and finishes the nudge.
const resumableScript = (extra: Record<string, unknown> = {}) => ({
  nativeSessionId: "thread-r", accountFingerprint: "b".repeat(64), effectiveModel: "fake-model-1",
  confirmTurn: "immediate", turns: [{ ending: "hold" }],
  inspectResult: { state: "interrupted" }, resumeTurns: [{ report: "resumed: {text}" }],
  ...extra,
});

function turnInput(f: ReturnType<typeof fixture>, id: string, turn: number): string {
  return readFileSync(turnInputPath(hostDirectory(f.ctx.stateDir, id), turn), "utf8");
}

async function launchConfirmed(f: ReturnType<typeof fixture>, ...flags: string[]): Promise<string> {
  const launched = await f.start("launch", "5s", ...flags);
  assert.equal(launched.code, 0, launched.err);
  const { id } = JSON.parse(launched.out);
  await untilEvent(f, id, (event) => event.type === "turn.confirmed" && event.turn === 1);
  return id;
}

test("resume: a host killed mid-turn is resumed by the next wait in epoch 2, nudged once, and finishes done", async (t) => {
  const f = fixture(t, resumableScript(), undefined, { perBlock: true });
  const id = await launchConfirmed(f);
  const firstBlock = f.ctx.store.get(id).block_id!;
  await f.killHost();
  const waited = await f.run(["wait", id, "--timeout", "20s"]);
  assert.equal(waited.code, 0, waited.out + waited.err);
  const [row] = JSON.parse(waited.out);
  assert.deepEqual([row.status, row.turn, row.host_epoch, row.held_for_inspection], ["done", 2, 2, false]);
  const events = hostEvents(f, id);
  assert.deepEqual(events.filter((event) => event.type === "host.started").map((event) => event.type === "host.started" && event.epoch), [1, 2]);
  // Exactly one new turn, the nudge; the brief is never sent again.
  const accepted = events.filter((event) => event.type === "turn.accepted");
  assert.deepEqual(accepted.map((event) => event.type === "turn.accepted" && [event.turn, event.by, event.sourceTurn ?? null]),
    [[1, "cli", null], [2, "resume", 1]]);
  assert.equal(turnInput(f, id, 2), RESUME_NUDGE_TEXT);
  assert.match(turnInput(f, id, 1), /test task/);
  // The epoch-2 host reattached the same native session.
  const spec = HostSpec.parse(JSON.parse(readFileSync(join(hostDirectory(f.ctx.stateDir, id), "spec.json"), "utf8")));
  assert.deepEqual([spec.epoch, spec.resume?.nativeSessionId, spec.resume?.mode, spec.resume?.delivery], [2, "thread-r", "auto", "confirmed"]);
  assert.equal((await f.run(["result", id, "--keep"])).out, `Model: fake-model\n\nresumed: ${RESUME_NUDGE_TEXT}`);
  // The dead host's pane was closed; the new one runs on.
  assert.equal(f.openBlocks.has(firstBlock), false);
  assert.equal(f.openBlocks.has(f.ctx.store.get(id).block_id!), true);
  assert.equal(JSON.parse(readFileSync(join(hostDirectory(f.ctx.stateDir, id), "auto-resumes.json"), "utf8")).length, 1);
});

test("resume: a provider that dies inside a live host releases it without Press Enter, and wait resumes it in epoch 2 (B11)", async (t) => {
  const f = fixture(t, resumableScript({ turns: [{ delayMs: 50, ending: "exited" }] }), undefined, { perBlock: true });
  const launched = await f.start("launch");
  assert.equal(launched.code, 0, launched.err);
  const { id } = JSON.parse(launched.out);
  const firstBlock = f.ctx.store.get(id).block_id!;
  const first = f.hostOf(firstBlock)!;
  // The host exits by itself: nobody has to press Enter in its pane.
  if (first.exitCode === null && first.signalCode === null) await once(first, "exit");
  assert.doesNotMatch(f.rex.screenText, /Press Enter to close/);
  const ended = hostEvents(f, id).find((event) => event.type === "turn.ended" && event.turn === 1);
  assert(ended?.type === "turn.ended");
  assert.deepEqual([ended.status, ended.interruptionReason], ["interrupted", "provider_exited"]);
  const waited = await f.run(["wait", id, "--timeout", "20s"]);
  assert.equal(waited.code, 0, waited.out + waited.err);
  const [row] = JSON.parse(waited.out);
  assert.deepEqual([row.status, row.turn, row.host_epoch], ["done", 2, 2]);
  assert.equal(turnInput(f, id, 2), RESUME_NUDGE_TEXT);
});

test("resume: a host killed while waiting out a usage limit is restored as a wait in epoch 2 (12), then wakes and finishes (B8)", async (t) => {
  const f = fixture(t, {
    ...limitedIdentity, verifyIdentityResult: limitedIdentity, nativeSessionId: "thread-w", confirmTurn: "immediate",
    turns: [{ failAfterConfirm: limit, resetInMs: 2500 }], resumeTurns: [{ report: "continued: {text}" }],
  }, undefined, { perBlock: true });
  const { id } = JSON.parse((await f.start("launch")).out);
  assert.equal((await f.run(["wait", id])).code, 12);
  const waiting = hostEvents(f, id).find((event) => event.type === "turn.waiting");
  assert(waiting?.type === "turn.waiting");
  await f.killHost();
  const restored = await f.run(["wait", id, "--timeout", "20s"]);
  assert.equal(restored.code, 12, restored.out + restored.err);
  const [row] = JSON.parse(restored.out);
  assert.deepEqual([row.status, row.reset_at, row.wait_reason, row.host_epoch], ["waiting", waiting.resetAt, "usage_limit", 2]);
  const spec = HostSpec.parse(JSON.parse(readFileSync(join(hostDirectory(f.ctx.stateDir, id), "spec.json"), "utf8")));
  assert.equal(spec.resume?.restoreWaitResetAt, waiting.resetAt);
  // At the reset the epoch-2 host sends the same continuation the dead host would have.
  await untilEvent(f, id, (event) => event.type === "turn.accepted" && event.turn === 2);
  assert(Date.now() >= Date.parse(waiting.resetAt));
  const done = await f.run(["wait", id, "--timeout", "15s"]);
  assert.equal(done.code, 0, done.out + done.err);
  assert.deepEqual(JSON.parse(done.out).map((r: ObservedJob) => [r.status, r.turn, r.reset_at]), [["done", 2, null]]);
  const accepted = hostEvents(f, id).filter((event) => event.type === "turn.accepted");
  assert.deepEqual(accepted.map((event) => event.type === "turn.accepted" && [event.turn, event.by, event.continuationId ?? null]),
    [[1, "cli", null], [2, "retry", waiting.continuationId]]);
  assert.equal(turnInput(f, id, 2), NUDGE);
});

test("resume: rex-pack resume works with retry.afterInterruption off, skips the auto cap, and refuses a cancelled job", async (t) => {
  const f = fixture(t, resumableScript(), undefined, { perBlock: true });
  const id = await launchConfirmed(f, "--no-retry-after-interruption");
  await f.killHost();
  // With resume after interruption off, wait reports the interruption and resumes nothing.
  const waited = await f.run(["wait", id, "--timeout", "10s"]);
  assert.equal(waited.code, 11, waited.out + waited.err);
  const [exited] = JSON.parse(waited.out);
  assert.deepEqual([exited.status, exited.interruption_reason, exited.held_for_inspection], ["exited", "host_stopped", false]);
  assert.equal(hostEvents(f, id).filter((event) => event.type === "host.started").length, 1);
  // recover skips it too.
  assert.deepEqual(JSON.parse((await f.run(["recover"])).out), []);
  const resumed = await f.run(["resume", id, "--timeout", "20s"]);
  assert.equal(resumed.code, 0, resumed.out + resumed.err);
  const out = JSON.parse(resumed.out);
  assert.deepEqual([out.status, out.turn, out.action, out.resumed, out.host_epoch], ["done", 2, "resume", true, 2]);
  const hostDir = hostDirectory(f.ctx.stateDir, id);
  assert.equal(existsSync(join(hostDir, "auto-resumes.json")), false, "a manual resume never reserves an automatic one");
  assert.equal(HostSpec.parse(JSON.parse(readFileSync(join(hostDir, "spec.json"), "utf8"))).resume?.mode, "manual");

  // A cancelled job is never resumed.
  f.setScript(resumableScript());
  const second = await launchConfirmed(f);
  await f.killHost();
  assert.equal((await f.run(["cancel", second])).code, 0);
  const refused = await f.run(["resume", second]);
  assert.equal(refused.code, 1, refused.out + refused.err);
  const refusal = JSON.parse(refused.out);
  assert.deepEqual([refusal.action, refusal.resumed, refusal.status], ["keep_stopped", false, "cancelled"]);
  assert.match(refused.err, /a stopped job is never resumed/);
  assert.equal(hostEvents(f, second).filter((event) => event.type === "host.started").length, 1);
});

test("resume: an uncertain dispatch is held for inspection, sends nothing again, and cleanup --done keeps its pane (B3, B12)", async (t) => {
  const f = fixture(t, resumableScript({ confirmTurn: "never", inspectResult: { state: "unknown", detail: "no history" } }),
    undefined, { perBlock: true });
  const { id } = JSON.parse((await f.start("launch")).out);
  await untilEvent(f, id, (event) => event.type === "turn.dispatching" && event.turn === 1);
  await f.killHost();
  assert.equal(hostEvents(f, id).some((event) => event.type === "turn.confirmed"), false);
  const waited = await f.run(["wait", id, "--timeout", "20s"]);
  assert.notEqual(waited.code, 0, waited.out + waited.err);
  const [row] = JSON.parse(waited.out);
  assert.equal(row.held_for_inspection, true, JSON.stringify(row));
  assert.match(row.detail, /held for inspection/);
  const events = hostEvents(f, id);
  const spec = HostSpec.parse(JSON.parse(readFileSync(join(hostDirectory(f.ctx.stateDir, id), "spec.json"), "utf8")));
  assert.equal(spec.resume?.delivery, "uncertain_dispatch");
  // Zero duplicate prompts: turn 1 is the only turn ever accepted or dispatched.
  assert.deepEqual(events.filter((event) => event.type === "turn.accepted").map((event) => event.type === "turn.accepted" && event.turn), [1]);
  assert.equal(events.filter((event) => event.type === "turn.dispatching").length, 1);
  const held = events.find((event) => event.type === "turn.ended" && event.turn === 1);
  assert(held?.type === "turn.ended" && held.held === true);
  // A held job is not resumed again by a later wait.
  assert.notEqual((await f.run(["wait", id, "--timeout", "2s"])).code, 0);
  assert.equal(hostEvents(f, id).filter((event) => event.type === "host.started").length, 2);
  // cleanup --done leaves its pane open for a person.
  const block = f.ctx.store.get(id).block_id!;
  const cleaned = await f.run(["cleanup", "--done"]);
  assert.equal(cleaned.code, 0, cleaned.err);
  assert.equal(f.openBlocks.has(block), true);
  assert.equal(f.ctx.store.get(id).block_id, block);
});

test("resume: a report written right before the host died is recovered without opening a replacement host", async (t) => {
  const f = fixture(t, resumableScript(), undefined, { perBlock: true });
  const id = await launchConfirmed(f);
  writeFileSync(resultPath(f.ctx.store.get(id)), "finished before the crash");
  await f.killHost();
  const waited = await f.run(["wait", id, "--timeout", "10s"]);
  assert.equal(waited.code, 0, waited.out + waited.err);
  assert.equal(JSON.parse(waited.out)[0].status, "done");
  assert.equal(f.rex.opened.length, 1, "no replacement host was opened");
  assert.equal(hostEvents(f, id).filter((event) => event.type === "host.started").length, 1);
  assert.equal((await f.run(["result", id, "--keep"])).out, "Model: fake-model\n\nfinished before the crash");

  // A report that shows up after the interruption was recorded is collected by resume, not resumed.
  f.setScript(resumableScript());
  const late = await launchConfirmed(f, "--no-retry-after-interruption");
  await f.killHost();
  assert.equal((await f.run(["wait", late, "--timeout", "10s"])).code, 11);
  writeFileSync(resultPath(f.ctx.store.get(late)), "written after the crash");
  const opened = f.rex.opened.length;
  const collected = await f.run(["resume", late]);
  assert.equal(collected.code, 0, collected.out + collected.err);
  const out = JSON.parse(collected.out);
  assert.deepEqual([out.action, out.resumed, out.status, out.turn], ["collect_report", false, "done", 1]);
  assert.equal(f.rex.opened.length, opened, "no replacement host was opened");
  assert.equal((await f.run(["result", late, "--keep"])).out, "Model: fake-model\n\nwritten after the crash");
});

test("resume: three rapid crashes resume automatically; the fourth stops at the cap and says so (B13)", async (t) => {
  const f = fixture(t, resumableScript({ resumeTurns: [{ ending: "hold" }] }), undefined, { perBlock: true });
  const id = await launchConfirmed(f);
  for (let epoch = 2; epoch <= 4; epoch++) {
    await f.killHost();
    const waited = await f.run(["wait", id, "--timeout", "1500ms"]);
    assert.equal(waited.code, 124, waited.out + waited.err);
    const [row] = JSON.parse(waited.out);
    assert.deepEqual([row.status, row.host_epoch, row.turn], ["running", epoch, epoch]);
    await untilEvent(f, id, (event) => event.type === "turn.confirmed" && event.turn === epoch);
  }
  await f.killHost();
  const capped = await f.run(["wait", id, "--timeout", "10s"]);
  assert.equal(capped.code, 11, capped.out + capped.err);
  const [row] = JSON.parse(capped.out);
  assert.equal(row.held_for_inspection, true);
  assert.match(row.detail, /3 automatic resumes in the last 5 minutes/);
  assert.deepEqual(hostEvents(f, id).filter((event) => event.type === "host.started").map((event) => event.type === "host.started" && event.epoch),
    [1, 2, 3, 4]);
  // Each resume nudged once; the brief went out once.
  const accepted = hostEvents(f, id).filter((event) => event.type === "turn.accepted");
  assert.deepEqual(accepted.map((event) => event.type === "turn.accepted" && event.by), ["cli", "resume", "resume", "resume"]);
  // A person can still resume it by hand.
  const manual = await f.run(["resume", id, "--timeout", "1s"]);
  assert.equal(JSON.parse(manual.out).resumed, true, manual.out + manual.err);
});

test("resume: a user stop (cancel or /exit) beats recovery, even on a later wait (B12)", async (t) => {
  const f = fixture(t, resumableScript(), undefined, { perBlock: true });
  const cancelled = await launchConfirmed(f);
  await f.killHost();
  assert.equal((await f.run(["cancel", cancelled])).code, 0);
  const afterCancel = await f.run(["wait", cancelled, "--timeout", "5s"]);
  assert.equal(afterCancel.code, 11, afterCancel.out);
  assert.equal(JSON.parse(afterCancel.out)[0].status, "cancelled");
  assert.equal(hostEvents(f, cancelled).filter((event) => event.type === "host.started").length, 1);

  f.setScript(resumableScript());
  const exited = await launchConfirmed(f);
  f.typeInHost("/exit\n");
  const host = f.hostOf(f.ctx.store.get(exited).block_id!)!;
  if (host.exitCode === null && host.signalCode === null) await once(host, "exit");
  assert(existsSync(stopRecordPath(f.ctx.stateDir, exited)), "/exit records a deliberate stop");
  for (let i = 0; i < 2; i++) {
    const waited = await f.run(["wait", exited, "--timeout", "5s"]);
    assert.notEqual(waited.code, 0, waited.out);
    assert.notEqual(JSON.parse(waited.out)[0].status, "done");
  }
  assert.equal(hostEvents(f, exited).filter((event) => event.type === "host.started").length, 1);
  assert.deepEqual(JSON.parse((await f.run(["recover"])).out).filter((entry: { resumed: boolean }) => entry.resumed), []);
});

test("resume: wait from another parent never resumes its child; recover resumes by parent pane or parent identity (B13)", async (t) => {
  const f = fixture(t, resumableScript(), undefined, { perBlock: true });
  f.ctx.parentIdentity = "session-a";
  const id = await launchConfirmed(f);
  assert.equal(f.ctx.store.get(id).parent_identity, "session-a");
  await f.killHost();
  // Another parent: neither wait nor recover touches the job.
  f.ctx.parentBlock = "other-parent";
  f.ctx.parentIdentity = "session-b";
  const foreign = await f.run(["wait", id, "--timeout", "5s"]);
  assert.equal(foreign.code, 11, foreign.out + foreign.err);
  assert.equal(JSON.parse(foreign.out)[0].status, "exited");
  assert.deepEqual(JSON.parse((await f.run(["recover"])).out), []);
  assert.equal(hostEvents(f, id).filter((event) => event.type === "host.started").length, 1);
  // The same parent, back in a new pane: its identity matches, so recover resumes the job.
  f.ctx.parentBlock = "new-parent-pane";
  f.ctx.parentIdentity = "session-a";
  const recovered = await f.run(["recover"]);
  assert.equal(recovered.code, 0, recovered.err);
  assert.deepEqual(JSON.parse(recovered.out).map((entry: { id: string; action: string; resumed: boolean }) =>
    [entry.id, entry.action, entry.resumed]), [[id, "resume", true]]);
  const done = await f.run(["wait", id, "--timeout", "15s"]);
  assert.equal(done.code, 0, done.out + done.err);
  assert.deepEqual(JSON.parse(done.out).map((r: ObservedJob) => [r.status, r.turn]), [["done", 2]]);

  // The original parent pane also recovers its own child, with no identity at all.
  f.ctx.parentBlock = "parent";
  f.ctx.parentIdentity = "";
  f.setScript(resumableScript());
  const second = await launchConfirmed(f);
  await f.killHost();
  const byPane = JSON.parse((await f.run(["recover"])).out);
  assert.deepEqual(byPane.filter((entry: { resumed: boolean }) => entry.resumed).map((entry: { id: string }) => entry.id), [second]);
});

test("resume: a killed agy pane reports exited with pane_closed and manual guidance; rex-pack resume refuses", async (t) => {
  const f = fixture(t);
  const launched = await f.run(["launch", "-w", "agy", "-d", join(f.root, "work"), "-t", "test task", "--trust"]);
  assert.equal(launched.code, 0, launched.err);
  const { id } = JSON.parse(launched.out);
  f.rex.isAlive = false;
  const waited = await f.run(["wait", id, "--timeout", "5s"]);
  assert.equal(waited.code, 11, waited.out);
  const [row] = JSON.parse(waited.out);
  assert.deepEqual([row.status, row.interruption_reason], ["exited", "pane_closed"]);
  assert.match(row.detail, /agy --resume <id>/);
  assert.match(row.detail, /don't guess with --continue/);
  // The saved screen is linked only because it was captured.
  const screen = join(f.ctx.store.get(id).job_dir, "screen.txt");
  if (existsSync(screen)) assert(row.detail.includes(screen), row.detail);
  else assert.doesNotMatch(row.detail, /screen\.txt/);
  const refused = await f.run(["resume", id]);
  assert.equal(refused.code, 1, refused.out + refused.err);
  const out = JSON.parse(refused.out);
  assert.deepEqual([out.action, out.resumed], ["hold", false]);
  assert.match(out.reason, /agy --resume <id>/);
  assert.match(refused.err, /was not resumed/);

  // Rex unreachable: no screen is captured, so none is linked.
  const g = fixture(t);
  const other = JSON.parse((await g.run(["launch", "-w", "agy", "-d", join(g.root, "work"), "-t", "test task", "--trust"])).out).id;
  g.rex.screen = async () => { throw new Error("capture failed"); };
  g.rex.isAlive = false;
  const blind = JSON.parse((await g.run(["wait", other, "--timeout", "5s"])).out)[0];
  assert.equal(blind.interruption_reason, "pane_closed");
  assert.doesNotMatch(blind.detail, /screen\.txt/);
});

test("resume: the provider's history decides; a live turn is followed, a completed one settled, neither is sent again", async (t) => {
  const live = fixture(t, resumableScript({ inspectResult: { state: "running" }, attachTurn: { report: "attached" } }),
    undefined, { perBlock: true });
  const followed = await launchConfirmed(live);
  await live.killHost();
  const waited = await live.run(["wait", followed, "--timeout", "20s"]);
  assert.equal(waited.code, 0, waited.out + waited.err);
  assert.deepEqual(JSON.parse(waited.out).map((r: ObservedJob) => [r.status, r.turn, r.host_epoch]), [["done", 1, 2]]);
  assert.equal(hostEvents(live, followed).filter((event) => event.type === "turn.accepted").length, 1);
  assert.equal((await live.run(["result", followed, "--keep"])).out, "Model: fake-model\n\nattached");

  const finished = fixture(t, resumableScript({ inspectResult: { state: "completed" } }), undefined, { perBlock: true });
  const settled = await launchConfirmed(finished);
  await finished.killHost();
  const outcome = await finished.run(["wait", settled, "--timeout", "20s"]);
  // The provider finished the turn but no report was written: nothing to repeat, nothing sent.
  assert.deepEqual(JSON.parse(outcome.out).map((r: ObservedJob) => [r.status, r.turn]), [["no_result", 1]]);
  assert.equal(hostEvents(finished, settled).filter((event) => event.type === "turn.accepted").length, 1);
});

test("resume: a replacement signed in to another account or model refuses the session and holds the job (B5)", async (t) => {
  for (const swap of [{ resumeAccountFingerprint: "c".repeat(64) }, { resumeEffectiveModel: "other-model" }]) {
    const f = fixture(t, resumableScript(swap), undefined, { perBlock: true });
    const id = await launchConfirmed(f);
    await f.killHost();
    const waited = await f.run(["wait", id, "--timeout", "20s"]);
    assert.notEqual(waited.code, 0, waited.out + waited.err);
    const row = f.ctx.store.get(id);
    assert.equal(row.held_for_inspection, true, JSON.stringify(swap));
    assert.match(row.detail ?? "", /differs from the resumed session/);
    // Nothing was sent in the wrong context.
    assert.equal(hostEvents(f, id).filter((event) => event.type === "turn.accepted").length, 1);
  }
});

test("resume: refuses a job whose host is still running", async (t) => {
  const f = fixture(t, resumableScript(), undefined, { perBlock: true });
  const id = await launchConfirmed(f);
  const refused = await f.run(["resume", id]);
  assert.equal(refused.code, 1, refused.out + refused.err);
  assert.match(JSON.parse(refused.out).reason, /host is still running/);
  assert.equal(f.rex.opened.length, 1);
});

// --- PR 4 review fixes (P4-01 to P4-12) ---

const eventsFile = (f: ReturnType<typeof fixture>, id: string) => join(hostDirectory(f.ctx.stateDir, id), "events.jsonl");
const accepted = (f: ReturnType<typeof fixture>, id: string) =>
  hostEvents(f, id).flatMap((event) => event.type === "turn.accepted" ? [event.turn] : []);

test("P4-01: an approval left unanswered when the provider died holds the job; turn 2 is never sent", async (t) => {
  const f = fixture(t, resumableScript({
    turns: [{ requests: [command], waitForRequests: false, delayMs: 300, ending: "exited" }],
  }), undefined, { perBlock: true });
  const launched = await f.start("launch", "5s", "--approvals", "ask");
  assert.equal(launched.code, 0, launched.err);
  const { id } = JSON.parse(launched.out);
  await untilEvent(f, id, (event) => event.type === "session.exited");
  const events = hostEvents(f, id);
  const resolved = events.find((event) => event.type === "request.resolved");
  assert(resolved?.type === "request.resolved" && resolved.by === "death", JSON.stringify(resolved));
  assert.equal(events.some((event) => event.type === "request.delivered"), false);
  const waited = await f.run(["wait", id, "--timeout", "20s"]);
  assert.equal(waited.code, 11, waited.out + waited.err);
  const [row] = JSON.parse(waited.out);
  assert.equal(row.held_for_inspection, true, JSON.stringify(row));
  assert.match(row.detail, /undelivered approval\/question/);
  assert.deepEqual(accepted(f, id), [1]);
  assert.equal(f.rex.opened.length, 1, "no replacement host was opened");
});

test("P4-01: a request the dead host logged while resume checked its liveness is still seen, and holds the job", async (t) => {
  const f = fixture(t, resumableScript(), undefined, { perBlock: true });
  const id = await launchConfirmed(f);
  await f.killHost();
  // Stand in for a request the host logged right before it died, after resume first read the log.
  const original = HostTransport.prototype.live;
  let injected = false;
  HostTransport.prototype.live = async function (job) {
    if (!injected) {
      injected = true;
      const seq = (hostEvents(f, id).at(-1)?.seq ?? 0) + 1;
      const request = { ...command, nativeTurnId: null, id: "r7", turn: 1, seq };
      const frame = LogEvent.parse({ seq, at: new Date().toISOString(), type: "request.opened", request });
      appendFileSync(eventsFile(f, id), JSON.stringify(frame) + "\n");
    }
    return original.call(this, job);
  };
  t.after(() => { HostTransport.prototype.live = original; });
  const resumed = await f.run(["resume", id, "--timeout", "5s"]);
  assert(injected);
  assert.equal(resumed.code, 1, resumed.out + resumed.err);
  const out = JSON.parse(resumed.out);
  assert.deepEqual([out.action, out.resumed], ["hold", false]);
  assert.match(out.reason, /undelivered approval\/question/);
  assert.deepEqual(accepted(f, id), [1]);
});

/** A job row standing in for the parent worker whose pane (`block`) launched the fixture's jobs. */
function parentRow(f: ReturnType<typeof fixture>, block: string): Job {
  const parent = Job.parse({
    id: `parent-${randomUUID().slice(0, 8)}`, parent_block: "grandparent", block_id: block, provider: "codex", model: "m",
    label: "parent", workdir: join(f.root, "work"), job_dir: join(f.root, "parent-job"), status: "running", detail: null,
    created_at: new Date().toISOString(), sent_at: null, finished_at: null,
  });
  f.ctx.store.insert(parent);
  return parent;
}

test("P4-02: the parent is kept by job ID, so its stop is found after its pane changes, and wins over recovery", async (t) => {
  const f = fixture(t, resumableScript(), undefined, { perBlock: true });
  const parent = parentRow(f, "parent");
  const id = await launchConfirmed(f);
  assert.equal(f.ctx.store.get(id).parent_job_id, parent.id);
  const spec = HostSpec.parse(JSON.parse(readFileSync(join(hostDirectory(f.ctx.stateDir, id), "spec.json"), "utf8")));
  assert.equal(spec.parentJobId, parent.id);
  // The parent's pane is replaced (or cleaned up), then the parent is cancelled.
  f.ctx.store.update(parent.id, { block_id: "block:replacement" });
  writeStopIntent(f.ctx.stateDir, parent.id, { requestedAt: new Date().toISOString(), by: "cli_cancel" });
  await f.killHost();
  const waited = await f.run(["wait", id, "--timeout", "20s"]);
  assert.equal(waited.code, 11, waited.out + waited.err);
  assert.equal(f.rex.opened.length, 1, "no replacement host was opened");
  const refused = JSON.parse((await f.run(["resume", id])).out);
  assert.deepEqual([refused.action, refused.resumed], ["keep_stopped", false]);
  assert.deepEqual(accepted(f, id), [1]);
});

test("P4-02: a parent cancelled while the replacement pane opens stops the child before anything reaches the provider", async (t) => {
  const f = fixture(t, resumableScript(), undefined, { perBlock: true });
  const parent = parentRow(f, "parent");
  const id = await launchConfirmed(f);
  await f.killHost();
  // The parent is cancelled after the CLI's last parent check, inside the replacement's open call.
  const open = f.rex.open.bind(f.rex);
  f.rex.open = async (opts: OpenPane) => {
    writeStopIntent(f.ctx.stateDir, parent.id, { requestedAt: new Date().toISOString(), by: "cli_cancel" });
    return open(opts);
  };
  await f.run(["wait", id, "--timeout", "20s"]);
  await untilEvent(f, id, (event) => event.type === "turn.ended" && event.turn === 1 && event.status === "interrupted");
  const events = hostEvents(f, id);
  assert.equal(events.filter((event) => event.type === "host.started").length, 2);
  assert.deepEqual(accepted(f, id), [1], "the nudge was never accepted");
  assert.equal(events.filter((event) => event.type === "turn.dispatching").length, 1);
});

test("P4-03: a pane Rex says is gone, with a dead host and no recorded cause, is held for a manual resume", async (t) => {
  const f = fixture(t, resumableScript(), undefined, { perBlock: true });
  const id = await launchConfirmed(f);
  const block = f.ctx.store.get(id).block_id!;
  await f.killHost();
  // The pane vanished too (closed in the Rex UI, say): nothing recorded why.
  f.openBlocks.delete(block);
  const waited = await f.run(["wait", id, "--timeout", "20s"]);
  assert.equal(waited.code, 11, waited.out + waited.err);
  const [row] = JSON.parse(waited.out);
  assert.equal(row.held_for_inspection, true, JSON.stringify(row));
  assert.match(row.detail, /pane disappeared without confirmed crash evidence/);
  assert.equal(f.rex.opened.length, 1, "no replacement host was opened");
  assert.deepEqual(accepted(f, id), [1]);
  // A person may still resume it by hand.
  const manual = await f.run(["resume", id, "--timeout", "20s"]);
  assert.equal(manual.code, 0, manual.out + manual.err);
  assert.deepEqual([JSON.parse(manual.out).status, JSON.parse(manual.out).turn], ["done", 2]);
});

test("P4-07: native history with a non-retryable failure settles the turn failed; no nudge is sent", async (t) => {
  const signIn = { class: "sign_in", message: "signed out", code: "sign_in", retryable: false };
  const f = fixture(t, resumableScript({ inspectResult: { state: "failed", failure: signIn } }), undefined, { perBlock: true });
  const id = await launchConfirmed(f);
  await f.killHost();
  const waited = await f.run(["wait", id, "--timeout", "20s"]);
  assert.equal(waited.code, 11, waited.out + waited.err);
  const [row] = JSON.parse(waited.out);
  assert.deepEqual([row.status, row.turn, row.failure?.class], ["error", 1, "sign_in"]);
  assert.deepEqual(accepted(f, id), [1], "no nudge");
  // A retryable failure in the history is still nudged once.
  const g = fixture(t, resumableScript({ inspectResult: { state: "failed", failure: { ...signIn, class: "overloaded", retryable: true } } }),
    undefined, { perBlock: true });
  const other = await launchConfirmed(g);
  await g.killHost();
  assert.equal((await g.run(["wait", other, "--timeout", "20s"])).code, 0);
  assert.deepEqual(accepted(g, other), [1, 2]);
});

test("P4-09: recover reconciles a launch whose first turn the log accepted before the CLI recorded it", async (t) => {
  const f = fixture(t, resumableScript(), undefined, { perBlock: true });
  const id = await launchConfirmed(f);
  const first = hostEvents(f, id).find((event) => event.type === "turn.accepted");
  assert(first?.type === "turn.accepted");
  await f.killHost();
  // The launching CLI died after the host accepted the brief, before it saw the reply.
  f.ctx.store.update(id, {
    status: "launching", turn: null, command_id: null, sent_at: null, event_seq: 0, pending_command_id: first.commandId,
  });
  const entries = JSON.parse((await f.run(["recover"])).out);
  assert.deepEqual(entries.map((entry: { id: string; resumed: boolean }) => [entry.id, entry.resumed]), [[id, true]]);
  const done = JSON.parse((await f.run(["wait", id, "--timeout", "20s"])).out)[0];
  assert.deepEqual([done.status, done.turn, done.host_epoch], ["done", 2, 2]);
});

test("P4-10: two waiters on one crash both follow the single replacement to its result", async (t) => {
  const f = fixture(t, resumableScript(), undefined, { perBlock: true });
  const id = await launchConfirmed(f);
  await f.killHost();
  const [a, b] = await Promise.all([f.run(["wait", id, "--timeout", "20s"]), f.run(["wait", id, "--timeout", "20s"])]);
  for (const waited of [a, b]) {
    assert.equal(waited.code, 0, waited.out + waited.err);
    assert.deepEqual(JSON.parse(waited.out).map((row: ObservedJob) => [row.status, row.turn, row.host_epoch]), [["done", 2, 2]]);
  }
  assert.equal(JSON.parse(readFileSync(join(hostDirectory(f.ctx.stateDir, id), "auto-resumes.json"), "utf8")).length, 1);
  assert.equal(f.rex.opened.length, 2);
  assert.deepEqual(accepted(f, id), [1, 2]);
});

test("P4-10: one deadline covers a slow replacement's startup; the wait returns on time and a later wait finishes", async (t) => {
  const f = fixture(t, resumableScript(), undefined, { perBlock: true });
  const id = await launchConfirmed(f);
  // The replacement takes a while to open its provider.
  f.setScript(resumableScript({ openDelayMs: 3_000 }));
  await f.killHost();
  const started = Date.now();
  const quick = await f.run(["wait", id, "--timeout", "5ms"]);
  const elapsed = Date.now() - started;
  assert(elapsed < 2_000, `a 5 ms wait took ${elapsed} ms`);
  assert.equal(quick.code, 124, quick.out + quick.err);
  assert.equal(f.rex.opened.length, 2, "the takeover itself went ahead");
  const done = await f.run(["wait", id, "--timeout", "20s"]);
  assert.equal(done.code, 0, done.out + done.err);
  assert.deepEqual(JSON.parse(done.out).map((row: ObservedJob) => [row.status, row.turn]), [["done", 2]]);
  assert.equal(JSON.parse(readFileSync(join(hostDirectory(f.ctx.stateDir, id), "auto-resumes.json"), "utf8")).length, 1);

  // Manual resume: --timeout bounds startup and the wait together.
  const g = fixture(t, resumableScript(), undefined, { perBlock: true });
  const other = await launchConfirmed(g);
  g.setScript(resumableScript({ openDelayMs: 3_000 }));
  await g.killHost();
  const before = Date.now();
  const manual = await g.run(["resume", other, "--timeout", "200ms"]);
  assert(Date.now() - before < 2_000, `a 200 ms manual resume took ${Date.now() - before} ms`);
  assert.equal(manual.code, 124, manual.out + manual.err);
});

test("P4-10: a replacement that refuses the session settles the job held, so wait reports 11, not running", async (t) => {
  const f = fixture(t, resumableScript({ resumeEffectiveModel: "other-model" }), undefined, { perBlock: true });
  const id = await launchConfirmed(f);
  await f.killHost();
  const waited = await f.run(["wait", id, "--timeout", "20s"]);
  assert.equal(waited.code, 11, waited.out + waited.err);
  const [row] = JSON.parse(waited.out);
  assert.deepEqual([row.status, row.held_for_inspection], ["error", true]);
  const stored = f.ctx.store.get(id);
  assert.deepEqual([stored.status, stored.held_for_inspection], ["error", true]);
  assert.notEqual(stored.finished_at, null);
  // A later wait reports the same settled state.
  assert.equal((await f.run(["wait", id, "--timeout", "1s"])).code, 11);
});

// A message frame cut off mid-write, but with its LF: malformed JSON at the very end of the log.
const TORN_FRAME = '{"seq":999,"at":"2026-01-01T00:00:00.000Z","type":"message","nativeTurnId":"n","text":"cut of\n';

test("P4-11: a torn newline-terminated final frame does not block resume or recover", async (t) => {
  const f = fixture(t, resumableScript(), undefined, { perBlock: true });
  const id = await launchConfirmed(f);
  await f.killHost();
  appendFileSync(eventsFile(f, id), TORN_FRAME);
  const manual = await f.run(["resume", id, "--timeout", "20s"]);
  assert.equal(manual.code, 0, manual.out + manual.err);
  assert.deepEqual([JSON.parse(manual.out).status, JSON.parse(manual.out).turn], ["done", 2]);
  // The replacement repaired the tail: the whole log reads strictly again.
  assert.equal(readEvents(hostDirectory(f.ctx.stateDir, id)).some((event) => event.seq === 999), false);

  const g = fixture(t, resumableScript(), undefined, { perBlock: true });
  const other = await launchConfirmed(g);
  await g.killHost();
  appendFileSync(eventsFile(g, other), TORN_FRAME);
  const entries = JSON.parse((await g.run(["recover"])).out);
  assert.deepEqual(entries.map((entry: { id: string; resumed: boolean }) => [entry.id, entry.resumed]), [[other, true]]);
});

test("P4-12: an interrupted pane worker is held, so wait --close and cleanup --done keep its pane", async (t) => {
  const f = fixture(t);
  const launched = await f.run(["launch", "-w", "agy", "-d", join(f.root, "work"), "-t", "test task", "--trust"]);
  assert.equal(launched.code, 0, launched.err);
  const { id, block_id: block } = JSON.parse(launched.out);
  f.rex.isAlive = false;
  const waited = await f.run(["wait", id, "--timeout", "5s", "--close"]);
  assert.equal(waited.code, 11, waited.out);
  const [row] = JSON.parse(waited.out);
  assert.deepEqual([row.status, row.interruption_reason, row.held_for_inspection, row.block_id], ["exited", "pane_closed", true, block]);
  assert.equal(f.ctx.store.get(id).block_id, block);
  assert.equal(f.rex.calls.some((call) => call[0] === "close"), false);
  const cleaned = JSON.parse((await f.run(["cleanup", "--done", id])).out)[0];
  assert.equal(cleaned.pane, "none");
  assert.match(cleaned.reason ?? "", /held for inspection/);
  assert.equal(f.ctx.store.get(id).block_id, block);
});

test("P4-02: a parent stopped while its child waits out a usage limit stops the continuation before it reaches the provider", async (t) => {
  const f = fixture(t, limitedScript(1500), undefined, { perBlock: true });
  const parent = parentRow(f, "parent");
  const { id } = JSON.parse((await f.start("launch")).out);
  assert.equal((await f.run(["wait", id])).code, 12);
  writeStopIntent(f.ctx.stateDir, parent.id, { requestedAt: new Date().toISOString(), by: "cli_cancel" });
  await untilEvent(f, id, (event) => event.type === "turn.ended");
  const events = hostEvents(f, id);
  // The continuation may be accepted, but it is never dispatched, and turn 1 is the only dispatch.
  assert.deepEqual(events.filter((event) => event.type === "turn.dispatching").map((event) => event.type === "turn.dispatching" && event.turn), [1]);
  const ended = events.find((event) => event.type === "turn.ended");
  assert(ended?.type === "turn.ended" && ended.status === "interrupted", JSON.stringify(ended));
});
