import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Job } from "../src/store.ts";
import type { LogEvent } from "../src/host/protocol.ts";
import {
  AUTO_RESUME_CAP, AUTO_RESUME_WINDOW_MS, autoResumesPath, evaluateResume, recentAutoResumeCount, reserveAutoResume,
  type ResumeDecision, type ResumeEvalInput,
} from "../src/host/resume.ts";
import { deterministicContinuationId } from "../src/host/retry.ts";

const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const at = (offsetMs = 0) => new Date(NOW - 60_000 + offsetMs).toISOString();
const failure = { class: "usage_limit" as const, code: "limit", message: "out of turns", retryable: true };

function job(fields: Partial<Job> = {}): Job {
  return Job.parse({
    id: "job-1", parent_block: "parent", block_id: "block-1", provider: "codex", model: "cli-default", label: "job",
    workdir: "/tmp/work", job_dir: "/tmp/job", status: "exited", detail: null, created_at: at(), sent_at: at(),
    finished_at: null, transport: "host", turn: 1, ...fields,
  });
}

// A protocol-2 log: started, identified, turn 1 accepted and (by default) dispatched and confirmed.
function log(opts: {
  protocol?: number; identity?: boolean; account?: string | null; dispatched?: boolean; confirmed?: boolean;
  started?: boolean; extra?: Omit<LogEvent, "seq" | "at">[]; noStart?: boolean;
} = {}): LogEvent[] {
  const raw: Omit<LogEvent, "seq" | "at">[] = [];
  if (!opts.noStart) {
    raw.push({ type: "host.started", pid: 1, startedAt: "x", protocolVersion: opts.protocol ?? 2, epoch: 1 } as never);
  }
  if (opts.identity !== false) {
    raw.push({
      type: "session.ready", model: "m", account: null, effective: {}, nativeSessionId: "thread-1",
      ...(opts.account !== null ? { accountFingerprint: opts.account ?? "acct-1" } : {}), effectiveModel: "gpt-x",
    } as never);
  }
  raw.push({ type: "turn.accepted", turn: 1, commandId: "cmd-1", by: "cli" } as never);
  if (opts.dispatched !== false) raw.push({ type: "turn.dispatching", turn: 1, commandId: "cmd-1", epoch: 1 } as never);
  if (opts.started) raw.push({ type: "turn.started", turn: 1, nativeTurnId: "native-started", effective: {} } as never);
  if (opts.confirmed !== false && opts.dispatched !== false) {
    raw.push({ type: "turn.confirmed", turn: 1, commandId: "cmd-1", nativeTurnId: "native-1", evidence: "provider_turn_id" } as never);
  }
  raw.push(...(opts.extra ?? []));
  return raw.map((event, index) => ({ seq: index + 1, at: at(index), ...event }) as LogEvent);
}

function evaluate(fields: Partial<ResumeEvalInput> = {}): ResumeDecision {
  return evaluateResume({
    job: job(), events: log(), stopIntent: null, parentStopped: false, reportFresh: false, nowMs: NOW,
    mode: "auto", recentAutoResumes: 0, ...fields,
  });
}

const expectedContinuation = deterministicContinuationId("job-1", 1, "interruption", "1");

test("a confirmed interrupted turn resumes with the recorded session, account, model, and one continuation ID", () => {
  const decision = evaluate();
  assert.deepEqual(decision, {
    action: "resume", sourceTurn: 1, rootTurn: 1, delivery: "confirmed", nativeSessionId: "thread-1", nativeTurnId: "native-1",
    commandId: "cmd-1", accountFingerprint: "acct-1", effectiveModel: "gpt-x", continuationId: expectedContinuation,
  });
  // The same source turn always maps to the same continuation, so it is sent at most once.
  assert.equal((evaluate() as Extract<ResumeDecision, { action: "resume" }>).continuationId, expectedContinuation);
});

