import type { Approvals } from "../config.ts";
import {
  MAX_CONTENT_WIDTH,
  MIN_LIVE_WIDTH,
  SPINNER_ASCII,
  SPINNER_UTF8,
  bold,
  countTrailingNewlines,
  cyan,
  dim,
  displayWidth,
  encodeGrantText,
  formatClock,
  formatDuration,
  green,
  red,
  renderBox,
  renderProgressBar,
  singleLine,
  trimDuplicateLeadingBlank,
  truncateWidth,
  wrapWidth,
  wrapWidthWithFirstLine,
  type RenderOptions,
} from "./format.ts";
import type { LogEvent, PendingRequest } from "./protocol.ts";
import type { Failure, ToolKind, ToolLines, ToolProgress, ToolTests } from "./session.ts";
import { shortenPath } from "./tool-summary.ts";

// Provider output is untrusted, including terminal control sequences.
export function safeText(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");
}

export function renderRequest(request: PendingRequest): string {
  const lines = [`┌ ${request.id} ${request.title}`];
  if (request.command) lines.push(request.command);
  if (request.cwd) lines.push(`Directory: ${request.cwd}`);
  if (request.paths?.length) lines.push(...request.paths);
  if (request.reason) lines.push(request.reason);
  const scope = request.scope;
  if (scope === "call") lines.push("For this tool call only.");
  if (scope === "turn") lines.push("For the rest of this turn.");
  for (const question of request.questions ?? []) lines.push(...questionLines(question));
  lines.push(`└ ${request.id}`);
  return safeText(lines.join("\n")) + "\n";
}

type Question = NonNullable<PendingRequest["questions"]>[number];

function questionLines(question: Question): string[] {
  return [question.text, ...(question.options?.length ? [question.options.join(" | ")] : [])];
}

export function renderQuestionPrompt(question: Question, index: number, total: number): string {
  const [text, ...options] = questionLines(question);
  return safeText([
    total > 1 ? `Question ${index + 1} of ${total}: ${text}` : text,
    ...options,
    question.secret ? "Type your answer and press Enter. Input is hidden." : "Type your answer and press Enter.",
    "Type /decline to decline or //decline to answer with /decline.",
  ].join("\n")) + "\n";
}

export function renderEvent(event: LogEvent): string {
  switch (event.type) {
    case "host.started": return `Host started (pid ${event.pid}${event.epoch > 1 ? `, epoch ${event.epoch}` : ""})`;
    case "provider.spawned": return `Provider started (pid ${event.pid})`;
    case "provider.spawn_unverified": return "Provider process identity could not be verified";
    case "session.ready": return `Ready${event.model ? ` · ${event.model}` : ""}${event.speed ? ` · speed ${event.speed}` : ""}`;
    case "session.identified": return "Provider session identified";
    case "session.failed": return event.failure.message;
    case "session.exited": return `Provider exited${event.code === null ? "" : ` (${event.code})`}`;
    case "turn.accepted": return `Turn ${event.turn} accepted (${event.by})`;
    case "turn.steered": return `Turn ${event.turn} steered (cli)`;
    case "turn.dispatching": return `Turn ${event.turn} dispatching (epoch ${event.epoch})`;
    case "turn.confirmed": return `Turn ${event.turn} confirmed (${event.evidence})`;
    case "turn.started": return `Turn ${event.turn} started`;
    case "turn.waiting": return event.reason === "usage_limit"
      ? `Turn ${event.turn} waiting for the usage limit to reset at ${event.resetAt} · ${event.failure.message}`
      : `Turn ${event.turn} retrying at ${event.resetAt} (attempt ${event.attempt}) · ${event.failure.message}`;
    case "turn.probed": return `Turn ${event.turn} probed after ${Math.round(event.quietMs / 1000)} s quiet: ${event.state}${event.detail ? ` · ${event.detail}` : ""}`;
    case "turn.ended": return `Turn ${event.turn} ${event.status}${event.model ? ` · ${event.model}` : ""}${event.speed ? ` · speed ${event.speed}` : ""}${event.speed_note ? ` · ${event.speed_note}` : ""}${event.interruptionReason ? ` · ${event.interruptionReason.replace(/_/g, " ")}` : ""}${event.failure ? ` · ${event.failure.message}` : ""}${event.held ? " · held for inspection" : ""}`;
    case "message": return event.text;
    case "tool": return `[${event.status}] ${event.title}`;
    case "model": return `Serving model: ${event.model}`;
    case "request.opened": return renderRequest(event.request).trimEnd();
    case "request.resolved": return `${event.id} ${event.outcome} (${event.by})`;
    case "request.delivered": return `${event.id} delivered to the provider`;
  }
}

export function renderEvents(events: LogEvent[]): string {
  return events.map((event) => `${event.seq} ${event.at} ${safeText(renderEvent(event))}`).join("\n");
}

/** Rex's pane status. `msg` is shown with the state (sent base64 so it can hold any text). */
export function statusOsc(state: "idle" | "working" | "blocked" | "done" | "error", msg?: string): string {
  const note = msg === undefined ? "" : `:msg=${Buffer.from(msg, "utf8").toString("base64")}`;
  return `\x1b]7501;state=${state}:app=rex-pack${note}\x1b\\`;
}

