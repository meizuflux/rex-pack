import assert from "node:assert/strict";
import { test } from "node:test";
import { LogEvent } from "../src/host/protocol.ts";
import { mapAcpToolCall } from "../src/providers/acp-tools.ts";

function asLogTool(payload: ReturnType<typeof mapAcpToolCall>) {
  return LogEvent.parse({
    seq: 1,
    at: "2026-11-28T00:00:00.000Z",
    type: "tool",
    nativeTurnId: "t1",
    ...payload,
  });
}

test("mapAcpToolCall maps every ACP kind with structured provenance and fixed vocabularies", () => {
  const read = mapAcpToolCall({
    toolCallId: "c1",
    kind: "read",
    status: "completed",
    title: "PRIVATE_MARKER",
    locations: [{ path: "src/host/session.ts", line: 10 }],
  });
  assert.deepEqual(read, {
    id: "c1",
    status: "completed",
    title: "src/host/session.ts",
    kind: "read",
    summary: "src/host/session.ts",
    paths: ["src/host/session.ts"],
  });
  asLogTool(read);

  const editDiff = [
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,2 +1,3 @@",
    " line1",
    "-old",
    "+new1",
    "+new2",
  ].join("\n");
  const edit = mapAcpToolCall({
    toolCallId: "c2",
    kind: "edit",
    status: "completed",
    content: [{ type: "diff", path: "src/a.ts", diff: editDiff }],
  });
  assert.deepEqual(edit, {
    id: "c2",
    status: "completed",
    title: "src/a.ts",
    kind: "edit",
    summary: "src/a.ts",
    paths: ["src/a.ts"],
    lines: { added: 2, removed: 1 },
  });
  asLogTool(edit);

  const del = mapAcpToolCall({
    toolCallId: "c3",
    kind: "delete",
    status: "completed",
    locations: [{ path: "src/old.ts" }],
  });
  assert.deepEqual(del, {
    id: "c3",
    status: "completed",
    title: "Deleted src/old.ts",
    kind: "edit",
    summary: "Deleted src/old.ts",
    paths: ["src/old.ts"],
  });

  const move = mapAcpToolCall({
    toolCallId: "c4",
    kind: "move",
    status: "completed",
    locations: [{ path: "src/old.ts" }, { path: "src/new.ts" }],
  });
  assert.deepEqual(move, {
    id: "c4",
    status: "completed",
    title: "Moved file",
    kind: "edit",
    summary: "Moved file",
    paths: ["src/old.ts", "src/new.ts"],
  });

  const search = mapAcpToolCall({
    toolCallId: "c5",
    kind: "search",
    status: "completed",
    locations: [{ path: "src/host" }],
    rawInput: { query: "PRIVATE_MARKER", pattern: "PRIVATE_MARKER" },
  });
  assert.deepEqual(search, {
    id: "c5",
    status: "completed",
    title: "in src/host",
    kind: "search",
    summary: "in src/host",
    paths: ["src/host"],
  });

  const fetch = mapAcpToolCall({
    toolCallId: "c6",
    kind: "fetch",
    status: "completed",
    rawInput: { url: "https://user:pass@example.com:8443/PRIVATE_MARKER?token=PRIVATE_MARKER#frag" },
  });
  assert.deepEqual(fetch, {
    id: "c6",
    status: "completed",
    title: "https://example.com:8443",
    kind: "web",
    summary: "https://example.com:8443",
  });

  assert.deepEqual(
    mapAcpToolCall({ toolCallId: "c7", kind: "think", status: "completed", title: "PRIVATE_MARKER" }),
    { id: "c7", status: "completed", title: "Thinking", kind: "other", summary: "Thinking" },
  );
  assert.deepEqual(
    mapAcpToolCall({ toolCallId: "c8", kind: "switch_mode", status: "completed", title: "PRIVATE_MARKER" }),
    { id: "c8", status: "completed", title: "Switching mode", kind: "other", summary: "Switching mode" },
  );
  assert.deepEqual(
    mapAcpToolCall({ toolCallId: "c9", kind: "other", status: "completed", title: "PRIVATE_MARKER", rawInput: { a: "PRIVATE_MARKER" } }),
    { id: "c9", status: "completed", title: "other", kind: "other" },
  );
  assert.deepEqual(
    mapAcpToolCall({ toolCallId: "c10", kind: "unknown_future_kind", status: "completed", title: "PRIVATE_MARKER" }),
    { id: "c10", status: "completed", title: "other", kind: "other" },
  );
});

