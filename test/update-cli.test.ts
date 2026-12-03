import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { main, type PromptOptions, type UpdateCliDeps } from "../src/cli.ts";
import type { Config } from "../src/config.ts";
import {
  summarizeReport, type ExecuteOptions, type ExecutedUpdateReport, type PlanOptions, type RunnerDeps,
} from "../src/update/runner.ts";
import { UpdateError, type HostPlan, type HostReport, type TargetPlan, type UpdatePlan } from "../src/update/types.ts";

function target(id: string, extra: Partial<TargetPlan> = {}): TargetPlan {
  return {
    targetId: id, kind: id === "rex-server" ? "rex-server" : "cli", label: id, aliases: [], customWrapper: false,
    status: "planned", method: "native", reason: null, note: null, action: null, displayCommand: `${id} update`,
    currentVersion: "1.0.0", diskVersion: null, needsRestartConfirm: false, ...extra,
  };
}

function host(label: string, extra: Partial<HostPlan> = {}): HostPlan {
  return {
    hostLabel: label, selector: label === "local" ? null : label, hostId: `id-${label}`, endpoint: null,
    isLocal: label === "local", status: "ok", error: null, targets: [target("claude"), target("rex-server")], ...extra,
  };
}

function makePlan(hosts: HostPlan[] = [host("local")], dryRun = false): UpdatePlan {
  return { runId: "run-1", createdAt: "2026-12-01T00:00:00.000Z", dryRun, hosts };
}

function makeReport(plan: UpdatePlan, status: "updated" | "failed" | "skipped" = "updated", declined = false): ExecutedUpdateReport {
  const hosts: HostReport[] = plan.hosts.map((h) => ({
    hostLabel: h.hostLabel, hostId: h.hostId, endpoint: h.endpoint, isLocal: h.isLocal, status: h.status, error: h.error,
    results: h.targets.map((t) => ({
      targetId: t.targetId, label: t.label, status: declined ? "skipped" : status,
      reason: declined ? "user_declined" : null, method: t.method,
      note: status === "failed" ? "exit 1: boom" : null, beforeVersion: "1.0.0",
      afterVersion: status === "updated" ? "1.1.0" : null, diskVersion: null, displayCommand: t.displayCommand,
      exitCode: status === "failed" ? 1 : 0, durationMs: 1000,
      logPath: status === "failed" ? "/tmp/rex-pack/updates/run-1/claude.log" : null,
    })),
  }));
  const bad = hosts.some((h) => h.status !== "ok" || h.results.some((r) => r.status === "failed"));
  return {
    runId: plan.runId, startedAt: "2026-12-01T00:00:00.000Z", finishedAt: "2026-12-01T00:00:05.000Z", dryRun: false,
    exitCode: bad ? 1 : 0, hosts, logDir: "/tmp/rex-pack/updates/run-1", summary: summarizeReport({ hosts }),
  };
}

interface Harness {
  code: number;
  stdout: string;
  stderr: string;
  planCalls: PlanOptions[];
  execCalls: Array<{ opts: ExecuteOptions; deps: RunnerDeps }>;
  prompts: string[];
  promptOpts: Array<PromptOptions | undefined>;
}

interface RunOptions {
  plan?: UpdatePlan;
  report?: (plan: UpdatePlan, opts: ExecuteOptions, deps: RunnerDeps) => Promise<ExecutedUpdateReport>;
  planError?: Error;
  answers?: string[];
  /** Replaces the scripted prompt. */
  prompt?: UpdateCliDeps["prompt"];
  stdinIsTTY?: boolean;
  isTTY?: boolean;
  env?: NodeJS.ProcessEnv;
  config?: Config;
}