/** A reset time as a short wall clock ("3:37 PM"), with the date too when it is a day or more away. */
export function formatResetClock(iso: string, nowMs: number, timeZone?: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const far = ms - nowMs >= 20 * 60 * 60 * 1_000;
  const options: Intl.DateTimeFormatOptions = {
    hour: "numeric", minute: "2-digit", hour12: true,
    ...(far ? { weekday: "short", month: "short", day: "numeric" } : {}),
  };
  try {
    return new Intl.DateTimeFormat("en-US", { ...options, ...(timeZone ? { timeZone } : {}) }).format(ms);
  } catch {
    return new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }).format(ms) + " UTC";
  }
}

/** The one-line wait status: "⏳ Usage limit. Resumes at 3:37 PM (in 4m 12s)". */
export function waitingLine(waiting: WaitingView, nowMs: number, opts: Pick<RenderOptions, "utf8" | "timeZone">): string {
  const icon = opts.utf8 ? "⏳ " : "";
  const left = formatDuration(Math.max(0, waiting.resetAtMs - nowMs));
  if (waiting.reason === "usage_limit") {
    return `${icon}Usage limit. Resumes at ${formatResetClock(new Date(waiting.resetAtMs).toISOString(), nowMs, opts.timeZone)} (in ${left})`;
  }
  return `${icon}Retrying in ${left} (attempt ${waiting.attempt})`;
}

// --- Structured worker pane view state and renderers ---

export interface HeaderInfo {
  worker: string;
  label?: string | undefined;
  provider: string;
  model: string | null;
  effort: string | null;
  /** Requested speed while speedPending, else the provider-confirmed speed. */
  speed?: string | null | undefined;
  speedPending?: boolean | undefined;
  approvals: Approvals;
  workdir: string;
  branch: string | null;
}

export interface InProgressAction {
  id: string;
  kind?: ToolKind | undefined;
  summary?: string | undefined;
  paths?: string[] | undefined;
  startedAtMs: number;
  progress?: ToolProgress | undefined;
}

export interface FinishedAction {
  id: string;
  kind?: ToolKind | undefined;
  summary?: string | undefined;
  failed: boolean;
  noMatches?: boolean | undefined;
  paths?: string[] | undefined;
  exitCode?: number | undefined;
  durationMs?: number | undefined;
  lines?: ToolLines | undefined;
  tests?: ToolTests | undefined;
}

export interface FinishOutcome {
  status: "completed" | "interrupted" | "failed";
  reportSaved: boolean;
  failure?: Failure | undefined;
  durationMs: number | null;
}

export type CommitItem =
  | { kind: "header"; header: HeaderInfo }
  | { kind: "turn"; turn: number; at: string }
  | { kind: "narration"; text: string }
  | { kind: "action"; action: FinishedAction; leadingBlank?: true }
  | { kind: "resolved"; id: string; outcome: string; by: string; leadingBlank?: true }
  | { kind: "finish"; outcome: FinishOutcome }
  | { kind: "notice"; text: string; leadingBlank?: true };

/** A turn the host will continue by itself once `resetAtMs` passes. */
export interface WaitingView {
  reason: "usage_limit" | "backoff";
  resetAtMs: number;
  attempt: number;
}

export interface ViewState {
  header: HeaderInfo;
  headerPrinted: boolean;
  phase: "starting" | "ready" | "working" | "waiting" | "blocked" | "done" | "failed" | "exited";
  /** Set while phase is "waiting". */
  waiting?: WaitingView | undefined;
  hostStartedAtMs: number | null;
  turn: number | null;
  turnStartedAtMs: number | null;
  actionCount: number;
  inProgress: Map<string, InProgressAction>;
  completedIds: Set<string>;
  lastActionLabel: string | null;
  responding: boolean;
  afterNarration: boolean;
  pendingRequests: Map<string, PendingRequest>;
}

const KIND_EMOJI: Record<ToolKind, string> = {
  read: "📖",
  edit: "✏️",
  run: "⚡",
  search: "🔎",
  test: "🧪",
  web: "🌐",
  agent: "🤖",
  other: "🔧",
};

function resolveWidth(opts: RenderOptions): number {
  return opts.width ?? 80;
}

function contentWidthOf(opts: RenderOptions): number {
  return Math.max(1, Math.min(Math.floor(resolveWidth(opts)), MAX_CONTENT_WIDTH));
}

function hasBlockingRequest(pending: ReadonlyMap<string, PendingRequest>): boolean {
  for (const req of pending.values()) {
    if (req.blocking && req.kind !== "elicitation") return true;
  }
  return false;
}

function providerLabel(provider: string): string {
  const clean = singleLine(provider);
  if (clean === "codex") return "Codex";
  if (clean === "claude") return "Claude";
  if (clean === "grok") return "Grok";
  if (clean === "opencode") return "OpenCode";
  if (clean === "muse") return "Muse";
  return clean.length > 0 ? clean[0]!.toUpperCase() + clean.slice(1) : "Provider";
}

