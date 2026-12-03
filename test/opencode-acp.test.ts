import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Decision, PolicyDecision, RequestDraft, SessionEvent } from "../src/host/session.ts";
import { providers } from "../src/providers/index.ts";

const fixture = fileURLToPath(new URL("fake-acp.ts", import.meta.url));
const OPENCODE_MODEL = "deepseek/deepseek-v4-pro";
const OPENCODE_EFFORT = "high";
type TurnEnd = Extract<SessionEvent, { type: "turn.ended" }>;

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The provider factory chooses the real OpenCode arguments, so the fake is a small executable
 * that asserts it received exactly `acp` and then runs the protocol fixture.
 */
function fakeCommand(root: string, mode: string, report: string, jobDir: string): string {
  const command = join(root, "opencode-fake");
  writeFileSync(command, [
    "#!/bin/sh",
    '[ "$#" -eq 1 ] || exit 64',
    '[ "$1" = "acp" ] || exit 64',
    `exec ${quote(process.execPath)} ${quote(fixture)} ${quote(mode)} ${quote(report)} opencode ${quote(jobDir)}`,
    "",
  ].join("\n"), { mode: 0o755 });
  return command;
}

function setup(t: TestContext, mode: string,
  decide: (request: RequestDraft, signal: AbortSignal) => Promise<Decision> = async () => ({ kind: "deny" })) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "rex-pack-opencode-acp-"));
  const workdir = join(root, "workspace");
  const jobDir = join(root, "job");
  mkdirSync(workdir);
  mkdirSync(jobDir);
  const report = join(jobDir, "result.md");
  const other = join(workdir, "other.md");
  const events: SessionEvent[] = [];
  const requests: RequestDraft[] = [];
  const policy: PolicyDecision[] = [];
  let endTurn: (event: TurnEnd) => void;
  const spec = {
    version: 1, jobId: "opencode-acp-job", stateDir: root, hostDir: root, jobDir, workdir,
    provider: "opencode", command: fakeCommand(root, mode, report, jobDir),
    model: OPENCODE_MODEL, effort: OPENCODE_EFFORT, approvals: "auto",
    trust: { folder: true, hooks: false, reason: "opencode ACP fixture" },
    configHome: root, configDirEnv: null, cliDecisions: false,
    retry: { usageLimits: true, afterInterruption: true },
  };
  const hooks: ConstructorParameters<typeof providers.opencode.create>[1] = {
    emit(event) {
      events.push(event);
      if (event.type === "turn.ended") endTurn(event);
    },
    async request(draft, signal) {
      requests.push(draft);
      return decide(draft, signal);
    },
    policyDecision(event) { policy.push(event); },
  };
  const provider = providers.opencode;
  assert.ok(provider, "the opencode structured provider is registered");
  const session = provider.create(spec, hooks);
  t.after(async () => {
    await session.close();
    rmSync(root, { recursive: true, force: true });
  });
  async function start(turn: number, text: string) {
    const end = new Promise<TurnEnd>((resolve) => { endTurn = resolve; });
    const started = await session.startTurn(turn, text, `command-${turn}`);
    return { ...started, end };
  }
  return { session, events, requests, policy, workdir, jobDir, report, other, start };
}

test("OpenCode ACP selects model then effort and negotiates only the job directory", { timeout: 6000 }, async (t) => {
  const { session, workdir, jobDir } = setup(t, "opencode-config");
  const open = await session.open();
  assert.equal(open.model, OPENCODE_MODEL);
  assert.equal(open.effective.reasoningEffort, OPENCODE_EFFORT);
  assert.equal(open.effective.protocolVersion, 1);
  assert.equal(open.effective.cwd, workdir);
  assert.equal(open.nativeSessionId, "ses_opencode_fixture");
  assert.equal(open.account, null);
  assert.equal(session.capabilities.modelList, "authoritative");

  // The fixture asserts the exact session/new payload. Keeping this assertion here documents the
  // user-visible contract: cwd stays the workdir and the job directory is the sole extra root.
  assert.notEqual(workdir, jobDir);
});

test("OpenCode ACP omits additionalDirectories when the agent does not advertise them", { timeout: 6000 }, async (t) => {
  const { session } = setup(t, "opencode-no-add-dir");
  const open = await session.open();
  assert.equal(open.model, OPENCODE_MODEL);
  assert.equal(open.effective.reasoningEffort, OPENCODE_EFFORT);
});