test("mapAcpToolCall merges sparse tool_call_update frames with previous and keeps status started", () => {
  const initial = mapAcpToolCall({
    toolCallId: "u1",
    kind: "execute",
    status: "pending",
    rawInput: { command: "pytest -q tests/" },
  });
  assert.deepEqual(initial, {
    id: "u1",
    status: "started",
    title: "pytest",
    kind: "test",
    summary: "pytest",
  });

  const progressUpdate = mapAcpToolCall(
    {
      toolCallId: "u1",
      status: "in_progress",
      progress: { current: 2, total: 5, label: "testing" },
    },
    initial,
  );
  assert.deepEqual(progressUpdate, {
    id: "u1",
    status: "started",
    title: "pytest",
    kind: "test",
    summary: "pytest",
    progress: { current: 2, total: 5, label: "testing" },
  });

  const omittedStatus = mapAcpToolCall({ toolCallId: "u1" }, progressUpdate);
  assert.equal(omittedStatus.status, "started");
  assert.deepEqual(omittedStatus.progress, { current: 2, total: 5, label: "testing" });

  // Sparse completion frame inherits kind/summary and parses pytest tail counts without truncated flag.
  const finished = mapAcpToolCall(
    {
      toolCallId: "u1",
      status: "completed",
      rawOutput: {
        exit_code: 1,
        duration_ms: 420,
        stdout: "=== 1 failed, 4 passed in 0.42s ===\n",
      },
    },
    progressUpdate,
  );
  assert.deepEqual(finished, {
    id: "u1",
    status: "completed", // non-zero exitCode must NOT flip completed to failed
    title: "pytest",
    kind: "test",
    summary: "pytest",
    exitCode: 1,
    durationMs: 420,
    tests: { passed: 4, failed: 1 },
  });
  asLogTool(finished);
});

test("mapAcpToolCall enforces progress label allowlist and omits lines on failed or incomplete edits", () => {
  const withSecretLabel = mapAcpToolCall({
    toolCallId: "p1",
    kind: "execute",
    status: "in_progress",
    rawInput: { command: "npm run build" },
    progress: { current: 1, total: 3, label: "PRIVATE_MARKER" },
  });
  assert.deepEqual(withSecretLabel.progress, { current: 1, total: 3 });

  const withAllowedLabel = mapAcpToolCall({
    toolCallId: "p2",
    kind: "execute",
    status: "in_progress",
    rawInput: { command: "npm run build" },
    progress: { current: 1, total: 3, label: "Building" },
  });
  assert.deepEqual(withAllowedLabel.progress, { current: 1, total: 3, label: "building" });

  const validDiff = "@@ -1,1 +1,2 @@\n a\n+b\n";
  const truncatedDiff = "@@ -1,3 +1,3 @@\n-a\n+b\n";

  const failedEdit = mapAcpToolCall({
    toolCallId: "e1",
    kind: "edit",
    status: "failed",
    content: [{ type: "diff", path: "src/a.ts", diff: validDiff }],
  });
  assert.equal(failedEdit.lines, undefined);

  const incompleteMultiEdit = mapAcpToolCall({
    toolCallId: "e2",
    kind: "edit",
    status: "completed",
    content: [
      { type: "diff", path: "src/a.ts", diff: validDiff },
      { type: "diff", path: "src/b.ts", diff: truncatedDiff },
    ],
  });
  assert.equal(incompleteMultiEdit.lines, undefined);

  const missingDiffEntry = mapAcpToolCall({
    toolCallId: "e3",
    kind: "edit",
    status: "completed",
    content: [
      { type: "diff", path: "src/a.ts", diff: validDiff },
      { type: "diff", path: "src/b.ts" },
    ],
  });
  assert.equal(missingDiffEntry.lines, undefined);
});