function shortenSummaryPaths(
  kind: ToolKind | undefined,
  summary: string,
  paths: ReadonlyArray<string> | undefined,
  workdir?: string,
  home?: string,
): string {
  let result = singleLine(summary);
  if (paths && paths.length > 0 && (workdir || home)) {
    const sorted = [...paths].sort((a, b) => b.length - a.length);
    for (const p of sorted) {
      const cleanPath = singleLine(p);
      if (cleanPath.length === 0) continue;
      const short = shortenPath(cleanPath, workdir, home);
      if (short !== cleanPath && result.includes(cleanPath)) {
        result = result.split(cleanPath).join(short);
      }
    }
    return singleLine(result);
  }
  if (!workdir && !home) return result;
  if (kind === "read") {
    const rangeMatch = /^(.+?)( L\d+-\d+)$/.exec(result);
    if (rangeMatch?.[1] && rangeMatch[2]) {
      return `${shortenPath(rangeMatch[1], workdir, home)}${rangeMatch[2]}`;
    }
    return shortenPath(result, workdir, home);
  }
  if (kind === "edit") {
    if (result.startsWith("Deleted ")) {
      return `Deleted ${shortenPath(result.slice("Deleted ".length), workdir, home)}`;
    }
    const moveIdx = result.startsWith("Moved ") ? result.indexOf(" -> ") : -1;
    if (moveIdx > 6) {
      const from = result.slice(6, moveIdx);
      const to = result.slice(moveIdx + 4);
      return `Moved ${shortenPath(from, workdir, home)} -> ${shortenPath(to, workdir, home)}`;
    }
    const multiMatch = /^(.+?)( \(\+\d+ files?\))$/.exec(result);
    if (multiMatch?.[1] && multiMatch[2]) {
      return `${shortenPath(multiMatch[1], workdir, home)}${multiMatch[2]}`;
    }
    return shortenPath(result, workdir, home);
  }
  if (kind === "search") {
    if (result.startsWith("files in ")) {
      return `files in ${shortenPath(result.slice("files in ".length), workdir, home)}`;
    }
    if (result.startsWith("in ")) {
      return `in ${shortenPath(result.slice("in ".length), workdir, home)}`;
    }
  }
  return result;
}

function formatTestCounts(tests: ToolTests): string | undefined {
  const parts: string[] = [];
  if (tests.failed !== undefined && tests.failed > 0) parts.push(`${tests.failed} failed`);
  if (tests.passed !== undefined && (tests.passed > 0 || (tests.failed ?? 0) === 0 && (tests.skipped ?? 0) === 0)) {
    parts.push(`${tests.passed} passed`);
  }
  if (tests.skipped !== undefined && tests.skipped > 0) parts.push(`${tests.skipped} skipped`);
  if (parts.length === 0 && tests.total !== undefined) parts.push(`${tests.total} tests`);
  return parts.length > 0 ? parts.join(", ") : undefined;
}

function completedVerbPhrase(
  kind: ToolKind | undefined,
  shortSummary: string | undefined,
  tests: ToolTests | undefined,
  sep: string,
): string {
  if (kind === undefined) return "Ran tool";
  const hasSummary = shortSummary !== undefined && shortSummary.length > 0;
  switch (kind) {
    case "read":
      return hasSummary ? `Read ${shortSummary}` : "Read file";
    case "edit":
      if (!hasSummary) return "Edited file";
      return /^(?:Deleted|Moved) /.test(shortSummary) ? shortSummary : `Edited ${shortSummary}`;
    case "run":
      return hasSummary ? `Ran ${shortSummary}` : "Ran command";
    case "search":
      return hasSummary ? `Searched ${shortSummary}` : "Searched";
    case "test": {
      const parts = ["Ran tests"];
      if (hasSummary) parts.push(shortSummary);
      const counts = tests ? formatTestCounts(tests) : undefined;
      if (counts) parts.push(counts);
      return parts.join(sep);
    }
    case "web":
      return hasSummary ? `Fetched ${shortSummary}` : "Searched web";
    case "agent":
      return hasSummary ? `Delegated ${shortSummary}` : "Delegated";
    case "other":
      if (!hasSummary) return "Ran tool";
      return shortSummary === "Thinking" || shortSummary === "Switching mode"
        ? shortSummary
        : `Ran ${shortSummary}`;
  }
}

function inProgressVerbPhrase(
  kind: ToolKind | undefined,
  shortSummary: string | undefined,
  sep: string,
): string {
  if (kind === undefined) return "Running tool";
  const hasSummary = shortSummary !== undefined && shortSummary.length > 0;
  switch (kind) {
    case "read":
      return hasSummary ? `Reading ${shortSummary}` : "Reading file";
    case "edit":
      return hasSummary ? `Editing ${shortSummary}` : "Editing file";
    case "run":
      return hasSummary ? `Running ${shortSummary}` : "Running command";
    case "search":
      return hasSummary ? `Searching ${shortSummary}` : "Searching";
    case "test":
      return hasSummary ? `Running tests${sep}${shortSummary}` : "Running tests";
    case "web":
      return hasSummary ? `Fetching ${shortSummary}` : "Searching web";
    case "agent":
      return hasSummary ? `Delegating ${shortSummary}` : "Delegating";
    case "other":
      if (!hasSummary) return "Running tool";
      return shortSummary === "Thinking" || shortSummary === "Switching mode"
        ? shortSummary
        : `Running ${shortSummary}`;
  }
}

export function createViewState(header: HeaderInfo): ViewState {
  return {
    header: { ...header },
    headerPrinted: false,
    phase: "starting",
    hostStartedAtMs: null,
    turn: null,
    turnStartedAtMs: null,
    actionCount: 0,
    inProgress: new Map(),
    completedIds: new Set(),
    lastActionLabel: null,
    responding: false,
    afterNarration: false,
    pendingRequests: new Map(),
  };
}