async function run(argv: string[], o: RunOptions = {}): Promise<Harness> {
  const h: Harness = { code: -1, stdout: "", stderr: "", planCalls: [], execCalls: [], prompts: [], promptOpts: [] };
  const answers = [...(o.answers ?? [])];
  const update: UpdateCliDeps = {
    stdinIsTTY: o.stdinIsTTY ?? true,
    now: () => 0,
    prompt: async (question, signal, opts) => {
      h.prompts.push(question);
      h.promptOpts.push(opts);
      if (o.prompt) return o.prompt(question, signal, opts);
      return answers.shift() ?? "";
    },
    planUpdates: async (opts) => {
      h.planCalls.push(opts);
      if (o.planError) throw o.planError;
      const p = o.plan ?? makePlan();
      opts.onEvent?.({ type: "discovery_start" });
      opts.onEvent?.({ type: "plan_ready", plan: p });
      return { ...p, dryRun: opts.dryRun ?? false };
    },
    executeUpdates: async (plan, opts, deps) => {
      h.execCalls.push({ opts, deps });
      if (o.report) return o.report(plan, opts, deps);
      const anyPlanned = plan.hosts.some((x) => x.targets.some((t) => t.status === "planned"));
      if (!opts.yes && anyPlanned) {
        const ok = deps.confirmPlan ? await deps.confirmPlan(plan) : false;
        if (!ok) return makeReport(plan, "skipped", true);
      }
      return makeReport(plan);
    },
  };
  h.code = await main(["update", ...argv], {
    stdout: { write: (c) => { h.stdout += String(c); return true; }, isTTY: o.isTTY ?? false, columns: 80, rows: 40 },
    stderr: { write: (c) => { h.stderr += String(c); return true; } },
    env: o.env ?? {},
    loadConfig: () => o.config ?? {},
    update,
  });
  return h;
}

test("update --dry-run shows the plan with commands and runs nothing", async () => {
  const h = await run(["--dry-run"], { stdinIsTTY: false });
  assert.equal(h.code, 0, h.stderr);
  assert.equal(h.execCalls.length, 0);
  assert.equal(h.planCalls[0]!.dryRun, true);
  assert.match(h.stdout, /\$ claude update/);
  assert.match(h.stdout, /Dry run: nothing was changed\./);
  assert.ok(!h.stdout.includes("\x1b"), "a pipe gets no escapes");
  assert.equal(h.prompts.length, 0);
});

test("update --dry-run --json prints the public plan and exits 1 when a host is unreachable", async () => {
  const ok = await run(["--dry-run", "--json"], { stdinIsTTY: false });
  assert.equal(ok.code, 0, ok.stderr);
  const parsed = JSON.parse(ok.stdout);
  assert.equal(parsed.runId, "run-1");
  assert.equal(parsed.hosts[0].targets[0].action, undefined, "internal actions are stripped");
  assert.equal(parsed.hosts[0].targets[0].displayCommand, "claude update");

  const down = makePlan([host("local"), host("old-box", { status: "unreachable", error: "timeout", targets: [] })]);
  const bad = await run(["--dry-run", "--json"], { plan: down, stdinIsTTY: false });
  assert.equal(bad.code, 1);
  assert.equal(JSON.parse(bad.stdout).hosts[1].status, "unreachable");
});

test("update passes --local, --hosts, --only, and --timeout to the planner", async () => {
  const local = await run(["--local", "--dry-run"]);
  assert.equal(local.code, 0, local.stderr);
  assert.equal(local.planCalls[0]!.localOnly, true);
  assert.equal(local.planCalls[0]!.timeoutMs, 180_000);

  const picked = await run(["--hosts", "afk,mini", "--hosts", "lab", "--only", "claude,codex", "--only", "rex-server", "--timeout", "10m", "--dry-run"]);
  assert.equal(picked.code, 0, picked.stderr);
  assert.deepEqual(picked.planCalls[0]!.hosts, ["afk,mini", "lab"]);
  assert.deepEqual(picked.planCalls[0]!.only, ["claude,codex", "rex-server"]);
  assert.equal(picked.planCalls[0]!.timeoutMs, 600_000);
  assert.ok(picked.planCalls[0]!.signal instanceof AbortSignal);
});

test("update --yes runs without prompting; --force-rex-restart is passed through", async () => {
  const h = await run(["--yes"], { stdinIsTTY: false });
  assert.equal(h.code, 0, h.stderr);
  assert.equal(h.prompts.length, 0);
  assert.equal(h.execCalls[0]!.opts.yes, true);
  assert.equal(h.execCalls[0]!.opts.forceRexRestart, false);
  assert.match(h.stdout, /1 updated|2 updated/);

  const forced = await run(["-y", "--force-rex-restart"], { stdinIsTTY: false });
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal(forced.execCalls[0]!.opts.forceRexRestart, true);
});