test("mapAcpToolCall gates multi-suite test counts on truncated=false while allowing single-summary tails", () => {
  const cargoOutput = [
    "test result: ok. 5 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.01s",
    "test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s",
  ].join("\n");

  const cargoUnknown = mapAcpToolCall({
    toolCallId: "t1",
    kind: "execute",
    status: "completed",
    rawInput: { command: "cargo test" },
    rawOutput: { exitCode: 0, stdout: cargoOutput },
  });
  assert.equal(cargoUnknown.tests, undefined);

  const cargoTruncated = mapAcpToolCall({
    toolCallId: "t2",
    kind: "execute",
    status: "completed",
    rawInput: { command: "cargo test" },
    rawOutput: { exitCode: 0, stdout: cargoOutput, truncated: true },
  });
  assert.equal(cargoTruncated.tests, undefined);

  const cargoComplete = mapAcpToolCall({
    toolCallId: "t3",
    kind: "execute",
    status: "completed",
    rawInput: { command: "cargo test" },
    rawOutput: { exitCode: 0, stdout: cargoOutput, truncated: false },
  });
  assert.deepEqual(cargoComplete.tests, { passed: 8, failed: 0, skipped: 1, total: 9 });

  const nodeUnknown = mapAcpToolCall({
    toolCallId: "t4",
    kind: "execute",
    status: "completed",
    rawInput: { command: "node --test test/a.test.ts" },
    rawOutput: {
      exitCode: 0,
      stdout: "ℹ tests 4\nℹ pass 4\nℹ fail 0\nℹ skipped 0\nℹ duration_ms 9.1\n",
    },
  });
  assert.deepEqual(nodeUnknown.tests, { passed: 4, failed: 0, skipped: 0, total: 4 });

  // Partial Cargo run containing nested Jest/Vitest lines must not report nested counts.
  const cargoNested = mapAcpToolCall({
    toolCallId: "t5",
    kind: "execute",
    status: "completed",
    rawInput: { command: "cargo test" },
    rawOutput: {
      exitCode: 0,
      stdout: "Test Suites: 1 passed, 1 total\nTests: 2 passed, 2 total\nTime: 0.1 s\n",
    },
  });
  assert.equal(cargoNested.tests, undefined);
});