export function reduceEvent(
  state: ViewState,
  event: LogEvent,
): { state: ViewState; commit: CommitItem[] } {
  switch (event.type) {
    case "host.started": {
      const atMs = Date.parse(event.at);
      return {
        state: {
          ...state,
          hostStartedAtMs: Number.isNaN(atMs) ? state.hostStartedAtMs : atMs,
        },
        commit: [],
      };
    }

    case "provider.spawned":
    case "provider.spawn_unverified":
    case "session.identified":
    case "turn.dispatching":
    case "turn.confirmed":
    case "turn.steered":
    case "turn.started":
    case "request.delivered":
      return { state, commit: [] };

    case "session.ready": {
      const header: HeaderInfo = {
        ...state.header,
        model: event.model ?? state.header.model,
        speed: event.speed ?? null,
        speedPending: false,
      };
      const commit: CommitItem[] = state.headerPrinted ? [] : [{ kind: "header", header }];
      return {
        state: {
          ...state,
          header,
          headerPrinted: true,
          afterNarration: state.headerPrinted ? state.afterNarration : false,
          phase: hasBlockingRequest(state.pendingRequests) ? "blocked" : "ready",
        },
        commit,
      };
    }

    case "session.failed": {
      const commit: CommitItem[] = [];
      if (!state.headerPrinted) commit.push({ kind: "header", header: state.header });
      commit.push({
        kind: "finish",
        outcome: {
          status: "failed",
          reportSaved: false,
          failure: event.failure,
          durationMs: null,
        },
      });
      return {
        state: {
          ...state,
          headerPrinted: true,
          phase: "failed",
          inProgress: new Map(),
          responding: false,
          afterNarration: false,
        },
        commit,
      };
    }

    case "turn.accepted": {
      const atMs = Date.parse(event.at);
      return {
        state: {
          ...state,
          waiting: undefined,
          turn: event.turn,
          turnStartedAtMs: Number.isNaN(atMs) ? null : atMs,
          phase: hasBlockingRequest(state.pendingRequests) ? "blocked" : "working",
          actionCount: 0,
          inProgress: new Map(),
          completedIds: new Set(),
          lastActionLabel: null,
          responding: false,
          afterNarration: false,
        },
        commit: [{ kind: "turn", turn: event.turn, at: event.at }],
      };
    }

    case "model":
      return {
        state: {
          ...state,
          header: { ...state.header, model: event.model },
        },
        commit: [],
      };

    case "message": {
      const hasText = event.text.trim().length > 0;
      const nextState: ViewState = state.responding || (hasText && !state.afterNarration)
        ? { ...state, responding: false, afterNarration: hasText ? true : state.afterNarration }
        : state;
      const commit: CommitItem[] = hasText
        ? [{ kind: "narration", text: event.text }]
        : [];
      return { state: nextState, commit };
    }

    case "tool": {
      const atMs = Date.parse(event.at);
      if (event.status === "started") {
        if (state.completedIds.has(event.id)) return { state, commit: [] };
        const inProgress = new Map(state.inProgress);
        const prev = inProgress.get(event.id);
        const nextAction: InProgressAction = {
          id: event.id,
          startedAtMs: prev !== undefined ? prev.startedAtMs : (Number.isNaN(atMs) ? 0 : atMs),
        };
        const kind = event.kind ?? prev?.kind;
        const summary = event.summary ?? prev?.summary;
        const paths = event.paths ?? prev?.paths;
        const progress = event.progress ?? prev?.progress;
        if (kind !== undefined) nextAction.kind = kind;
        if (summary !== undefined) nextAction.summary = summary;
        if (paths !== undefined) nextAction.paths = paths;
        if (progress !== undefined) nextAction.progress = progress;
        if (prev !== undefined) inProgress.delete(event.id);
        inProgress.set(event.id, nextAction);
        return {
          state: {
            ...state,
            inProgress,
            responding: false,
          },
          commit: [],
        };
      }

      // Terminal tool frame ("completed" | "failed")
      if (state.completedIds.has(event.id)) return { state, commit: [] };
      const completedIds = new Set(state.completedIds);
      completedIds.add(event.id);
      const inProgress = new Map(state.inProgress);
      const prev = inProgress.get(event.id);
      inProgress.delete(event.id);

      const durationMs = event.durationMs
        ?? (prev !== undefined && !Number.isNaN(atMs) ? Math.max(0, atMs - prev.startedAtMs) : undefined);
      const kind = event.kind ?? prev?.kind;
      const noMatches = event.noMatches === true;
      const failed = !noMatches && (event.status === "failed" || (event.exitCode !== undefined && event.exitCode !== 0));
      const summary = event.summary ?? prev?.summary;
      const paths = event.paths ?? prev?.paths;

      const action: FinishedAction = { id: event.id, failed };
      if (kind !== undefined) action.kind = kind;
      if (summary !== undefined) action.summary = summary;
      if (paths !== undefined) action.paths = paths;
      if (noMatches) action.noMatches = true;
      if (event.exitCode !== undefined) action.exitCode = event.exitCode;
      if (durationMs !== undefined) action.durationMs = durationMs;
      if (event.lines !== undefined) action.lines = event.lines;
      if (event.tests !== undefined) action.tests = event.tests;

      const shortSummary = summary !== undefined
        ? shortenSummaryPaths(kind, summary, paths, state.header.workdir)
        : undefined;
      const lastActionLabel = completedVerbPhrase(kind, shortSummary, undefined, " ");
      const actionCommit: CommitItem = state.afterNarration
        ? { kind: "action", action, leadingBlank: true }
        : { kind: "action", action };

      return {
        state: {
          ...state,
          inProgress,
          completedIds,
          actionCount: state.actionCount + 1,
          lastActionLabel,
          responding: false,
          afterNarration: false,
        },
        commit: [actionCommit],
      };
    }

    case "request.opened": {
      const pendingRequests = new Map(state.pendingRequests);
      pendingRequests.set(event.request.id, event.request);
      const phase = event.request.blocking && event.request.kind !== "elicitation"
        ? "blocked"
        : state.phase;
      return {
        state: {
          ...state,
          pendingRequests,
          phase,
          afterNarration: event.request.kind !== "elicitation" ? false : state.afterNarration,
        },
        commit: [],
      };
    }

    case "request.resolved": {
      if (!state.pendingRequests.has(event.id)) {
        return { state, commit: [] };
      }
      const pendingRequests = new Map(state.pendingRequests);
      pendingRequests.delete(event.id);
      let phase = state.phase;
      if (hasBlockingRequest(pendingRequests)) {
        phase = "blocked";
      } else if (state.phase !== "done" && state.phase !== "failed" && state.phase !== "exited") {
        if (state.turn !== null) {
          phase = "working";
        } else if (state.phase === "blocked") {
          phase = state.headerPrinted ? "ready" : "starting";
        }
      }
      const resolvedCommit: CommitItem = state.afterNarration
        ? { kind: "resolved", id: event.id, outcome: event.outcome, by: event.by, leadingBlank: true }
        : { kind: "resolved", id: event.id, outcome: event.outcome, by: event.by };
      return {
        state: {
          ...state,
          pendingRequests,
          phase,
          afterNarration: false,
        },
        commit: [resolvedCommit],
      };
    }

    case "turn.ended": {
      const atMs = Date.parse(event.at);
      const durationMs = state.turnStartedAtMs !== null && !Number.isNaN(atMs)
        ? Math.max(0, atMs - state.turnStartedAtMs)
        : null;
      const outcome: FinishOutcome = {
        status: event.status,
        reportSaved: event.report !== null,
        durationMs,
      };
      if (event.failure !== undefined) outcome.failure = event.failure;
      return {
        state: {
          ...state,
          inProgress: new Map(),
          completedIds: new Set(),
          responding: false,
          afterNarration: false,
          waiting: undefined,
          phase: event.status === "completed" ? "done" : "failed",
        },
        commit: [{ kind: "finish", outcome }],
      };
    }

    case "turn.waiting": {
      const resetAtMs = Date.parse(event.resetAt);
      const text = event.reason === "usage_limit"
        ? `Usage limit reached: ${event.failure.message}. The turn continues by itself once it resets.`
        : `${event.failure.message}. Retrying (attempt ${event.attempt}).`;
      return {
        state: {
          ...state,
          inProgress: new Map(),
          responding: false,
          afterNarration: false,
          phase: "waiting",
          waiting: { reason: event.reason, resetAtMs: Number.isNaN(resetAtMs) ? 0 : resetAtMs, attempt: event.attempt },
        },
        commit: [state.afterNarration ? { kind: "notice", text, leadingBlank: true } : { kind: "notice", text }],
      };
    }

    case "turn.probed": {
      const quiet = formatDuration(event.quietMs);
      const text = `No activity for ${quiet}; the provider reports the turn ${event.state}${event.detail ? ` (${event.detail})` : ""}.`;
      return {
        state: state.afterNarration ? { ...state, afterNarration: false } : state,
        commit: [state.afterNarration ? { kind: "notice", text, leadingBlank: true } : { kind: "notice", text }],
      };
    }

    case "session.exited":
      return {
        state: {
          ...state,
          phase: "exited",
          responding: false,
        },
        commit: [],
      };
  }
}