test("update --yes --json prints the public report and exits with its code", async () => {
  const h = await run(["--yes", "--json"], {
    stdinIsTTY: false, report: async (plan) => makeReport(plan, "failed"),
  });
  assert.equal(h.code, 1);
  const parsed = JSON.parse(h.stdout);
  assert.equal(parsed.exitCode, 1);
  assert.equal(parsed.hosts[0].results[0].status, "failed");
  assert.equal(parsed.logDir, undefined, "only the public report shape is printed");
});

test("update --no-color and --ascii write plain ASCII even on a TTY", async () => {
  for (const flag of ["--no-color", "--ascii"]) {
    const h = await run([flag, "--yes"], { isTTY: true, stdinIsTTY: true });
    assert.equal(h.code, 0, h.stderr);
    assert.ok(!h.stdout.includes("\x1b"), `${flag}: no escapes`);
    assert.match(h.stdout, /^[\x0a\x20-\x7e]*$/, `${flag}: ASCII only`);
    assert.match(h.stdout, /\[ok\]/);
  }
  const colored = await run(["--yes"], { isTTY: true, env: { TERM: "xterm-256color" } });
  assert.equal(colored.code, 0, colored.stderr);
  assert.ok(colored.stdout.includes("\x1b["), "a color TTY gets the live display");
});

for (const [name, argv, message] of [
  ["--local with --hosts", ["--local", "--hosts", "afk", "--yes"], /--local and --hosts/],
  ["--force-rex-restart without --yes", ["--force-rex-restart"], /--force-rex-restart requires --yes/],
  ["--json without --yes or --dry-run", ["--json"], /--json requires --yes or --dry-run/],
  ["empty --only", ["--only", "", "--yes"], /--only/],
  ["empty --hosts", ["--hosts", "", "--yes"], /--hosts/],
  ["blank --hosts entry", ["--hosts", "afk,,mini", "--yes"], /--hosts/],
  ["unknown --only target", ["--only", "nope", "--yes"], /unknown update target "nope"/],
  ["an unknown flag", ["--frobnicate"], /frobnicate/],
  ["a positional", ["extra", "--yes"], /./],
  ["a bad --timeout", ["--timeout", "soon", "--yes"], /--timeout must be between 5s and 30m/],
  ["a too-short --timeout", ["--timeout", "1s", "--yes"], /--timeout must be between 5s and 30m/],
  ["a too-long --timeout", ["--timeout", "2h", "--yes"], /--timeout must be between 5s and 30m/],
] as const) {
  test(`update rejects ${name} with exit 2`, async () => {
    const h = await run([...argv]);
    assert.equal(h.code, 2);
    assert.match(h.stderr, message);
    assert.equal(h.planCalls.length, 0);
  });
}

test("update without a TTY needs --yes or --dry-run", async () => {
  const h = await run([], { stdinIsTTY: false });
  assert.equal(h.code, 2);
  assert.match(h.stderr, /non-interactive mode requires --yes or --dry-run/);
  assert.equal(h.planCalls.length, 0);
});

test("update maps planner errors to their exit codes", async () => {
  const unknown = await run(["--hosts", "nope", "--yes"], { planError: new UpdateError("unknown host \"nope\"", 2) });
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /unknown host "nope"/);
  const broken = await run(["--yes"], { planError: new Error("rex hosts failed") });
  assert.equal(broken.code, 1);
  assert.match(broken.stderr, /rex hosts failed/);
});

test("update asks before running: yes runs, no changes nothing; both exit 0", async () => {
  const yes = await run([], { answers: ["y"] });
  assert.equal(yes.code, 0, yes.stderr);
  assert.deepEqual(yes.prompts, ["Proceed with updates? [y/N] "]);
  assert.equal(yes.execCalls[0]!.opts.yes, false);
  assert.match(yes.stdout, /1\.0\.0 -> 1\.1\.0/);
  assert.match(yes.stdout, /claude/, "the plan is shown before the prompt");

  const no = await run([], { answers: ["n"] });
  assert.equal(no.code, 0, no.stderr);
  assert.match(no.stdout, /No changes made\./);

  const blank = await run([], { answers: [""] });
  assert.equal(blank.code, 0);
  assert.match(blank.stdout, /No changes made\./, "the default answer is no");
});

