import assert from "node:assert/strict";
import { linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const mode = process.argv[2];
const report = process.argv[3];
const provider = process.argv[4] ?? "grok";
const jobDir = process.argv[5];
const opencode = provider === "opencode";
const fixture = JSON.parse(readFileSync(
  new URL(opencode ? "fixtures/opencode-acp.json" : "fixtures/grok-acp.json", import.meta.url),
  "utf8",
));
const initializeResult = structuredClone(fixture.initialize);
if (opencode && mode === "opencode-no-add-dir") {
  delete initializeResult.agentCapabilities.sessionCapabilities.additionalDirectories;
}
const sessionId = fixture.session.sessionId;
const opencodeModel = "deepseek/deepseek-v4-pro";
const opencodeEffort = "high";
let stage = "initialize";
let promptId: number;
let previousId: number;
let step = 0;
let cancelling = false;

function send(frame: object): void {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
}

function finish(stopReason = "end_turn"): void {
  send({ id: promptId, result: { stopReason } });
  previousId = promptId;
}

function chunk(text: string, session = sessionId): void {
  send({
    method: "session/update",
    params: { sessionId: session, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
  });
}

function permission(requestId: number, path?: string, command?: string, bare = false): void {
  send({ id: requestId, method: "session/request_permission", params: {
    sessionId,
    // Some agents send only the call ID and leave the details to earlier updates.
    toolCall: bare ? { toolCallId: "call-1" } : {
      toolCallId: "call-1", title: path ? "Write report" : "Run date",
      kind: path ? "edit" : "execute",
      rawInput: path ? { variant: "Write", file_path: path } : { variant: "Bash", command: command ?? "date" },
      ...(path ? { locations: [{ path }] } : {}),
    },
    options: [
      { kind: "allow_always", optionId: "standing-yes" },
      { kind: "reject_always", optionId: "standing-no" },
      { kind: "allow_once", optionId: "one-yes" },
      { kind: "reject_once", optionId: "one-no" },
    ],
  } });
}

function opencodeUpdate(update: object): void {
  send({ method: "session/update", params: { sessionId, update } });
}

function opencodePermission(requestId: number, toolCall: object): void {
  send({ id: requestId, method: "session/request_permission", params: {
    sessionId,
    toolCall,
    // OpenCode 2.4.3 sends one-shot and standing choices; Rex may only use the one-shot pair.
    options: [
      { kind: "allow_always", optionId: "always" },
      { kind: "reject_always", optionId: "reject-always" },
      { kind: "allow_once", optionId: "once" },
      { kind: "reject_once", optionId: "reject" },
    ],
  } });
}

function opencodeEdit(callId: string, path: string, status: string, rawInput: object = {}): void {
  opencodeUpdate({
    sessionUpdate: status === "pending" ? "tool_call" : "tool_call_update",
    toolCallId: callId,
    name: "write",
    title: "write",
    kind: "edit",
    status,
    locations: status === "pending" ? [] : [{ path }],
    rawInput: status === "pending" ? {} : rawInput,
  });
}

for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  const { id, method, params, result, error } = frame;
  assert.equal(frame.jsonrpc, "2.0");
  switch (method) {
    case "initialize":
      assert.equal(stage, "initialize");
      assert.deepEqual(params.clientCapabilities, {});
      assert.equal(params.protocolVersion, 1);
      stage = opencode ? "session/new" : "authenticate";
      send({ id, result: opencode ? initializeResult : fixture.initialize });
      break;
    case "authenticate":
      // OpenCode advertises opencode-login, but a successful authenticate call does not prove
      // provider credentials. Rex must leave it out of the cached-auth path.
      if (opencode) assert.fail("OpenCode must not be authenticated as a cached method");
      assert.equal(stage, "authenticate");
      assert.deepEqual(params, { methodId: "cached_token" });
      stage = "session/new";
      if (mode === "signed-out") send({ id, error: { code: -32000, message: "Authentication required" } });
      else send({ id, result: {} });
      break;
    case "session/new":
      assert.equal(stage, "session/new");
      if (opencode) {
        assert.deepEqual(params, {
          cwd: process.cwd(), mcpServers: [],
          ...(mode === "opencode-no-add-dir" ? {} : { additionalDirectories: [jobDir] }),
        });
        stage = "ready";
        opencodeUpdate({ sessionUpdate: "available_commands_update", availableCommands: [] });
        send({ id, result: fixture.session });
      } else {
        assert.deepEqual(params, {
          cwd: process.cwd(), mcpServers: [],
        });
        stage = "ready";
        send({ method: "_x.ai/session/setup", params: { phase: "fixture" } });
        send({ id, result: fixture.session });
      }
      break;
    case "session/set_config_option": {
      assert.equal(stage, "ready");
      if (opencode && mode === "opencode-config-auth") {
        send({ id, error: { code: -32000, message: "Authentication required" } });
        break;
      }
      if (opencode) {
        assert.deepEqual(params, step === 0
          ? { sessionId, configId: "model", value: opencodeModel }
          : { sessionId, configId: "effort", value: opencodeEffort });
        step++;
        fixture.session.configOptions.find((option: { id: string }) => option.id === params.configId).currentValue = params.value;
        send({ id, result: { configOptions: fixture.session.configOptions } });
        break;
      }
      assert.deepEqual(params, step === 0
        ? { sessionId, configId: "model", value: "grok-4.6" }
        : { sessionId, configId: "reasoning_effort", value: "low" });
      step++;
      fixture.session.configOptions.find((option: { id: string }) => option.id === params.configId).currentValue = params.value;
      send({ id, result: { configOptions: fixture.session.configOptions } });
      break;
    }
    case "session/prompt": {
      assert.equal(stage, "ready");
      assert.equal(params.sessionId, sessionId);
      const [{ type, text }] = params.prompt;
      assert.equal(type, "text");
      promptId = id;
      if (opencode) {
        const other = join(process.cwd(), "other.md");
        if (mode === "opencode-auth") {
          send({ id, error: { code: -32000, message: "Authentication required" } });
        } else if (mode === "opencode-invalid-key") {
          send({ id, error: { code: -32603, message: 'invalid key "provider" in config' } });
        } else if (mode === "opencode-api-key") {
          send({ id, error: { code: -32603, message: "No API key provided" } });
        } else if (mode === "opencode-permissions" && text === "permissions") {
          opencodeEdit("call-report", report, "pending");
          opencodePermission(101, {
            toolCallId: "call-report", name: "write", title: "write", kind: "edit",
            locations: [{ path: report }],
            rawInput: { path: report, content: "report body\n" },
            content: [{ type: "diff", path: report, diff: "@@ -1 +1 @@\n-a\n+b\n" }],
          });
        } else if (mode.startsWith("opencode-report-") && text === "negative") {
          const target = mode === "opencode-report-noncanonical" ? `${jobDir}/../job/result.md` : report;
          if (mode === "opencode-report-symlink") {
            // Put the symlink at the canonical report name; a differently named link would only
            // exercise the name check, not the canonical-path check.
            writeFileSync(join(jobDir, "decoy.md"), "decoy\n");
            symlinkSync(join(jobDir, "decoy.md"), target);
          }
          if (mode === "opencode-report-hardlink") {
            writeFileSync(report, "already written\n");
            linkSync(report, join(jobDir, "report-hardlink.md"));
          }
          if (mode === "opencode-report-audit-failure") mkdirSync(join(jobDir, "approvals.log"));
          opencodeEdit("call-negative", target, "pending");
          opencodePermission(301, {
            toolCallId: "call-negative", name: "write", title: "write", kind: "edit",
            locations: [{ path: target }], rawInput: { path: target, content: "no\n" },
          });
        } else {
          assert.fail(`Unexpected OpenCode prompt (${mode}): ${text}`);
        }
        break;
      }
      if (mode === "exit") process.exit(19);
      if (mode === "config") assert.equal(step, 2);
      if (text === "permissions") {
        chunk("hello ");
        chunk("ignore", "different-session");
        send({ id: 99, method: "_x.ai/unknown", params: {} });
      } else if (text === "auth_required") {
        send({ id, error: { code: -32603, message: "auth_required" } });
      } else if (text === "invalid-key") {
        // A config or data key is not an API credential.
        send({ id, error: { code: -32603, message: 'invalid key "provider" in config' } });
      } else if (text === "api-key") {
        send({ id, error: { code: -32603, message: "No API key provided" } });
      } else if (text === "second") {
        send({ id: previousId, result: { stopReason: "refusal" } });
        chunk("second");
        finish();
      } else if (text === "cancel") {
        permission(104);
      } else if (text === "tools") {
        const update = (payload: object) => send({ method: "session/update", params: { sessionId, update: payload } });
        update({
          sessionUpdate: "tool_call", toolCallId: "t-test", title: "Run pytest", kind: "execute", status: "pending",
          rawInput: { command: "pytest -q --token PRIVATE_MARKER" },
        });
        update({
          sessionUpdate: "tool_call_update", toolCallId: "t-test", status: "in_progress",
          progress: { current: 1, total: 2, label: "testing" },
        });
        update({
          sessionUpdate: "tool_call_update", toolCallId: "t-test", status: "completed",
          rawOutput: { exitCode: 1, durationMs: 310, stdout: "=== 1 failed, 2 passed in 0.31s ===\n" },
        });
        update({
          sessionUpdate: "tool_call", toolCallId: "t-edit", title: "Edit src/a.ts", kind: "edit", status: "in_progress",
          locations: [{ path: "src/a.ts" }],
        });
        update({
          sessionUpdate: "tool_call_update", toolCallId: "t-edit", status: "completed",
          content: [{ type: "diff", path: "src/a.ts", diff: "@@ -1,1 +1,2 @@\n a\n+b\n" }],
        });
        update({
          sessionUpdate: "tool_call", toolCallId: "t-move", title: "Move file", kind: "move", status: "completed",
          locations: [{ path: "/related" }, { path: "/old" }, { path: "/new" }],
        });
        update({
          sessionUpdate: "tool_call", toolCallId: "t-fetch", title: "Fetch docs", kind: "fetch", status: "completed",
          rawInput: { url: "https://user:pass@example.test:8443/PRIVATE_MARKER?k=v" },
        });
        update({
          sessionUpdate: "tool_call", toolCallId: "t-bad", title: "Malformed tool", kind: "execute", status: "completed",
          rawInput: { command: "custom-tool PRIVATE_MARKER" },
          rawOutput: { exitCode: 9007199254740992, durationMs: -5 },
          content: "not-an-array",
          progress: "bad-progress",
        });
        finish();
      } else if (mode === "stop-reason") finish(text);
      else assert.fail(`Unexpected prompt: ${text}`);
      break;
    }
    case "session/cancel":
      assert.equal(id, undefined);
      assert.deepEqual(params, { sessionId });
      cancelling = true;
      break;
    case undefined:
      if (opencode) {
        const other = join(process.cwd(), "other.md");
        if (id === 101) {
          // The canonical report write is approved by policy, before a person is asked.
          assert.deepEqual(result, { outcome: { outcome: "selected", optionId: "once" } });
          writeFileSync(report, "report body\n");
          opencodeEdit("call-report", report, "completed", { path: report, content: "report body\n" });
          opencodeEdit("call-other", other, "pending");
          opencodePermission(102, {
            toolCallId: "call-other", name: "write", title: "write", kind: "edit",
            locations: [{ path: other }], rawInput: { path: other, content: "no\n" },
          });
        } else if (id === 102) {
          assert.deepEqual(result, { outcome: { outcome: "selected", optionId: "reject" } });
          opencodeUpdate({ sessionUpdate: "tool_call_update", toolCallId: "call-other", status: "failed" });
          opencodeUpdate({
            sessionUpdate: "tool_call", toolCallId: "call-multi", name: "write", title: "write",
            kind: "edit", status: "pending", locations: [], rawInput: {},
          });
          opencodePermission(103, {
            toolCallId: "call-multi", name: "write", title: "write", kind: "edit",
            locations: [{ path: report }, { path: other }], rawInput: { path: report },
          });
        } else if (id === 103) {
          // More than one touched path is never an automatic report approval.
          assert.deepEqual(result, { outcome: { outcome: "selected", optionId: "reject" } });
          opencodeUpdate({ sessionUpdate: "tool_call_update", toolCallId: "call-multi", status: "failed" });
          opencodeUpdate({
            sessionUpdate: "tool_call", toolCallId: "call-shell", name: "bash", title: "bash",
            kind: "execute", status: "pending", locations: [], rawInput: { command: "touch approved.txt" },
          });
          opencodePermission(104, {
            toolCallId: "call-shell", name: "bash", title: "bash", kind: "execute",
            locations: [], rawInput: { command: "touch approved.txt" },
          });
        } else if (id === 104) {
          assert.deepEqual(result, { outcome: { outcome: "selected", optionId: "once" } });
          writeFileSync(join(process.cwd(), "approved.txt"), "approved\n");
          opencodeUpdate({ sessionUpdate: "tool_call_update", toolCallId: "call-shell", status: "completed" });
          // A custom edit with the report target is not a positively identified built-in write.
          opencodeUpdate({
            sessionUpdate: "tool_call", toolCallId: "call-unknown", name: "custom_write", title: "custom_write",
            kind: "edit", status: "pending", locations: [], rawInput: {},
          });
          opencodePermission(105, {
            toolCallId: "call-unknown", name: "custom_write", title: "custom_write", kind: "edit",
            locations: [{ path: report }],
            rawInput: { path: report, content: "no\n" },
            content: [{ type: "diff", path: report, diff: "@@ -1 +1 @@\n-a\n+b\n" }],
          });
        } else if (id === 105) {
          // Keep the fake running if an older implementation auto-approves this custom edit, so
          // the test fails on the missing request instead of a closed pipe.
          if (result?.outcome?.optionId !== "once") {
            assert.deepEqual(result, { outcome: { outcome: "selected", optionId: "reject" } });
          }
          opencodeUpdate({ sessionUpdate: "tool_call_update", toolCallId: "call-unknown", status: "failed" });
          // A built-in write whose diff also touches another path is not a single-target report edit.
          opencodeUpdate({
            sessionUpdate: "tool_call", toolCallId: "call-content-other", name: "write", title: "write",
            kind: "edit", status: "pending", locations: [], rawInput: {},
          });
          opencodePermission(106, {
            toolCallId: "call-content-other", name: "write", title: "write", kind: "edit",
            locations: [{ path: report }],
            rawInput: { path: report, content: "no\n" },
            content: [{ type: "diff", path: other, diff: "@@ -1 +1 @@\n-a\n+b\n" }],
          });
        } else if (id === 106) {
          if (result?.outcome?.optionId !== "once") {
            assert.deepEqual(result, { outcome: { outcome: "selected", optionId: "reject" } });
          }
          opencodeUpdate({ sessionUpdate: "tool_call_update", toolCallId: "call-content-other", status: "failed" });
          chunk("permissions done");
          finish();
        } else if (id === 301) {
          assert.deepEqual(result, { outcome: { outcome: "selected", optionId: "reject" } });
          opencodeUpdate({ sessionUpdate: "tool_call_update", toolCallId: "call-negative", status: "failed" });
          finish();
        } else {
          assert.fail(`Unexpected OpenCode response id ${id}`);
        }
        break;
      }
      if (id === 99) {
        assert.deepEqual(error, { code: -32601, message: "Method not supported by rex-pack" });
        send({ method: "session/update", params: { sessionId, update: {
          sessionUpdate: "tool_call", toolCallId: "call-1", title: "Run date", kind: "execute", status: "pending",
          rawInput: { command: "date" },
        } } });
        permission(101, undefined, undefined, true);
      } else if (id === 101) {
        assert.deepEqual(result, { outcome: { outcome: "selected", optionId: "one-yes" } });
        permission(102, report + ".other");
      } else if (id === 102) {
        assert.deepEqual(result, { outcome: { outcome: "selected", optionId: "one-no" } });
        permission(103, report);
      } else if (id === 103) {
        assert.deepEqual(result, { outcome: { outcome: "selected", optionId: "one-yes" } });
        chunk("world");
        finish();
      } else {
        assert.equal(id, 104);
        assert.equal(cancelling, true);
        assert.deepEqual(result, { outcome: { outcome: "cancelled" } });
        finish("cancelled");
      }
      break;
    default:
      assert.fail(`Unexpected method: ${method}`);
  }
}