export function reduceNotice(
  state: ViewState,
  text: string,
): { state: ViewState; commit: CommitItem[] } {
  const notice: CommitItem = state.afterNarration
    ? { kind: "notice", text, leadingBlank: true }
    : { kind: "notice", text };
  return {
    state: state.afterNarration ? { ...state, afterNarration: false } : state,
    commit: [notice],
  };
}

export function renderHeader(header: HeaderInfo, opts: RenderOptions): string {
  const sep = opts.utf8 ? "  ·  " : " | ";
  const worker = singleLine(header.worker);
  const label = header.label ? singleLine(header.label) : undefined;
  const prov = providerLabel(header.provider);
  const model = header.model ? singleLine(header.model) : null;
  const effort = header.effort ? singleLine(header.effort) : null;
  const speed = header.speed ? singleLine(header.speed) : null;
  const dir = singleLine(shortenPath(header.workdir, undefined, opts.home));
  const branch = header.branch ? singleLine(header.branch) : null;

  const line1Parts: string[] = [
    `${opts.utf8 ? "🤖 " : ""}${bold(worker, opts.color)}${label ? dim(` (${label})`, opts.color) : ""}`,
    `${prov}${model ? ` ${cyan(model, opts.color)}` : ""}`,
  ];
  if (effort) line1Parts.push(`${opts.utf8 ? "🧠 " : ""}${effort}`);
  if (speed) line1Parts.push(`${opts.utf8 ? "⚡ " : ""}${speed}${header.speedPending ? " (requested)" : ""}`);
  line1Parts.push(`${opts.utf8 ? "🛡️ " : ""}${header.approvals} approvals`);

  // Keep the branch visible: drop leading folder segments before the line gets truncated.
  const branchPart = branch ? `${sep}${opts.utf8 ? "🌿 " : ""}${branch}` : "";
  const dirRoom = Math.min(Math.floor(resolveWidth(opts)), MAX_CONTENT_WIDTH) - 4
    - displayWidth(`${opts.utf8 ? "📁 " : ""}${branchPart}`);
  const line2Parts: string[] = [`${opts.utf8 ? "📁 " : ""}${fitPathTail(dir, dirRoom, opts.utf8)}`];
  if (branch) line2Parts.push(`${opts.utf8 ? "🌿 " : ""}${cyan(branch, opts.color)}`);

  return renderBox([line1Parts.join(sep), line2Parts.join(sep)], {
    width: opts.width,
    utf8: opts.utf8,
    color: opts.color,
    borderColor: "dim",
    wrap: false,
    fit: true,
  });
}