test("delivery state: not dispatched, uncertain dispatch, and confirmed", () => {
  const notDispatched = evaluate({ events: log({ dispatched: false }) });
  assert.equal(notDispatched.action, "resume");
  if (notDispatched.action === "resume") assert.deepEqual([notDispatched.delivery, notDispatched.nativeTurnId], ["not_dispatched", null]);
  const uncertain = evaluate({ events: log({ confirmed: false }) });
  if (uncertain.action !== "resume") assert.fail(JSON.stringify(uncertain));
  assert.deepEqual([uncertain.delivery, uncertain.nativeTurnId], ["uncertain_dispatch", null]);
  // A turn.started ID is kept even without a confirmation, for the history check.
  const startedOnly = evaluate({ events: log({ confirmed: false, started: true }) });
  if (startedOnly.action !== "resume") assert.fail(JSON.stringify(startedOnly));
  assert.deepEqual([startedOnly.delivery, startedOnly.nativeTurnId], ["uncertain_dispatch", "native-started"]);
  const confirmed = evaluate({ events: log({ started: true }) });
  if (confirmed.action !== "resume") assert.fail(JSON.stringify(confirmed));
  assert.deepEqual([confirmed.delivery, confirmed.nativeTurnId], ["confirmed", "native-1"]);
});

test("a deliberate stop is final in both modes, whatever else is true", () => {
  const stop = { requestedAt: at(), by: "cli_cancel" as const };
  for (const mode of ["auto", "manual"] as const) {
    for (const input of [
      { stopIntent: stop },
      { job: job({ cancel_requested_at: at() }) },
      { parentStopped: true },
      // A fresh report does not beat a stop either.
      { stopIntent: stop, reportFresh: true },
    ]) {
      const decision = evaluate({ mode, ...input });
      assert.equal(decision.action, "keep_stopped", JSON.stringify(input));
    }
  }
  assert.deepEqual(evaluate({ parentStopped: true }), { action: "keep_stopped", reason: "the parent job was stopped" });
  assert.deepEqual(evaluate({ stopIntent: stop }), { action: "keep_stopped", reason: "the job was stopped on request" });
});

test("a fresh report is collected instead of resuming, even past the cap or with no identity", () => {
  assert.deepEqual(evaluate({ reportFresh: true }), { action: "collect_report", sourceTurn: 1 });
  assert.deepEqual(evaluate({ reportFresh: true, recentAutoResumes: AUTO_RESUME_CAP }), { action: "collect_report", sourceTurn: 1 });
  assert.deepEqual(evaluate({ reportFresh: true, events: log({ identity: false }) }), { action: "collect_report", sourceTurn: 1 });
  // The newest accepted turn is the source.
  const newer = log({ extra: [{ type: "turn.accepted", turn: 2, commandId: "cmd-2", by: "cli" } as never] });
  assert.deepEqual(evaluate({ reportFresh: true, events: newer }), { action: "collect_report", sourceTurn: 2 });
});

test("nothing to resume: no accepted turn, a completed turn, a failed turn, or a person's interrupt", () => {
  assert.equal(evaluate({ events: [] }).action, "none");
  const ended = (status: string, interruptionReason?: string) => log({
    extra: [{ type: "turn.ended", turn: 1, status, report: null, ...(interruptionReason ? { interruptionReason } : {}) } as never],
  });
  assert.deepEqual(evaluate({ events: ended("completed") }), { action: "none", reason: "turn 1 already completed" });
  assert.equal(evaluate({ events: ended("failed") }).action, "none");
  assert.equal(evaluate({ events: ended("interrupted") }).action, "none");
  assert.equal(evaluate({ events: ended("interrupted", "cli_shutdown") }).action, "none");
  // A crash interruption is resumable.
  assert.equal(evaluate({ events: ended("interrupted", "provider_exited") }).action, "resume");
  assert.equal(evaluate({ events: ended("interrupted", "host_stopped") }).action, "resume");
  // A newer turn moves the source: an older completed turn does not count.
  const newer = log({ extra: [
    { type: "turn.ended", turn: 1, status: "completed", report: null } as never,
    { type: "turn.accepted", turn: 2, commandId: "cmd-2", by: "cli" } as never,
    { type: "turn.dispatching", turn: 2, commandId: "cmd-2", epoch: 1 } as never,
  ] });
  const decision = evaluate({ events: newer });
  if (decision.action !== "resume") assert.fail(JSON.stringify(decision));
  assert.deepEqual([decision.sourceTurn, decision.rootTurn, decision.delivery, decision.commandId], [2, 2, "uncertain_dispatch", "cmd-2"]);
  assert.equal(decision.continuationId, deterministicContinuationId("job-1", 2, "interruption", "2"));
});