test("mapAcpToolCall never discloses untyped rawInput paths or unrecognized content entries", () => {
  const moveRaw = mapAcpToolCall({
    toolCallId: "r1-move-raw",
    kind: "move",
    status: "completed",
    rawInput: {
      source: "FIELD_MARKER_SRC",
      target: "FIELD_MARKER_TGT",
      from: "FIELD_MARKER_FROM",
      to: "FIELD_MARKER_TO",
    },
  });
  assert.deepEqual(moveRaw, {
    id: "r1-move-raw",
    status: "completed",
    title: "Moved file",
    kind: "edit",
    summary: "Moved file",
  });
  asLogTool(moveRaw);

  const moveLocPreferred = mapAcpToolCall({
    toolCallId: "r1-move-loc",
    kind: "move",
    status: "completed",
    locations: [{ path: "src/old.ts" }, { path: "src/new.ts" }],
    rawInput: { source: "FIELD_MARKER_SRC", target: "FIELD_MARKER_TGT" },
  });
  assert.deepEqual(moveLocPreferred, {
    id: "r1-move-loc",
    status: "completed",
    title: "Moved file",
    kind: "edit",
    summary: "Moved file",
    paths: ["src/old.ts", "src/new.ts"],
  });
  asLogTool(moveLocPreferred);

  const editUnknownContent = mapAcpToolCall({
    toolCallId: "r1-edit-content",
    kind: "edit",
    status: "completed",
    content: [
      { type: "content", path: "FIELD_MARKER_CONTENT" },
      { type: "custom", path: "FIELD_MARKER_CUSTOM", diff: "@@ -1,1 +1,1 @@\n-a\n+b\n" },
    ],
    rawInput: { path: "FIELD_MARKER_RAW", file_path: "FIELD_MARKER_FILE" },
  });
  assert.deepEqual(editUnknownContent, {
    id: "r1-edit-content",
    status: "completed",
    title: "edit",
    kind: "edit",
  });
  assert.equal(editUnknownContent.lines, undefined);
  asLogTool(editUnknownContent);

  const otherRawCases = [
    mapAcpToolCall({
      toolCallId: "r1-read-raw",
      kind: "read",
      status: "completed",
      rawInput: { path: "FIELD_MARKER", file_path: "FIELD_MARKER" },
    }),
    mapAcpToolCall({
      toolCallId: "r1-del-raw",
      kind: "delete",
      status: "completed",
      rawInput: { path: "FIELD_MARKER", file_path: "FIELD_MARKER" },
    }),
    mapAcpToolCall({
      toolCallId: "r1-search-raw",
      kind: "search",
      status: "completed",
      rawInput: { path: "FIELD_MARKER", dir: "FIELD_MARKER", directory: "FIELD_MARKER" },
    }),
  ];
  for (const payload of otherRawCases) {
    assert.ok(!JSON.stringify(payload).includes("FIELD_MARKER"), `leaked rawInput in ${JSON.stringify(payload)}`);
    asLogTool(payload);
  }
});

test("mapAcpToolCall omits out-of-range integers so LogEvent.parse never throws", () => {
  const overflowMetrics = mapAcpToolCall({
    toolCallId: "r2-overflow",
    kind: "execute",
    status: "completed",
    rawInput: { command: "npx jest" },
    rawOutput: {
      exitCode: 9007199254740992,
      durationMs: 9007199254740992,
      stdout: "Test Suites: 1 passed, 1 total\nTests: 9007199254740992 passed, 9007199254740992 total\nTime: 0.1 s\n",
    },
    progress: { current: 9007199254740992, total: 9007199254740992, label: "testing" },
  });
  assert.deepEqual(overflowMetrics, {
    id: "r2-overflow",
    status: "completed",
    title: "jest",
    kind: "test",
    summary: "jest",
  });
  asLogTool(overflowMetrics);

  const overflowTotalOnly = mapAcpToolCall({
    toolCallId: "r2-prog-total",
    kind: "execute",
    status: "in_progress",
    rawInput: { command: "npm run build" },
    progress: { current: 2, total: 9007199254740992, label: "building" },
  });
  assert.deepEqual(overflowTotalOnly.progress, { current: 2, label: "building" });
  asLogTool(overflowTotalOnly);
});

test("mapAcpToolCall never leaks PRIVATE_MARKER into title, summary, paths, or progress.label", () => {
  const cases = [
    mapAcpToolCall({
      toolCallId: "s1",
      kind: "execute",
      status: "completed",
      title: "npm test -- --token PRIVATE_MARKER",
      rawInput: { command: "npm test -- --token PRIVATE_MARKER" },
      rawOutput: { exitCode: 0, stdout: "PRIVATE_MARKER" },
      progress: { current: 1, total: 2, label: "PRIVATE_MARKER" },
    }),
    mapAcpToolCall({
      toolCallId: "s2",
      kind: "execute",
      status: "completed",
      title: "PRIVATE_MARKER",
      rawInput: { command: "unknown-tool --secret PRIVATE_MARKER" },
    }),
    mapAcpToolCall({
      toolCallId: "s3",
      kind: "fetch",
      status: "completed",
      title: "Fetch https://example.com/PRIVATE_MARKER",
      rawInput: { url: "https://PRIVATE_MARKER:secret@example.com/PRIVATE_MARKER?q=PRIVATE_MARKER" },
    }),
    mapAcpToolCall({
      toolCallId: "s4",
      kind: "search",
      status: "completed",
      title: "Search PRIVATE_MARKER",
      locations: [{ path: "src/host" }],
      rawInput: { query: "PRIVATE_MARKER", pattern: "PRIVATE_MARKER", path: "PRIVATE_MARKER" },
    }),
    mapAcpToolCall({
      toolCallId: "s5",
      kind: "other",
      status: "started",
      title: "PRIVATE_MARKER",
      rawInput: { prompt: "PRIVATE_MARKER" },
      progress: { current: 0, label: "PRIVATE_MARKER" },
    }),
  ];

  for (const payload of cases) {
    assert.ok(!JSON.stringify(payload).includes("PRIVATE_MARKER"), `leaked sentinel in ${JSON.stringify(payload)}`);
    asLogTool(payload);
  }
});