function fitPathTail(path: string, room: number, utf8: boolean): string {
  if (displayWidth(path) <= room) return path;
  const ellipsis = utf8 ? "…" : "...";
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) {
    const tail = `${ellipsis}/${parts.slice(i).join("/")}`;
    if (displayWidth(tail) <= room) return tail;
  }
  return path; // The box truncates it.
}

export function renderTurnHeader(turn: number, at: string, opts: RenderOptions): string {
  const contentWidth = contentWidthOf(opts);
  const clock = formatClock(at, opts.timeZone);
  const marker = opts.utf8 ? "▶" : ">";
  const sep = opts.utf8 ? " · " : " | ";
  const line = ` ${cyan(marker, opts.color)} ${bold(`Turn ${turn}`, opts.color)}${dim(`${sep}${clock}`, opts.color)}`;
  return `\n${truncateWidth(line, contentWidth, opts.utf8)}`;
}

export function renderNarration(text: string, opts: RenderOptions): string {
  if (text.trim().length === 0) return "";
  const contentWidth = contentWidthOf(opts);

  if (contentWidth >= 24) {
    const prefix = opts.utf8 ? "   💬 " : "  > ";
    const indent = displayWidth(prefix);
    const pad = " ".repeat(indent);
    const wrapped = wrapWidth(text, contentWidth - indent);
    return wrapped.map((line, index) => {
      if (index === 0) return `${prefix}${line}`;
      return line.length === 0 ? "" : `${pad}${line}`;
    }).join("\n");
  }

  if (contentWidth >= 12) {
    const prefix = opts.utf8 ? "💬 " : "> ";
    const prefixWidth = displayWidth(prefix);
    const wrapped = wrapWidthWithFirstLine(text, contentWidth - prefixWidth, contentWidth);
    return wrapped.map((line, index) => (index === 0 ? `${prefix}${line}` : line)).join("\n");
  }

  return wrapWidth(text, contentWidth).join("\n");
}

function formatDiffMetric(lines: ToolLines, opts: RenderOptions): string {
  const minus = opts.utf8 ? "−" : "-";
  const parts: string[] = [];
  if (lines.added > 0 || lines.removed === 0) {
    parts.push(green(`+${lines.added}`, opts.color));
  }
  if (lines.removed > 0 || lines.added === 0) {
    parts.push(red(`${minus}${lines.removed}`, opts.color));
  }
  return parts.join(" ");
}

export function renderAction(action: FinishedAction, opts: RenderOptions): string {
  const contentWidth = contentWidthOf(opts);
  const indent = contentWidth >= 24 ? "   " : "";
  const noMatches = action.noMatches === true;
  const failed = noMatches ? false : action.failed;
  const statusBadge = opts.utf8
    ? (failed ? "❌" : "✅")
    : (failed ? red("[fail]", opts.color) : green("[ok]", opts.color));
  const kindPrefix = opts.utf8
    ? `${action.kind !== undefined ? KIND_EMOJI[action.kind] : "🔧"} `
    : "";
  const sep = opts.utf8 ? " · " : " | ";
  const shortSummary = action.summary !== undefined
    ? shortenSummaryPaths(action.kind, action.summary, action.paths, opts.workdir, opts.home)
    : undefined;
  const phrase = completedVerbPhrase(action.kind, shortSummary, action.tests, sep);
  const noMatchesSuffix = noMatches ? dim(`${sep}no matches`, opts.color) : "";
  const left = `${indent}${statusBadge} ${kindPrefix}${phrase}${noMatchesSuffix}`;

  const diffPart = action.lines !== undefined ? formatDiffMetric(action.lines, opts) : undefined;
  const exitPart = !noMatches && action.exitCode !== undefined && action.exitCode !== 0
    ? red(`exit ${action.exitCode}`, opts.color)
    : undefined;
  const durPart = action.durationMs !== undefined && action.durationMs >= 100
    ? dim(formatDuration(action.durationMs), opts.color)
    : undefined;

  // Drop priority when narrow: diff lines first, then duration, keeping exit code last.
  const candidates: string[][] = [];
  const full = [diffPart, exitPart, durPart].filter((x): x is string => x !== undefined);
  const noDiff = [exitPart, durPart].filter((x): x is string => x !== undefined);
  const exitOnly = [exitPart].filter((x): x is string => x !== undefined);
  if (full.length > 0) candidates.push(full);
  if (noDiff.length > 0 && noDiff.length !== full.length) candidates.push(noDiff);
  if (exitOnly.length > 0 && exitOnly.length !== noDiff.length) candidates.push(exitOnly);

  const leftWidth = displayWidth(left);
  const minLeft = Math.min(leftWidth, 12);

  for (const candidate of candidates) {
    const right = candidate.join("  ");
    const rightWidth = displayWidth(right);
    if (rightWidth >= contentWidth) continue;
    if (minLeft + 2 + rightWidth > contentWidth) continue;
    const maxLeft = contentWidth - 2 - rightWidth;
    const fittedLeft = leftWidth > maxLeft ? truncateWidth(left, maxLeft, opts.utf8) : left;
    const gap = Math.max(2, contentWidth - displayWidth(fittedLeft) - rightWidth);
    return `${fittedLeft}${" ".repeat(gap)}${right}`;
  }

  return truncateWidth(left, contentWidth, opts.utf8);
}