test("update asks separately before restarting a busy Rex Server", async () => {
  let answer: boolean | undefined;
  const h = await run([], {
    answers: ["yes", "y"],
    report: async (plan, _opts, deps) => {
      assert.equal(await deps.confirmPlan!(plan), true);
      answer = await deps.confirmRexRestart!({
        hostLabel: "afk", hostId: "id-afk", activeSessions: 2, sessionStateUnknown: false, currentVersion: "0.1.0",
      });
      await deps.confirmRexRestart!({
        hostLabel: "mini", hostId: "id-mini", activeSessions: null, sessionStateUnknown: true, currentVersion: null,
      });
      return makeReport(plan);
    },
  });
  assert.equal(h.code, 0, h.stderr);
  assert.equal(answer, true);
  assert.deepEqual(h.prompts, [
    "Proceed with updates? [y/N] ",
    "Rex Server on afk has 2 active session(s). Restart Rex Server anyway? [y/N] ",
    "Rex Server on mini has unknown active session(s). Restart Rex Server anyway? [y/N] ",
  ]);
});

test("update exits 1 when a host or a target fails", async () => {
  const down = makePlan([host("local"), host("old-box", { status: "unreachable", error: "timeout", targets: [] })]);
  const hostFail = await run(["--yes"], { plan: down });
  assert.equal(hostFail.code, 1);
  assert.match(hostFail.stdout, /old-box/);

  const targetFail = await run(["--yes"], { report: async (plan) => makeReport(plan, "failed") });
  assert.equal(targetFail.code, 1);
  assert.match(targetFail.stdout, /Failures:/);
  assert.match(targetFail.stdout, /\/tmp\/rex-pack\/updates\/run-1\/claude\.log/);
});