test("mapAcpToolCall uses a generic move label instead of guessing endpoints from locations (R13)", () => {
  const moveWithRelated = mapAcpToolCall({
    toolCallId: "r13-move",
    kind: "move",
    status: "completed",
    locations: [{ path: "/related" }, { path: "/old" }, { path: "/new" }],
  });
  assert.deepEqual(moveWithRelated, {
    id: "r13-move",
    status: "completed",
    title: "Moved file",
    kind: "edit",
    summary: "Moved file",
    paths: ["/related", "/old", "/new"],
  });
  assert.ok(!moveWithRelated.summary?.includes("->"));
  asLogTool(moveWithRelated);

  // Sparse completion after a move retains the generic move label and updates paths.
  const moveStart = mapAcpToolCall({
    toolCallId: "r13-move-sparse",
    kind: "move",
    status: "in_progress",
  });
  const moveDone = mapAcpToolCall(
    {
      toolCallId: "r13-move-sparse",
      status: "completed",
      locations: [{ path: "/old" }, { path: "/new" }],
    },
    moveStart,
  );
  assert.deepEqual(moveDone, {
    id: "r13-move-sparse",
    status: "completed",
    title: "Moved file",
    kind: "edit",
    summary: "Moved file",
    paths: ["/old", "/new"],
  });
  asLogTool(moveDone);
});

test("mapAcpToolCall reads OpenCode's nested rawOutput.metadata exit and duration fields", () => {
  const ok = mapAcpToolCall({
    toolCallId: "oc-metadata-exit",
    title: "shell",
    kind: "execute",
    status: "completed",
    rawInput: { command: "ls -la" },
    rawOutput: { metadata: { exit: 0 } },
  });
  assert.equal(ok.kind, "run");
  assert.equal(ok.summary, "ls");
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.durationMs, undefined);
  asLogTool(ok);

  const failed = mapAcpToolCall({
    toolCallId: "oc-metadata-failed",
    kind: "execute",
    status: "completed",
    rawInput: { command: "false" },
    rawOutput: { metadata: { exitCode: 2, durationMs: 12 } },
  });
  assert.equal(failed.exitCode, 2);
  assert.equal(failed.durationMs, 12);
  asLogTool(failed);

  const alternate = mapAcpToolCall({
    toolCallId: "oc-metadata-alternate",
    kind: "execute",
    status: "completed",
    rawInput: { command: "ls" },
    rawOutput: { metadata: { exit: 0, duration_ms: 34 } },
  });
  assert.equal(alternate.exitCode, 0);
  assert.equal(alternate.durationMs, 34);
  asLogTool(alternate);

  const invalid = mapAcpToolCall({
    toolCallId: "oc-metadata-invalid",
    kind: "execute",
    status: "completed",
    rawInput: { command: "ls" },
    rawOutput: { metadata: { exit: 9007199254740992, durationMs: -1 } },
  });
  assert.equal(invalid.exitCode, undefined);
  assert.equal(invalid.durationMs, undefined);
  asLogTool(invalid);
});