export function renderRequestCard(
  request: PendingRequest,
  opts: RenderOptions & { questionFollows?: boolean | undefined },
): string {
  const isQuestion = request.kind === "question";
  const icon = opts.utf8 ? "✋ " : "! ";
  const sep = opts.utf8 ? " · " : " | ";
  const title = `${icon}${isQuestion ? "Question" : "Approval needed"}${sep}${singleLine(request.id)}`;

  const body: string[] = [encodeGrantText(request.title)];
  if (request.command) body.push(`${opts.utf8 ? "⚡ " : "$ "}${encodeGrantText(request.command)}`);
  if (request.cwd) body.push(`${opts.utf8 ? "📁 " : "cwd: "}${encodeGrantText(request.cwd)}`);
  if (request.paths?.length) body.push(...request.paths.map(encodeGrantText));
  if (request.reason) body.push(`${opts.utf8 ? "💡 " : "reason: "}${encodeGrantText(request.reason)}`);
  if (request.scope === "call") body.push("For this tool call only.");
  if (request.scope === "turn") body.push("For the rest of this turn.");

  if (!opts.questionFollows && request.questions?.length) {
    for (const question of request.questions) {
      body.push(...questionLines(question));
    }
  }

  if (!opts.questionFollows) {
    body.push("");
    if (isQuestion) {
      body.push(opts.utf8 ? "⌨️  n [reason] to decline" : "n [reason] to decline");
    } else {
      body.push(opts.utf8 ? "⌨️  y to approve  ·  n [reason] to decline" : "y to approve | n [reason] to decline");
    }
  }

  return "\n" + renderBox(body, {
    width: opts.width,
    utf8: opts.utf8,
    color: opts.color,
    title,
    borderColor: "yellow",
    wrap: true,
    preserveSpaces: true,
  }) + "\n\n";
}

export function renderFinishCard(outcome: FinishOutcome, opts: RenderOptions): string {
  const sep = opts.utf8 ? " · " : " | ";
  const dur = outcome.durationMs !== null ? formatDuration(outcome.durationMs) : null;

  if (outcome.status === "completed") {
    const badge = opts.utf8 ? "🎉 Done" : "DONE";
    const report = outcome.reportSaved ? "report saved" : "no report";
    const parts = [green(badge, opts.color), report];
    if (dur !== null) parts.push(dim(dur, opts.color));
    return renderBox([parts.join(sep)], {
      width: opts.width,
      utf8: opts.utf8,
      color: opts.color,
      borderColor: "green",
      wrap: false,
      fit: true,
    });
  }

  if (outcome.status === "interrupted") {
    const badge = opts.utf8 ? "⏹ Interrupted" : "INTERRUPTED";
    const parts = [badge];
    if (dur !== null) parts.push(dim(dur, opts.color));
    const lines = [parts.join(sep)];
    if (outcome.failure?.message) lines.push(singleLine(outcome.failure.message));
    return renderBox(lines, {
      width: opts.width,
      utf8: opts.utf8,
      color: opts.color,
      borderColor: "yellow",
      fit: true,
      wrap: false,
    });
  }

  const badge = opts.utf8 ? "💥 Failed" : "FAILED";
  const parts = [badge];
  if (outcome.failure) {
    parts.push(singleLine(outcome.failure.class));
    parts.push(singleLine(outcome.failure.message));
  } else if (dur !== null) {
    parts.push(dur);
  }
  const lines = [parts.join(sep)];
  if (outcome.failure?.resetAt) {
    lines.push(`Resets at ${singleLine(outcome.failure.resetAt)}`);
  }
  return renderBox(lines, {
    width: opts.width,
    utf8: opts.utf8,
    color: opts.color,
    borderColor: "red",
    fit: true,
    wrap: true,
  });
}

function selectActiveInProgress(inProgress: ReadonlyMap<string, InProgressAction>): InProgressAction | undefined {
  let latestWithProgress: InProgressAction | undefined;
  let latestAny: InProgressAction | undefined;
  for (const entry of inProgress.values()) {
    latestAny = entry;
    if (entry.progress !== undefined) latestWithProgress = entry;
  }
  return latestWithProgress ?? latestAny;
}