test("update cleans up its signal handlers", async () => {
  const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  await run(["--yes"]);
  await run(["--dry-run"], { planError: new Error("boom") });
  assert.deepEqual([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")], before);
});

test("update returns 143 after SIGTERM", async () => {
  const h = await run(["--yes"], {
    report: async (plan, opts) => {
      const handler = process.listeners("SIGTERM").at(-1) as () => void;
      handler();
      assert.equal(opts.signal?.aborted, true);
      assert.equal(opts.signal?.reason, "SIGTERM");
      return { ...makeReport(plan), exitCode: 143 };
    },
  });
  assert.equal(h.code, 143);
});

test("update returns 130 when SIGINT interrupts planning", async () => {
  const interrupted = await main(["update", "--dry-run"], {
    stdout: { write: () => true },
    stderr: { write: () => true },
    env: {},
    loadConfig: () => ({}),
    update: {
      stdinIsTTY: false,
      planUpdates: async (opts) => {
        const handler = process.listeners("SIGINT").at(-1) as () => void;
        handler();
        opts.signal?.throwIfAborted();
        return makePlan();
      },
    },
  });
  assert.equal(interrupted, 130);
});

test("help lists the update command", async () => {
  let out = "";
  assert.equal(await main(["help"], { stdout: { write: (c) => { out += String(c); return true; } } }), 0);
  assert.match(out, /rex-pack update \[--local \| --hosts LIST\]/);
  assert.match(out, /--force-rex-restart/);
});

// ---------------------------------------------------------------------------------------------------
// Round 1 review regressions

test("#23: dry run text and JSON both exit 1 for a failed target, a discovery error, or cleanup leftovers", async () => {
  const failedTarget = makePlan([host("local", {
    targets: [target("claude", { status: "failed", reason: "probe_error", note: "probe failed: boom", displayCommand: null })],
  })]);
  const discovery: UpdatePlan = { ...makePlan(), discoveryError: "Could not list Rex hosts (exit 1); the fleet is incomplete" };
  const leftovers: UpdatePlan = { ...makePlan(), cleanupWarnings: ["could not confirm cleanup on afk"] };
  for (const [name, plan] of [["failed target", failedTarget], ["discovery error", discovery], ["cleanup", leftovers]] as const) {
    for (const argv of [["--dry-run"], ["--dry-run", "--json"]]) {
      const h = await run(argv, { plan, stdinIsTTY: false });
      assert.equal(h.code, 1, `${name} ${argv.join(" ")}`);
    }
  }
  const text = await run(["--dry-run"], { plan: discovery, stdinIsTTY: false });
  assert.match(text.stdout, /Fleet incomplete: Could not list Rex hosts/);
  const json = await run(["--dry-run", "--json"], { plan: discovery, stdinIsTTY: false });
  assert.equal(JSON.parse(json.stdout).discoveryError, discovery.discoveryError);
  const clean = await run(["--dry-run", "--json"], { stdinIsTTY: false });
  assert.equal(clean.code, 0);
});

test("#12: CLI errors and the restart prompt never echo endpoint credentials or query secrets", async () => {
  const leaky = "https://jesse:hunter2@afk.example.ts.net/?token=qwerty123456";
  const unknown = await run(["--hosts", "afk", "--yes"], { planError: new UpdateError(`unknown host "${leaky}"`, 2) });
  assert.equal(unknown.code, 2);
  assert.ok(!unknown.stderr.includes("hunter2"), unknown.stderr);
  assert.ok(!unknown.stderr.includes("qwerty123456"), unknown.stderr);
  assert.match(unknown.stderr, /afk\.example\.ts\.net/);

  const broken = await run(["--yes"], { planError: new Error(`dial ${leaky} failed\x1b[31m`) });
  assert.equal(broken.code, 1);
  assert.ok(!broken.stderr.includes("hunter2") && !broken.stderr.includes("qwerty123456") && !broken.stderr.includes("\x1b"));

  const prompted = await run([], {
    answers: ["y", "n"],
    report: async (plan, _opts, deps) => {
      await deps.confirmPlan!(plan);
      await deps.confirmRexRestart!({
        hostLabel: leaky, hostId: "id-afk", activeSessions: 1, sessionStateUnknown: false, currentVersion: "0.1.0",
      });
      return makeReport(plan);
    },
  });
  const question = prompted.prompts[1]!;
  assert.ok(!question.includes("hunter2") && !question.includes("qwerty123456"), question);
  assert.match(question, /Rex Server on https:\/\/afk\.example\.ts\.net has 1 active session\(s\)/);
});

test("#24: Ctrl-C at the confirmation prompt cancels the run with exit 130, not 'No changes made'", async () => {
  const h = await run(["--no-color"], {
    isTTY: true,
    prompt: async (_question, signal, opts) => {
      opts!.onInterrupt();
      assert.equal(signal.aborted, true);
      throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
    },
  });
  assert.equal(h.code, 130);
  assert.ok(!h.stdout.includes("No changes made"), h.stdout);
  assert.equal(h.promptOpts[0]!.plain, true, "--no-color asks for plain line I/O");
  assert.ok(!h.stdout.includes("\x1b") && !h.stderr.includes("\x1b"));

  const colored = await run([], { isTTY: true, env: { TERM: "xterm-256color" }, answers: ["n"] });
  assert.equal(colored.promptOpts[0]!.plain, false);
  assert.equal(colored.code, 0);
  for (const flag of ["--ascii", "--no-color"]) {
    const plain = await run([flag], { isTTY: true, env: { TERM: "xterm-256color" }, answers: ["n"] });
    assert.equal(plain.promptOpts[0]!.plain, true, flag);
  }
});

// A real pseudo-terminal: the real prompt, real executeUpdates, and keystrokes through the tty driver.
const PTY_DRIVER = String.raw`
import json, os, pty, select, sys, time
argv = json.loads(sys.argv[1]); env = json.loads(sys.argv[2]); keys = sys.argv[3].encode("latin-1")
pid, fd = pty.fork()
if pid == 0:
    os.execvpe(argv[0], argv, env)
buf = b""; sent = False; deadline = time.time() + 30
while True:
    r, _, _ = select.select([fd], [], [], 0.1)
    if r:
        try:
            data = os.read(fd, 4096)
        except OSError:
            break
        if not data:
            break
        buf += data
    if not sent and b"Proceed with updates?" in buf:
        time.sleep(0.3); os.write(fd, keys); sent = True
    if time.time() > deadline:
        os.kill(pid, 9); break
_, status = os.waitpid(pid, 0)
print(json.dumps({"code": os.waitstatus_to_exitcode(status), "out": buf.decode("latin-1"), "sent": sent}))
`;

const PTY_CHILD = (cliUrl: string): string => `
import { main } from ${JSON.stringify(cliUrl)};
const target = { targetId: "claude", kind: "cli", label: "claude", aliases: [], customWrapper: false, status: "planned",
  method: "native", reason: null, note: null, action: null, displayCommand: "claude update", currentVersion: "1.0.0",
  diskVersion: null, needsRestartConfirm: false };
const plan = { runId: "run-pty", createdAt: "2026-12-01T00:00:00.000Z", dryRun: false, hosts: [{ hostLabel: "local",
  selector: null, hostId: "id-local", endpoint: null, isLocal: true, status: "ok", error: null, targets: [target] }] };
process.exitCode = await main(["update", ...JSON.parse(process.env.RP_PTY_ARGS)], {
  env: { TERM: process.env.TERM }, loadConfig: () => ({}), update: { planUpdates: async () => plan },
});
`;

function ptyRun(args: string[], keys: string, term: string): { code: number; out: string; sent: boolean } | null {
  const python = spawnSync("python3", ["-c", "import pty"], { encoding: "utf8" });
  if (python.status !== 0) return null;
  const cliUrl = new URL("../src/cli.ts", import.meta.url).href;
  const argv = [process.execPath, "--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", PTY_CHILD(cliUrl)];
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TERM: term, RP_PTY_ARGS: JSON.stringify(args) };
  const r = spawnSync("python3", ["-I", "-c", PTY_DRIVER, JSON.stringify(argv), JSON.stringify(env), keys], {
    encoding: "utf8", timeout: 60_000, cwd: fileURLToPath(new URL("..", import.meta.url)),
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as { code: number; out: string; sent: boolean };
}

test("#24: in a real PTY, Ctrl-C at the prompt exits 130 and --no-color writes no escapes", { skip: process.platform === "win32" }, (t) => {
  const plain = ptyRun(["--no-color"], "\x03", "xterm-256color");
  if (plain === null) return t.skip("python3 pty is not available");
  assert.ok(plain.sent, plain.out);
  assert.equal(plain.code, 130, plain.out);
  assert.ok(!plain.out.includes("No changes made"), plain.out);
  assert.ok(!plain.out.includes("\x1b"), `no ESC under --no-color: ${JSON.stringify(plain.out)}`);

  const declined = ptyRun(["--no-color"], "n\r", "xterm-256color")!;
  assert.equal(declined.code, 0, declined.out);
  assert.match(declined.out, /No changes made\./);
  assert.ok(!declined.out.includes("\x1b"), `no ESC when declining under --no-color: ${JSON.stringify(declined.out)}`);

  const ascii = ptyRun(["--ascii"], "\x03", "xterm-256color")!;
  assert.equal(ascii.code, 130, ascii.out);
  assert.ok(!ascii.out.includes("\x1b"));

  // Color mode: readline owns the terminal and reads Ctrl-C itself.
  const colored = ptyRun([], "\x03", "xterm-256color")!;
  assert.ok(colored.sent, colored.out);
  assert.equal(colored.code, 130, colored.out);
  assert.ok(!colored.out.includes("No changes made"), colored.out);
});

test("update passes --force to both planner and executor (works with --dry-run and without --yes)", async () => {
  const r = await run(["--force", "--yes"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.planCalls[0]?.force, true);
  assert.equal(r.execCalls[0]?.opts.force, true);

  const dry = await run(["--force", "--dry-run"]);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(dry.planCalls[0]?.force, true);
  assert.equal(dry.execCalls.length, 0);
});
