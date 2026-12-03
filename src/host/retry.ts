import { createHash } from "node:crypto";
import type { LogEvent } from "./protocol.ts";
import type { Failure } from "./session.ts";

// Transient backoff: one delay per attempt, capped by a total budget per root turn.
export const BACKOFF_SCHEDULE_MS = [2_000, 4_000, 8_000, 16_000, 30_000] as const;
export const BACKOFF_BUDGET_MS = 10 * 60 * 1_000;
// How long a turn may stay silent before the host asks the provider whether it is still alive.
export const QUIET_PROBE_MS = 10 * 60 * 1_000;

export const USAGE_LIMIT_NUDGE =
  "Continue where you left off. Check what is already in the workspace before repeating any work, then finish and write your report.";
export const TRANSIENT_NUDGE =
  "Continue where you left off. Check what is already in the workspace before repeating any work, then finish and write your report.";

export type ContinuationCause = "usage_limit" | "backoff" | "interruption";

// Fixed RFC 4122 namespace for rex-pack continuation IDs. Never change it: IDs must stay stable
// across hosts and versions so a replayed continuation dedupes against the one already sent.
const NAMESPACE = "3f0c8a52-6d1e-4b7a-9e24-5c81d0f7a6b3";
const NAMESPACE_BYTES = Buffer.from(NAMESPACE.replaceAll("-", ""), "hex");

/** RFC 4122 UUIDv5 over `rex-pack:v1:${jobId}:${sourceTurn}:${cause}:${discriminator}`. */
export function deterministicContinuationId(
  jobId: string,
  sourceTurn: number,
  cause: ContinuationCause,
  discriminator: string,
): string {
  const name = `rex-pack:v1:${jobId}:${sourceTurn}:${cause}:${discriminator}`;
  const hash = createHash("sha1").update(NAMESPACE_BYTES).update(name, "utf8").digest();
  const bytes = hash.subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Providers whose runtimes support in-host wait and retry in this pass. Grok, OpenCode, Muse, Pi, and agy are held for inspection. */
export function supportsAutoRetry(provider: string): boolean {
  return provider === "claude" || provider === "codex" || provider === "fake";
}

/** Only retryable overload and transport failures get transient backoff. */
export function isRetryableTransient(failure: Failure | null | undefined): boolean {
  return failure?.retryable === true && (failure.class === "overloaded" || failure.class === "transport");
}

/**
 * The delay before backoff attempt `attempt` (1-based), or null when attempts or the budget
 * would be exhausted. `elapsedMs` is the time already spent since the root turn's first failure.
 */
export function nextBackoffDelay(
  attempt: number,
  elapsedMs: number,
  schedule: readonly number[] = BACKOFF_SCHEDULE_MS,
  budgetMs: number = BACKOFF_BUDGET_MS,
): number | null {
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > schedule.length) return null;
  const delay = schedule[attempt - 1];
  if (delay === undefined || elapsedMs + delay > budgetMs) return null;
  return delay;
}

/**
 * Turn numbers in `rootTurn`'s continuation chain, in log order, starting with `rootTurn`.
 * A turn joins when its `turn.accepted` names this root, or (for older events without
 * `rootTurn`) when it is a retry or resume whose `sourceTurn` is already in the chain.
 * Unrelated follow-up turns sent by the caller or pane never join.
 */
export function chainForRootTurn(events: readonly LogEvent[], rootTurn: number): number[] {
  const chain = [rootTurn];
  const members = new Set(chain);
  for (const event of events) {
    if (event.type !== "turn.accepted" || members.has(event.turn)) continue;
    const joins = event.rootTurn !== undefined
      ? event.rootTurn === rootTurn
      : (event.by === "retry" || event.by === "resume") && event.sourceTurn !== undefined && members.has(event.sourceTurn);
    if (joins) {
      chain.push(event.turn);
      members.add(event.turn);
    }
  }
  return chain;
}