export function renderLiveFooter(
  state: ViewState,
  frame: number,
  nowMs: number,
  opts: RenderOptions,
): string | null {
  if (state.phase !== "starting" && state.phase !== "working" && state.phase !== "waiting") return null;
  if (opts.width === undefined || opts.width < MIN_LIVE_WIDTH) return null;

  const maxWidth = Math.floor(opts.width) - 1;
  if (state.phase === "waiting") {
    if (!state.waiting) return null;
    return truncateWidth(` ${waitingLine(state.waiting, nowMs, opts)}`, maxWidth, opts.utf8);
  }
  const spinnerFrames = opts.utf8 ? SPINNER_UTF8 : SPINNER_ASCII;
  const idx = ((Math.floor(frame) % spinnerFrames.length) + spinnerFrames.length) % spinnerFrames.length;
  const spin = spinnerFrames[idx]!;
  const sep = opts.utf8 ? " · " : " | ";
  const timerIcon = opts.utf8 ? "⏱️ " : "";

  if (state.phase === "starting") {
    const worker = singleLine(state.header.worker);
    const elapsed = state.hostStartedAtMs !== null
      ? `${sep}${timerIcon}${formatDuration(Math.max(0, nowMs - state.hostStartedAtMs))}`
      : "";
    const line = ` ${cyan(spin, opts.color)} starting ${worker}${dim(elapsed, opts.color)}`;
    return truncateWidth(line, maxWidth, opts.utf8);
  }

  const active = selectActiveInProgress(state.inProgress);
  const workdir = opts.workdir ?? state.header.workdir;
  let statusPart: string;
  if (active !== undefined) {
    const emojiPrefix = opts.utf8 ? `${active.kind !== undefined ? KIND_EMOJI[active.kind] : "🔧"} ` : "";
    const shortSummary = active.summary !== undefined
      ? shortenSummaryPaths(active.kind, active.summary, active.paths, workdir, opts.home)
      : undefined;
    const phrase = inProgressVerbPhrase(active.kind, shortSummary, sep);
    const extra = state.inProgress.size > 1 ? ` (+${state.inProgress.size - 1})` : "";
    statusPart = `${emojiPrefix}${phrase}${extra}`;
  } else if (state.responding) {
    statusPart = opts.utf8 ? "responding…" : "responding...";
  } else if (state.lastActionLabel) {
    statusPart = `working${sep}${singleLine(state.lastActionLabel)}`;
  } else {
    statusPart = "working";
  }

  const turnElapsed = state.turnStartedAtMs !== null
    ? formatDuration(Math.max(0, nowMs - state.turnStartedAtMs))
    : "0.0s";
  const actionsText = state.actionCount === 1 ? "1 action" : `${state.actionCount} actions`;

  let progressPart = "";
  if (active?.progress !== undefined) {
    const p = active.progress;
    const bar = renderProgressBar(p.current, p.total, 8, opts.utf8);
    const label = p.label ? `${singleLine(p.label)} ` : "";
    const counts = p.total !== undefined ? `${p.current}/${p.total}` : `${p.current}`;
    progressPart = `${sep}${bar} ${label}${counts}`;
  }

  const line = ` ${cyan(spin, opts.color)} ${statusPart}${dim(`${sep}${timerIcon}${turnElapsed}${sep}${actionsText}`, opts.color)}${progressPart}`;
  return truncateWidth(line, maxWidth, opts.utf8);
}

export function renderCommit(item: CommitItem, opts: RenderOptions): string {
  switch (item.kind) {
    case "header":
      return renderHeader(item.header, opts) + "\n";
    case "turn":
      return renderTurnHeader(item.turn, item.at, opts) + "\n";
    case "narration":
      return renderNarration(item.text, opts) + "\n";
    case "action":
      return (item.leadingBlank ? "\n" : "") + renderAction(item.action, opts) + "\n";
    case "resolved": {
      const contentWidth = contentWidthOf(opts);
      const indent = contentWidth >= 24 ? "   " : "";
      const icon = opts.utf8
        ? (item.outcome === "approve" || item.outcome === "answer" ? "✓ " : "✕ ")
        : "";
      const line = `${indent}${icon}${singleLine(item.id)} ${singleLine(item.outcome)} (${singleLine(item.by)})`;
      return (item.leadingBlank ? "\n" : "") + dim(truncateWidth(line, contentWidth, opts.utf8), opts.color) + "\n";
    }
    case "finish":
      return "\n" + renderFinishCard(item.outcome, opts) + "\n";
    case "notice": {
      const wrapped = wrapWidth(item.text, contentWidthOf(opts));
      return (item.leadingBlank ? "\n" : "") + wrapped.map((line) => dim(line, opts.color)).join("\n") + "\n";
    }
  }
}

export function renderTranscript(
  header: HeaderInfo,
  events: ReadonlyArray<LogEvent>,
  opts?: Partial<RenderOptions>,
): string {
  const resolved: RenderOptions = {
    width: opts?.width ?? 80,
    color: opts?.color ?? false,
    utf8: opts?.utf8 ?? true,
    workdir: opts?.workdir ?? header.workdir,
    home: opts?.home,
    timeZone: opts?.timeZone,
  };

  let state = createViewState(header);
  const chunks: string[] = [];
  let trailingNewlines = 0;
  const pushChunk = (chunk: string): void => {
    if (chunk.length === 0) return;
    const normalized = trimDuplicateLeadingBlank(trailingNewlines, chunk);
    if (normalized.length === 0) return;
    chunks.push(normalized);
    trailingNewlines = countTrailingNewlines(trailingNewlines, normalized);
  };
  for (const event of events) {
    const res = reduceEvent(state, event);
    state = res.state;
    for (const item of res.commit) {
      pushChunk(renderCommit(item, resolved));
    }
    if (event.type === "request.opened" && event.request.kind !== "elicitation") {
      pushChunk(renderRequestCard(event.request, resolved));
    }
  }
  return chunks.join("");
}