test("pane workers (agy, pi) are held with manual guidance, never resumed", () => {
  for (const provider of ["agy", "pi"]) {
    const decision = evaluate({ job: job({ provider, transport: "pane" }), events: [] });
    assert.equal(decision.action, "hold", provider);
    if (decision.action === "hold") assert.match(decision.reason, /pane mode, which rex-pack can't resume/);
  }
  // P4-N1: screen.txt is mentioned only when it was saved.
  const agy = evaluate({ job: job({ provider: "agy", transport: "pane" }), events: [], mode: "manual", screenSaved: true });
  assert(agy.action === "hold" && /agy --resume <id>/.test(agy.reason) && /screen\.txt/.test(agy.reason));
  const noScreen = evaluate({ job: job({ provider: "agy", transport: "pane" }), events: [], mode: "manual" });
  assert(noScreen.action === "hold" && /agy --resume <id>/.test(noScreen.reason) && !/screen\.txt/.test(noScreen.reason), JSON.stringify(noScreen));
  const piNoScreen = evaluate({ job: job({ provider: "pi", transport: "pane" }), events: [] });
  assert(piNoScreen.action === "hold" && !/screen\.txt/.test(piNoScreen.reason));
  // A pane job's fresh report is still collected, and a finished one needs nothing.
  assert.deepEqual(evaluate({ job: job({ provider: "agy", transport: "pane", turn: 3 }), events: [], reportFresh: true }),
    { action: "collect_report", sourceTurn: 3 });
  assert.equal(evaluate({ job: job({ provider: "agy", transport: "pane", status: "done" }), events: [] }).action, "none");
});

test("structured providers without resume support (grok, opencode, muse) are held", () => {
  for (const provider of ["grok", "opencode", "muse"]) {
    const decision = evaluate({ job: job({ provider }) });
    assert.equal(decision.action, "hold", provider);
    if (decision.action === "hold") assert.match(decision.reason, new RegExp(`${provider} can't be resumed automatically`));
  }
  assert.equal(evaluate({ job: job({ provider: "claude" }) }).action, "resume");
});

test("a turn accepted by a protocol-1 host is held", () => {
  for (const events of [log({ protocol: 1 }), log({ noStart: true })]) {
    const decision = evaluate({ events });
    assert.deepEqual(decision, { action: "hold", reason: "legacy protocol-1 host cannot be safely resumed automatically" });
  }
});

test("an unresolved steer or send is held", () => {
  assert.deepEqual(evaluate({ unresolvedSteer: true }), { action: "hold", reason: "unresolved send/steer outcome" });
  assert.equal(evaluate({ job: job({ pending_command_id: "pending" }) }).action, "hold");
});

test("an undelivered approval or question callback is held", () => {
  for (const mode of ["auto", "manual"] as const) {
    assert.deepEqual(evaluate({ undeliveredRequest: true, mode }),
      { action: "hold", reason: "pending or undelivered approval/question callback" });
  }
});

test("a provider group that could not be confirmed gone is held", () => {
  assert.deepEqual(evaluate({ providerExitUnconfirmed: true }),
    { action: "hold", reason: "previous provider process group could not be confirmed exited" });
});

test("an ambiguous pane disappearance is held in auto mode, but a person may resume it", () => {
  const auto = evaluate({ paneGoneWithoutCrash: true });
  assert(auto.action === "hold" && /pane disappeared without confirmed crash evidence/.test(auto.reason));
  assert.equal(evaluate({ paneGoneWithoutCrash: true, mode: "manual" }).action, "resume");
});

test("a missing native session ID or account fingerprint is held", () => {
  const noSession = evaluate({ events: log({ identity: false }) });
  assert(noSession.action === "hold" && /no native session ID/.test(noSession.reason));
  // The row's saved session is enough for the ID, but the account must still have been verified.
  const rowSession = evaluate({ events: log({ identity: false }), job: job({ native_session_id: "thread-row" }) });
  assert(rowSession.action === "hold" && /account was never verified/.test(rowSession.reason));
  const noAccount = evaluate({ events: log({ account: null }) });
  assert(noAccount.action === "hold" && /account was never verified/.test(noAccount.reason));
});

test("a dead host's usage-limit wait is restored with its own continuation", () => {
  const resetAt = new Date(NOW + 60_000).toISOString();
  const waiting = {
    type: "turn.waiting", turn: 1, rootTurn: 1, reason: "usage_limit", resetAt, attempt: 1,
    continuationId: "wait-continuation", failure,
  };
  const decision = evaluate({ events: log({ extra: [waiting as never] }) });
  assert.deepEqual(decision, {
    action: "restore_wait", sourceTurn: 1, rootTurn: 1, resetAt, nativeSessionId: "thread-1",
    accountFingerprint: "acct-1", effectiveModel: "gpt-x", continuationId: "wait-continuation",
  });
  // The cap applies to a restored wait too, in auto mode only.
  assert.equal(evaluate({ events: log({ extra: [waiting as never] }), recentAutoResumes: AUTO_RESUME_CAP }).action, "cap_reached");
  assert.equal(evaluate({ events: log({ extra: [waiting as never] }), recentAutoResumes: AUTO_RESUME_CAP, mode: "manual" }).action, "restore_wait");
  // A backoff wait resumes the turn instead.
  assert.equal(evaluate({ events: log({ extra: [{ ...waiting, reason: "backoff" } as never] }) }).action, "resume");
});

test("P4-07: a saved usage-limit reset more than 24h overdue is held, never resumed as an interruption", () => {
  const stale = {
    type: "turn.waiting", turn: 1, rootTurn: 1, reason: "usage_limit", resetAt: new Date(NOW - 25 * 3_600_000).toISOString(),
    attempt: 1, continuationId: "wait-continuation", failure,
  };
  for (const mode of ["auto", "manual"] as const) {
    assert.deepEqual(evaluate({ events: log({ extra: [stale as never] }), mode }),
      { action: "hold", reason: "usage-limit reset is more than 24h overdue" });
  }
  // Just inside the day it is still restored.
  const recent = { ...stale, resetAt: new Date(NOW - 23 * 3_600_000).toISOString() };
  assert.equal(evaluate({ events: log({ extra: [recent as never] }) }).action, "restore_wait");
});

test("P4-08: the expected model is the source turn's latest reported model, not the first readiness", () => {
  // A reroute during the turn (a model event) wins over the model readiness reported.
  const rerouted = evaluate({ events: log({ extra: [{ type: "model", nativeTurnId: "native-1", model: "gpt-b" } as never] }) });
  assert(rerouted.action === "resume" && rerouted.effectiveModel === "gpt-b", JSON.stringify(rerouted));
  // A later identification wins too.
  const identified = evaluate({ events: log({ extra: [
    { type: "session.identified", nativeSessionId: "thread-1", effectiveModel: "gpt-c" } as never,
  ] }) });
  assert(identified.action === "resume" && identified.effectiveModel === "gpt-c");
  // A turn's requested settings (possibly an alias) don't override a model the provider reported...
  const alias = evaluate({ events: log({ started: true, extra: [] }).map((event) =>
    event.type === "turn.started" ? { ...event, effective: { model: "alias" } } : event) });
  assert(alias.action === "resume" && alias.effectiveModel === "gpt-x", JSON.stringify(alias));
  // ...but count when nothing else reported one.
  const onlyRequested = log({ started: true }).map((event) => event.type === "turn.started" ? { ...event, effective: { model: "gpt-req" } }
    : event.type === "session.ready" ? { ...event, effectiveModel: null } : event) as LogEvent[];
  const requested = evaluate({ events: onlyRequested });
  assert(requested.action === "resume" && requested.effectiveModel === "gpt-req", JSON.stringify(requested));
});

test("P4-09: a pinned source turn resumes its own chain, never an unrelated newer follow-up", () => {
  const followUp = log({ extra: [
    { type: "turn.ended", turn: 1, status: "completed", report: null } as never,
    { type: "turn.accepted", turn: 2, commandId: "cmd-2", by: "cli" } as never,
    { type: "turn.dispatching", turn: 2, commandId: "cmd-2", epoch: 1 } as never,
  ] });
  // Unpinned, the newest turn is the source.
  const unpinned = evaluate({ events: followUp });
  assert(unpinned.action === "resume" && unpinned.sourceTurn === 2);
  // Pinned to turn 1, the newer unrelated turn is not this caller's.
  const pinned = evaluate({ events: followUp, sourceTurn: 1 });
  assert(pinned.action === "none" && /turn 2 was accepted after turn 1/.test(pinned.reason), JSON.stringify(pinned));
  // Not even a fresh report is collected for it.
  assert.equal(evaluate({ events: followUp, sourceTurn: 1, reportFresh: true }).action, "none");
  // A continuation the host started for turn 1 belongs to the pinned chain: it is the source.
  const chain = log({ extra: [
    { type: "host.started", pid: 2, startedAt: "y", protocolVersion: 2, epoch: 2 } as never,
    { type: "turn.accepted", turn: 2, commandId: "c2", by: "resume", rootTurn: 1, sourceTurn: 1, continuationId: "k" } as never,
    { type: "turn.dispatching", turn: 2, commandId: "c2", epoch: 2 } as never,
  ] });
  const followed = evaluate({ events: chain, sourceTurn: 1 });
  assert(followed.action === "resume" && followed.sourceTurn === 2 && followed.rootTurn === 1, JSON.stringify(followed));
});

test("the auto cap stops a fourth automatic resume; manual resumes ignore it", () => {
  assert.equal(evaluate({ recentAutoResumes: AUTO_RESUME_CAP - 1 }).action, "resume");
  const capped = evaluate({ recentAutoResumes: AUTO_RESUME_CAP });
  assert.equal(capped.action, "cap_reached");
  if (capped.action === "cap_reached") {
    assert.equal(capped.count, AUTO_RESUME_CAP);
    assert.match(capped.reason, /3 automatic resumes in the last 5 minutes; run rex-pack resume manually/);
  }
  assert.equal(evaluate({ recentAutoResumes: 99, mode: "manual" }).action, "resume");
});

test("a continuation already dispatched is never sent again", () => {
  const extra = [
    { type: "host.started", pid: 2, startedAt: "y", protocolVersion: 2, epoch: 2 },
    { type: "turn.accepted", turn: 2, commandId: expectedContinuation, by: "resume", rootTurn: 1, sourceTurn: 1, continuationId: expectedContinuation },
    { type: "turn.dispatching", turn: 2, commandId: expectedContinuation, epoch: 2 },
  ];
  // Turn 2 is the resume continuation of turn 1. The latest accepted turn is 2, so a second
  // crash resumes turn 2 under a new continuation, keeping the chain's root.
  const second = evaluate({ events: log({ extra: extra as never[] }) });
  if (second.action !== "resume") assert.fail(JSON.stringify(second));
  assert.deepEqual([second.sourceTurn, second.rootTurn], [2, 1]);
  assert.equal(second.continuationId, deterministicContinuationId("job-1", 1, "interruption", "2"));
  assert.notEqual(second.continuationId, expectedContinuation);
  // A continuation for the same source turn that was accepted and dispatched is held, not repeated.
  const duplicate = [
    { type: "host.started", pid: 2, startedAt: "y", protocolVersion: 2, epoch: 2 },
    // Accepted under its ID, then a later, unrelated turn 1 record keeps turn 1 the source.
    { type: "turn.accepted", turn: 1, commandId: "cmd-1", by: "cli", continuationId: expectedContinuation },
    { type: "turn.dispatching", turn: 1, commandId: "cmd-1", epoch: 2 },
  ];
  assert.deepEqual(evaluate({ events: log({ extra: duplicate as never[] }) }), { action: "hold", reason: "continuation already dispatched" });
  // Accepted but never dispatched: still safe to send.
  const undispatched = [
    { type: "turn.accepted", turn: 1, commandId: "cmd-1", by: "cli", continuationId: expectedContinuation },
  ];
  assert.equal(evaluate({ events: log({ dispatched: false, extra: undispatched as never[] }) }).action, "resume");
});

test("an older log without rootTurn follows sourceTurn links to the chain's root", () => {
  const extra = [
    { type: "turn.ended", turn: 1, status: "interrupted", report: null, interruptionReason: "host_stopped" },
    { type: "turn.accepted", turn: 2, commandId: "c2", by: "retry", sourceTurn: 1 },
    { type: "turn.dispatching", turn: 2, commandId: "c2", epoch: 1 },
  ];
  const decision = evaluate({ events: log({ extra: extra as never[] }) });
  if (decision.action !== "resume") assert.fail(JSON.stringify(decision));
  assert.deepEqual([decision.sourceTurn, decision.rootTurn], [2, 1]);
});

test("reserveAutoResume reserves atomically up to the cap; the window slides; manual never reserves", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rex-pack-resume-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hostDir = join(dir, "host");
  assert.equal(recentAutoResumeCount(hostDir, NOW), 0);
  assert.deepEqual(reserveAutoResume(hostDir, NOW), { allowed: true, count: 1 });
  assert.deepEqual(reserveAutoResume(hostDir, NOW + 1_000), { allowed: true, count: 2 });
  assert.deepEqual(reserveAutoResume(hostDir, NOW + 2_000), { allowed: true, count: 3 });
  assert.deepEqual(reserveAutoResume(hostDir, NOW + 3_000), { allowed: false, count: 3 });
  // A refused reservation writes nothing.
  assert.equal(JSON.parse(readText(autoResumesPath(hostDir))).length, 3);
  assert.equal(recentAutoResumeCount(hostDir, NOW + 3_000), 3);
  // Once the first falls out of the 5-minute window, one more is allowed, and old entries are dropped.
  const later = NOW + AUTO_RESUME_WINDOW_MS + 500;
  assert.equal(recentAutoResumeCount(hostDir, later), 2);
  assert.deepEqual(reserveAutoResume(hostDir, later), { allowed: true, count: 3 });
  assert.equal(JSON.parse(readText(autoResumesPath(hostDir))).length, 3);
  assert.deepEqual(reserveAutoResume(hostDir, later), { allowed: false, count: 3 });
  // A damaged reservation file counts as the cap, so it never lets extra resumes through.
  writeFileSync(autoResumesPath(hostDir), "{not json");
  assert.equal(recentAutoResumeCount(hostDir, later), AUTO_RESUME_CAP);
  assert.equal(reserveAutoResume(hostDir, later).allowed, false);
  writeFileSync(autoResumesPath(hostDir), JSON.stringify([1, 2]));
  assert.equal(recentAutoResumeCount(hostDir, later), AUTO_RESUME_CAP);
});

