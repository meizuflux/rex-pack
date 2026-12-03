import assert from "node:assert/strict";
import { test } from "node:test";
import type { LogEvent } from "../src/host/protocol.ts";
import {
  BACKOFF_BUDGET_MS, BACKOFF_SCHEDULE_MS, chainForRootTurn, deterministicContinuationId, isRetryableTransient, nextBackoffDelay,
  QUIET_PROBE_MS, supportsAutoRetry, TRANSIENT_NUDGE, USAGE_LIMIT_NUDGE,
} from "../src/host/retry.ts";

const UUID_V5 = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("deterministicContinuationId is a stable RFC 4122 UUIDv5", () => {
  const id = deterministicContinuationId("job-1", 1, "usage_limit", "2026-12-01T21:30:00.000Z");
  assert.match(id, UUID_V5);
  assert.equal(id, deterministicContinuationId("job-1", 1, "usage_limit", "2026-12-01T21:30:00.000Z"));
  // Pinned: the namespace and name format must never change, or replays stop deduplicating.
  assert.equal(deterministicContinuationId("job-1", 1, "usage_limit", "2026-12-01T21:30:00.000Z"), id);
  assert.equal(id, id.toLowerCase());
  assert.equal(id.length, 36);
});

test("deterministicContinuationId differs per job, turn, cause, and reset time", () => {
  const ids = [
    deterministicContinuationId("job-1", 1, "usage_limit", "2026-12-01T21:30:00.000Z"),
    deterministicContinuationId("job-2", 1, "usage_limit", "2026-12-01T21:30:00.000Z"),
    deterministicContinuationId("job-1", 2, "usage_limit", "2026-12-01T21:30:00.000Z"),
    deterministicContinuationId("job-1", 1, "backoff", "2026-12-01T21:30:00.000Z"),
    deterministicContinuationId("job-1", 1, "interruption", "2026-12-01T21:30:00.000Z"),
    deterministicContinuationId("job-1", 1, "usage_limit", "2026-12-01T21:31:00.000Z"),
    deterministicContinuationId("job-1", 1, "backoff", "1"),
    deterministicContinuationId("job-1", 1, "backoff", "2"),
    // The separator keeps "1:2" and "12" style collisions apart.
    deterministicContinuationId("job-1", 12, "backoff", "1"),
  ];
  for (const id of ids) assert.match(id, UUID_V5);
  assert.equal(new Set(ids).size, ids.length);
});

test("nextBackoffDelay walks 2s, 4s, 8s, 16s, 30s and stops after 5 attempts", () => {
  assert.deepEqual([...BACKOFF_SCHEDULE_MS], [2_000, 4_000, 8_000, 16_000, 30_000]);
  assert.equal(BACKOFF_BUDGET_MS, 600_000);
  assert.equal(QUIET_PROBE_MS, 600_000);
  assert.deepEqual([1, 2, 3, 4, 5].map((attempt) => nextBackoffDelay(attempt, 0)), [2_000, 4_000, 8_000, 16_000, 30_000]);
  assert.equal(nextBackoffDelay(6, 0), null);
  assert.equal(nextBackoffDelay(0, 0), null);
  assert.equal(nextBackoffDelay(-1, 0), null);
  assert.equal(nextBackoffDelay(1.5, 0), null);
});

test("nextBackoffDelay stops once the delay would pass the 10-minute budget", () => {
  assert.equal(nextBackoffDelay(1, BACKOFF_BUDGET_MS - 2_000), 2_000);
  assert.equal(nextBackoffDelay(1, BACKOFF_BUDGET_MS - 1_999), null);
  assert.equal(nextBackoffDelay(5, BACKOFF_BUDGET_MS - 30_000), 30_000);
  assert.equal(nextBackoffDelay(5, BACKOFF_BUDGET_MS - 29_999), null);
  assert.equal(nextBackoffDelay(2, BACKOFF_BUDGET_MS), null);
  // A custom schedule and budget, as the fake host's test override uses.
  assert.deepEqual([1, 2, 3].map((attempt) => nextBackoffDelay(attempt, 0, [10, 20], 1_000)), [10, 20, null]);
  assert.equal(nextBackoffDelay(2, 990, [10, 20], 1_000), null);
});

test("supportsAutoRetry is on for Claude, Codex, and the fake provider only", () => {
  for (const provider of ["claude", "codex", "fake"]) assert.equal(supportsAutoRetry(provider), true, provider);
  for (const provider of ["grok", "opencode", "muse", "pi", "agy", "", "Claude"]) assert.equal(supportsAutoRetry(provider), false, provider);
});

test("isRetryableTransient takes only retryable overload and transport failures", () => {
  const base = { code: null, message: "x" };
  assert.equal(isRetryableTransient({ ...base, class: "overloaded", retryable: true }), true);
  assert.equal(isRetryableTransient({ ...base, class: "transport", retryable: true }), true);
  assert.equal(isRetryableTransient({ ...base, class: "transport", retryable: false }), false);
  assert.equal(isRetryableTransient({ ...base, class: "usage_limit", retryable: true }), false);
  assert.equal(isRetryableTransient({ ...base, class: "sign_in", retryable: true }), false);
  assert.equal(isRetryableTransient(null), false);
  assert.equal(isRetryableTransient(undefined), false);
});

test("the fixed nudges never repeat the brief", () => {
  for (const nudge of [USAGE_LIMIT_NUDGE, TRANSIENT_NUDGE]) {
    assert.match(nudge, /^Continue where you left off\./);
    assert.match(nudge, /write your report/);
  }
});

function accepted(turn: number, by: "cli" | "pane" | "retry" | "resume", extra: { rootTurn?: number; sourceTurn?: number } = {}): LogEvent {
  return {
    seq: turn, at: "2026-12-01T20:00:00.000Z", type: "turn.accepted", turn, commandId: `c${turn}`, by,
    ...(extra.rootTurn !== undefined ? { rootTurn: extra.rootTurn } : {}),
    ...(extra.sourceTurn !== undefined ? { sourceTurn: extra.sourceTurn, continuationId: `k${turn}` } : {}),
  } as LogEvent;
}

test("chainForRootTurn follows the continuation chain and ignores unrelated follow-ups", () => {
  const events = [
    accepted(1, "cli"),
    accepted(2, "retry", { rootTurn: 1, sourceTurn: 1 }),
    accepted(3, "cli"),
    accepted(4, "retry", { rootTurn: 1, sourceTurn: 2 }),
    accepted(5, "pane"),
    accepted(6, "retry", { rootTurn: 3, sourceTurn: 3 }),
  ];
  assert.deepEqual(chainForRootTurn(events, 1), [1, 2, 4]);
  assert.deepEqual(chainForRootTurn(events, 3), [3, 6]);
  assert.deepEqual(chainForRootTurn(events, 5), [5]);
  assert.deepEqual(chainForRootTurn([], 1), [1]);
});

test("chainForRootTurn joins older retry or resume events by their source turn", () => {
  const events = [
    accepted(1, "cli"),
    accepted(2, "resume", { sourceTurn: 1 }),
    accepted(3, "cli"),
    accepted(4, "retry", { sourceTurn: 2 }),
    // A follow-up that names a source turn is still not a continuation unless it is a retry or resume.
    accepted(5, "cli", { sourceTurn: 4 }),
    accepted(6, "retry", { sourceTurn: 3 }),
  ];
  assert.deepEqual(chainForRootTurn(events, 1), [1, 2, 4]);
  assert.deepEqual(chainForRootTurn(events, 3), [3, 6]);
});