test("OpenCode authentication is unverified because authenticate does not prove provider credentials", { timeout: 6000 }, async (t) => {
  const check = setup(t, "opencode-auth");
  assert.equal(await check.session.checkAuth(), "unverified");

  const prompt = setup(t, "opencode-auth");
  await prompt.session.open();
  const turn = await prompt.start(1, "auth");
  const ended = await turn.end;
  assert.equal(ended.status, "failed");
  assert.equal(ended.failure?.class, "sign_in");
  assert.match(ended.failure?.message ?? "", /opencode auth login/);
});

test("OpenCode ACP keeps the sign-in hint when set_config_option fails", { timeout: 6000 }, async (t) => {
  const { session } = setup(t, "opencode-config-auth");
  await assert.rejects(session.open(), (error: { class?: string; message?: string }) =>
    error.class === "sign_in" && /opencode auth login/.test(error.message ?? ""));
});

test("OpenCode ACP treats only explicit API-key failures as sign_in", { timeout: 6000 }, async (t) => {
  const invalid = setup(t, "opencode-invalid-key");
  await invalid.session.open();
  const invalidTurn = await invalid.start(1, "invalid key");
  const invalidEnd = await invalidTurn.end;
  assert.equal(invalidEnd.status, "failed");
  assert.equal(invalidEnd.failure?.class, "provider");
  assert.match(invalidEnd.failure?.message ?? "", /invalid key/);

  const missing = setup(t, "opencode-api-key");
  await missing.session.open();
  const missingTurn = await missing.start(1, "missing key");
  const missingEnd = await missingTurn.end;
  assert.equal(missingEnd.status, "failed");
  assert.equal(missingEnd.failure?.class, "sign_in");
  assert.match(missingEnd.failure?.message ?? "", /opencode auth login/);
});

test("OpenCode ACP auto-approves only the canonical single report edit while command and multi-file writes ask", { timeout: 6000 }, async (t) => {
  const f = setup(t, "opencode-permissions", async (request) => ({
    kind: request.kind === "command" ? "approve" : "deny",
  }));
  await f.session.open();
  const turn = await f.start(1, "permissions");
  assert.deepEqual(await turn.end, { type: "turn.ended", nativeTurnId: turn.nativeTurnId, status: "completed" });

  assert.equal(readFileSync(f.report, "utf8"), "report body\n");
  assert.match(readFileSync(join(f.jobDir, "approvals.log"), "utf8"), /approved write .*result\.md" by:policy/);
  assert.deepEqual(f.policy, [{
    nativeId: "101", nativeTurnId: turn.nativeTurnId, method: "session/request_permission", outcome: "approve",
  }]);
  const reportTool = f.events.filter((e): e is Extract<SessionEvent, { type: "tool" }> =>
    e.type === "tool" && e.id === "call-report");
  assert.deepEqual(reportTool.map(({ status, kind }) => ({ status, kind })), [
    { status: "started", kind: "edit" }, { status: "completed", kind: "edit" },
  ]);

  // The report write is policy-approved. A different file, a multi-file edit and a shell command
  // each go to the caller; the one-shot reject wins for the edits and approve for the command.
  assert.deepEqual(f.requests.slice(0, 3).map(({ nativeId, kind, paths, command, cwd }) => ({ nativeId, kind, paths, command, cwd })), [
    { nativeId: "102", kind: "file_change", paths: [f.other], command: undefined, cwd: undefined },
    { nativeId: "103", kind: "file_change", paths: [f.report, f.other], command: undefined, cwd: undefined },
    { nativeId: "104", kind: "command", paths: undefined, command: "touch approved.txt", cwd: f.workdir },
  ]);
  // A custom edit to the report path, then a built-in write whose diff touches another path.
  assert.deepEqual(f.requests.slice(3).map(({ nativeId, kind }) => ({ nativeId, kind })), [
    { nativeId: "105", kind: "file_change" },
    { nativeId: "106", kind: "file_change" },
  ]);
  assert.equal(readFileSync(join(f.workdir, "approved.txt"), "utf8"), "approved\n");
  assert.equal(f.policy.length, 1);
});

test("OpenCode report auto-approval refuses noncanonical paths, symlinks, hard links and audit failures", { timeout: 6000 }, async (t) => {
  const cases = ["opencode-report-noncanonical", "opencode-report-symlink", "opencode-report-hardlink", "opencode-report-audit-failure"];
  for (const mode of cases) {
    const f = setup(t, mode);
    await f.session.open();
    const turn = await f.start(1, "negative");
    assert.deepEqual(await turn.end, { type: "turn.ended", nativeTurnId: turn.nativeTurnId, status: "completed" }, mode);
    assert.deepEqual(f.requests.map(({ nativeId, kind }) => ({ nativeId, kind })), [
      { nativeId: "301", kind: "file_change" },
    ], mode);
    assert.deepEqual(f.policy, [], mode);
  }
});