test("a reservation stamped a moment later than the reserver's clock still counts toward the cap", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rex-pack-resume-clock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (let i = 0; i < AUTO_RESUME_CAP; i++) assert.equal(reserveAutoResume(dir, NOW + 10).allowed, true);
  assert.deepEqual(reserveAutoResume(dir, NOW), { allowed: false, count: AUTO_RESUME_CAP });
});

test("reservers in separate processes never exceed the cap together", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rex-pack-resume-race-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const module = new URL("../src/host/resume.ts", import.meta.url).href;
  const script = `const { reserveAutoResume } = await import(${JSON.stringify(module)});
    process.stdout.write(JSON.stringify(reserveAutoResume(${JSON.stringify(dir)})));`;
  const runs = Array.from({ length: 6 }, () => new Promise<{ allowed: boolean }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script]);
    let out = "";
    let err = "";
    child.stdout.on("data", (data: Buffer) => { out += data.toString(); });
    child.stderr.on("data", (data: Buffer) => { err += data.toString(); });
    child.on("close", (code) => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err)));
  }));
  const results = await Promise.all(runs);
  assert.equal(results.filter((r) => r.allowed).length, AUTO_RESUME_CAP);
  assert.equal(recentAutoResumeCount(dir), AUTO_RESUME_CAP);
});

function readText(path: string): string {
  return readFileSync(path, "utf8");
}

test("P4-01: a request the provider's or host's death cancelled stays undelivered; only delivery, withdrawal, turn end or stop settle it", async () => {
  const { undeliveredRequests } = await import("../src/transports/host.ts");
  const request = { id: "r1", turn: 1, seq: 3, kind: "command", blocking: true, title: "Run", nativeId: "n", method: "m", nativeTurnId: null };
  const opened = { seq: 3, at: at(), type: "request.opened", request } as unknown as LogEvent;
  const resolved = (by: string) => ({ seq: 4, at: at(), type: "request.resolved", id: "r1", outcome: "cancel", by }) as unknown as LogEvent;
  assert.deepEqual(undeliveredRequests([opened]), ["r1"]);
  assert.deepEqual(undeliveredRequests([opened, resolved("death")]), ["r1"], "a death cancel never answered the request");
  for (const by of ["cli", "pane", "policy"]) assert.deepEqual(undeliveredRequests([opened, resolved(by)]), ["r1"], by);
  for (const by of ["provider", "turn_end", "stop"]) assert.deepEqual(undeliveredRequests([opened, resolved(by)]), [], by);
  const delivered = { seq: 5, at: at(), type: "request.delivered", turn: 1, id: "r1" } as unknown as LogEvent;
  assert.deepEqual(undeliveredRequests([opened, resolved("cli"), delivered]), []);
});

test("P4-11: a malformed final frame is skipped by a tolerant read; a corrupt interior frame still throws", async (t) => {
  const { readEvents } = await import("../src/host/eventlog.ts");
  const dir = mkdtempSync(join(tmpdir(), "rex-pack-torn-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const good = log().slice(0, 3).map((event) => JSON.stringify(event)).join("\n") + "\n";
  writeFileSync(join(dir, "events.jsonl"), `${good}{"seq":4,"at":"torn\n`);
  assert.throws(() => readEvents(dir));
  assert.equal(readEvents(dir, { tolerateTornTail: true }).length, 3);
  // Without its LF the torn frame was always ignored.
  writeFileSync(join(dir, "events.jsonl"), `${good}{"seq":4,"at":"torn`);
  assert.equal(readEvents(dir).length, 3);
  // A bad frame followed by a good one is corruption, tolerated or not.
  const [first, second, third] = good.trim().split("\n");
  writeFileSync(join(dir, "events.jsonl"), `${first}\n{broken\n${second}\n${third}\n`);
  assert.throws(() => readEvents(dir, { tolerateTornTail: true }));
});
