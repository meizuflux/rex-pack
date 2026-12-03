// Terminal output for `rex-pack update`: the plan, the live progress frame, and the final summary,
// plus a live display that redraws in an interactive terminal and appends plain lines everywhere
// else. Renderers are pure; only createLiveDisplay writes.
//
// Plain mode (NO_COLOR, --no-color, --ascii, TERM=dumb, or stdout not a TTY) is ASCII only and never
// writes an escape sequence, so logs and pipes get stable, append-only text.

import {
  MAX_CONTENT_WIDTH, SPINNER_ASCII, SPINNER_UTF8, bold, displayWidth, dim, formatDuration, green, paint, red,
  renderProgressBar, singleLine, truncateWidth, wrapWidthLossless, wrapWidthWithFirstLine,
} from "../host/format.ts";
import { PaneWriter } from "../host/tty.ts";
import { hostKey, type ExecutedUpdateReport, type UpdateEvent } from "./runner.ts";
import {
  redactHostText, redactSecrets,
  type HostPlan, type HostReport, type HostStatus, type InstallMethod, type SkipReason, type TargetPlan, type TargetResult,
  type TargetStatus, type UpdatePlan,
} from "./types.ts";

// ---------------------------------------------------------------------------------------------------
// Options

export interface RenderOptions {
  /** Content width in columns, at most MAX_CONTENT_WIDTH. */
  width: number;
  /** Terminal rows. A live frame taller than this falls back to append-only lines. */
  height?: number;
  color: boolean;
  utf8: boolean;
  tty: boolean;
}

/** Narrowest width the layout is designed for. */
export const MIN_RENDER_WIDTH = 40;
/** Spinner cadence for the live display. */
export const LIVE_TICK_MS = 80;

export interface ResolveRenderInput {
  noColor?: boolean | undefined;
  ascii?: boolean | undefined;
  stdout?: { isTTY?: boolean | undefined; columns?: number | undefined; rows?: number | undefined } | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  if (typeof value === "string" && /^\d+$/.test(value.trim()) && Number(value) > 0) return Number(value.trim());
  return undefined;
}

export function clampWidth(width: number): number {
  return Math.min(MAX_CONTENT_WIDTH, Math.max(MIN_RENDER_WIDTH, Math.floor(width)));
}

/**
 * Decide how to draw. Anything other than an interactive, color-capable terminal is plain: no color,
 * no Unicode symbols, no escape sequences. FORCE_COLOR does not override this on a pipe.
 */
export function resolveRenderOptions(input: ResolveRenderInput = {}): RenderOptions {
  const env = input.env ?? process.env;
  const stdout = input.stdout;
  const tty = Boolean(stdout?.isTTY);
  const plain = !tty || Boolean(input.noColor) || Boolean(input.ascii) || Boolean(env.NO_COLOR) || env.TERM === "dumb";
  const columns = (tty ? positiveInt(stdout?.columns) : undefined) ?? positiveInt(env.COLUMNS) ?? 80;
  const rows = tty ? positiveInt(stdout?.rows) : undefined;
  const opts: RenderOptions = { width: clampWidth(columns), color: !plain, utf8: !plain, tty };
  if (rows !== undefined) opts.height = rows;
  return opts;
}

/** Width renderers actually use: never wider than asked, never wider than MAX_CONTENT_WIDTH. */
function contentWidth(opts: RenderOptions): number {
  return Math.max(20, Math.min(MAX_CONTENT_WIDTH, Math.floor(opts.width)));
}

// ---------------------------------------------------------------------------------------------------
// Symbols and text

interface Glyphs {
  dino: string;
  sep: string;
  arrow: string;
  ellipsis: string;
  ok: string;
  fail: string;
  skip: string;
  restart: string;
  pending: string;
  warn: string;
  local: string;
  mac: string;
  linux: string;
  other: string;
}

const UTF8_GLYPHS: Glyphs = {
  dino: "🦖 ", sep: " · ", arrow: "→", ellipsis: "…",
  ok: "✅", fail: "❌", skip: "⏸️", restart: "🔁", pending: "· ", warn: "⚠️ ",
  local: "💻", mac: "🖥️", linux: "🐧", other: "🌐",
};

const ASCII_GLYPHS: Glyphs = {
  dino: "", sep: " | ", arrow: "->", ellipsis: "...",
  ok: "[ok]", fail: "[!!]", skip: "[--]", restart: "[*] ", pending: "[  ]", warn: "",
  local: "[local]", mac: "[host]", linux: "[host]", other: "[host]",
};

function glyphs(opts: RenderOptions): Glyphs {
  return opts.utf8 ? UTF8_GLYPHS : ASCII_GLYPHS;
}

/** Like clean, but keeps every space, for commands and paths that must survive intact. */
function cleanExact(text: string, opts: RenderOptions): string {
  const line = text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "?");
  return opts.utf8 ? line : line.replace(/[^\x20-\x7e]/g, "?");
}

/** Mask secrets, strip control characters and, in ASCII mode, anything outside printable ASCII. */
function clean(text: string, opts: RenderOptions): string {
  const line = singleLine(redactSecrets(text));
  return opts.utf8 ? line : line.replace(/[^\x20-\x7e]/g, "?");
}

/** A host label for display: an endpoint-shaped label loses credentials, query and fragment. */
function hostName(label: string, opts: RenderOptions): string {
  return clean(redactHostText(label), opts);
}

const REASON_TEXT: Record<SkipReason, string> = {
  not_installed: "not installed",
  in_use: "in use",
  custom_wrapper: "custom wrapper",
  custom_update_override: "custom update command configured",
  unknown_install_method: "unknown install method",
  requires_sudo: "requires sudo",
  managed_by_rex_app: "managed by Rex.app",
  probe_error: "probe failed",
  active_sessions: "active sessions",
  user_declined: "not confirmed",
  host_unreachable: "host unreachable",
};

const METHOD_TEXT: Record<InstallMethod, string> = {
  native: "native updater",
  mise: "mise",
  npm: "npm",
  homebrew: "Homebrew",
  muse_launcher: "Muse launcher",
  rex_app: "Rex.app",
  release_archive: "release archive",
  system_package: "system package",
  custom_wrapper: "custom wrapper",
  unknown: "unknown method",
};

export function reasonText(reason: SkipReason | null): string {
  return reason === null ? "" : REASON_TEXT[reason];
}

function skipText(reason: SkipReason | null, note: string | null): string {
  if (note && reason && note !== REASON_TEXT[reason] && !note.includes(REASON_TEXT[reason])) {
    return `${REASON_TEXT[reason]} (${note})`;
  }
  return note || reasonText(reason) || "skipped";
}

/** One-line description of a settled target, such as `2.1.330 → 2.1.332`. */
export function resultText(r: TargetResult, opts: RenderOptions): string {
  const g = glyphs(opts);
  const v = (s: string | null) => s ?? "?";
  switch (r.status) {
    case "updated":
      return `${v(r.beforeVersion)} ${g.arrow} ${v(r.afterVersion)}`;
    case "already_latest":
      return `already latest (${v(r.afterVersion ?? r.beforeVersion)})`;
    case "skipped":
      return `skipped: ${skipText(r.reason, r.note)}`;
    case "failed":
      return `failed: ${r.note || reasonText(r.reason) || "unknown error"}`;
    case "restart_pending":
      return `${v(r.diskVersion ?? r.afterVersion)} on disk, restart pending${r.note ? ` (${r.note})` : ""}`;
    case "planned":
      return `planned${r.note ? `: ${r.note}` : ""}`;
  }
}

function statusSymbol(status: TargetStatus, opts: RenderOptions): string {
  const g = glyphs(opts);
  switch (status) {
    case "updated":
    case "already_latest":
      return g.ok;
    case "failed":
      return g.fail;
    case "skipped":
      return g.skip;
    case "restart_pending":
      return g.restart;
    case "planned":
      return g.pending;
  }
}

function hostSymbol(isLocal: boolean, status: HostStatus | "pending" | "probing", os: HostOs, opts: RenderOptions): string {
  const g = glyphs(opts);
  if (isLocal) return g.local;
  if (status === "unreachable" || status === "probe_failed") return g.other;
  if (os === "linux") return g.linux;
  return g.mac;
}

function hostStateText(status: HostStatus | "pending" | "probing", error: string | null, opts: RenderOptions): string {
  const g = glyphs(opts);
  switch (status) {
    case "ok":
      return "online";
    case "unreachable":
      return `${g.warn}not reachable: ${error ?? "unknown error"}`;
    case "probe_failed":
      return `probe failed: ${error ?? "unknown error"}`;
    case "probing":
      return `checking${g.ellipsis}`;
    case "pending":
      return `waiting${g.ellipsis}`;
  }
}

type HostOs = "darwin" | "linux" | null;

/** The plan does not record the OS directly; the Rex server's release archive action does. */
function hostOsFromPlan(host: HostPlan): HostOs {
  for (const t of host.targets) {
    if (t.action?.kind === "rex-archive") return t.action.os;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------
// Layout helpers

function padEndWidth(text: string, width: number): string {
  const w = displayWidth(text);
  return w >= width ? text : text + " ".repeat(width - w);
}

function trimEndSpaces(line: string): string {
  return line.replace(/ +$/, "");
}

/**
 * `prefix` followed by `body`, wrapped so continuation lines start at column `indent`. Every line fits
 * `width`. The prefix may carry color; the body is wrapped as plain text.
 */
function wrapHanging(prefix: string, body: string, width: number, indent: number, utf8: boolean): string[] {
  const pw = displayWidth(prefix);
  const safeIndent = Math.min(indent, Math.max(0, width - 10));
  const pad = " ".repeat(safeIndent);
  if (pw > width - 10) {
    const head = truncateWidth(prefix, width, utf8);
    if (!body) return [head];
    return [head, ...wrapWidthWithFirstLine(body, width - safeIndent, width - safeIndent).map((l) => trimEndSpaces(pad + l))];
  }
  if (!body) return [trimEndSpaces(prefix)];
  const lines = wrapWidthWithFirstLine(body, width - pw, width - safeIndent);
  return lines.map((l, i) => trimEndSpaces(i === 0 ? prefix + l : pad + l));
}

/**
 * Wrap text that must survive intact (a command or a path): every character is kept, long tokens are
 * split, and the continuation lines line up under the first. Joining each line's text after
 * `prefix.length` columns gives back the original.
 */
function wrapExact(prefix: string, text: string, width: number): string[] {
  const pw = displayWidth(prefix);
  const pad = " ".repeat(pw);
  const limit = Math.max(1, width - pw);
  return wrapWidthLossless(text, limit).map((l, i) => (i === 0 ? prefix : pad) + l);
}

function fit(line: string, width: number, opts: RenderOptions): string {
  return truncateWidth(line, width, opts.utf8);
}

interface Columns {
  label: number;
  version: number;
  gap: string;
}

function columnsFor(labels: string[], versions: string[], width: number): Columns {
  const narrow = width < 60;
  const labelCap = narrow ? 10 : 14;
  const versionCap = narrow ? 10 : 18;
  const maxLabel = Math.max(4, ...labels.map(displayWidth));
  const maxVersion = Math.max(1, ...versions.map(displayWidth));
  return { label: Math.min(labelCap, maxLabel), version: Math.min(versionCap, maxVersion), gap: narrow ? " " : "  " };
}

function cell(text: string, width: number, opts: RenderOptions): string {
  return padEndWidth(truncateWidth(text, width, opts.utf8), width);
}

function header(text: string, opts: RenderOptions): string {
  return bold(`${glyphs(opts).dino}rex-pack update${text ? glyphs(opts).sep + text : ""}`, opts.color);
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function hostHeaderLines(
  host: { hostLabel: string; isLocal: boolean; status: HostStatus | "pending" | "probing"; error: string | null },
  os: HostOs, width: number, opts: RenderOptions,
): string[] {
  const symbol = hostSymbol(host.isLocal, host.status, os, opts);
  const label = `${hostName(host.hostLabel, opts)}${host.isLocal && opts.utf8 ? " (local)" : ""}`;
  const state = clean(hostStateText(host.status, host.error === null ? null : clean(host.error, opts), opts), opts);
  const prefix = `${symbol} ${bold(label, opts.color)}${glyphs(opts).sep}`;
  const lines = wrapHanging(prefix, state, width, displayWidth(symbol) + 1, opts.utf8);
  if (host.status === "unreachable" || host.status === "probe_failed") {
    return lines.map((l, i) => (i === 0 ? l : red(l, opts.color)));
  }
  return lines;
}

// ---------------------------------------------------------------------------------------------------
// Run-level notices

interface RunNotices {
  discoveryError?: string | null | undefined;
  warnings?: string[] | undefined;
  cleanupWarnings?: string[] | undefined;
}

/** A failed fleet discovery, shown right under the header: the host list is incomplete. */
function discoveryLines(run: RunNotices, width: number, opts: RenderOptions): string[] {
  if (!run.discoveryError) return [];
  const prefix = `${glyphs(opts).fail} `;
  const text = clean(`Fleet incomplete: ${run.discoveryError}`, opts);
  return ["", ...wrapHanging(prefix, text, width, displayWidth(prefix), opts.utf8).map((l) => red(l, opts.color))];
}

/** Discovery warnings and temporary sessions that may still be open. */
function noticeLines(run: RunNotices, width: number, opts: RenderOptions): string[] {
  const out: string[] = [];
  const prefix = opts.utf8 ? "  ⚠️ " : "  [!] ";
  const section = (title: string, items: string[], color: boolean): void => {
    if (!items.length) return;
    out.push("");
    out.push(bold(title, opts.color));
    for (const item of items) {
      const lines = wrapHanging(prefix, clean(item, opts), width, displayWidth(prefix), opts.utf8);
      out.push(...(color ? lines.map((l) => red(l, opts.color)) : lines));
    }
  };
  const warnings = (run.warnings ?? []).filter((w) => !run.discoveryError || !w.startsWith("Could not list Rex hosts"));
  section("Warnings:", warnings, false);
  section("Cleanup warnings (temporary Rex sessions may still be open):", run.cleanupWarnings ?? [], true);
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Plan

function planDetail(t: TargetPlan, opts: RenderOptions): string {
  const g = glyphs(opts);
  if (t.status === "planned") {
    const parts = [`${g.arrow} update via ${METHOD_TEXT[t.method]}`];
    if (t.needsRestartConfirm) parts.push("asks before restarting (active sessions)");
    if (t.note) parts.push(t.note);
    return parts.join("; ");
  }
  if (t.status === "failed") return `failed: ${t.note || reasonText(t.reason) || "unknown error"}`;
  return `skipped: ${skipText(t.reason, t.note)}`;
}

/** The plan, grouped by host. With showCommands (dry run), each planned command is shown in full. */
export function renderPlan(plan: UpdatePlan, opts: RenderOptions & { showCommands?: boolean }): string {
  const width = contentWidth(opts);
  const g = glyphs(opts);
  const targets = plan.hosts.flatMap((h) => h.targets);
  const planned = targets.filter((t) => t.status === "planned").length;
  const skipped = targets.filter((t) => t.status === "skipped").length;
  const failed = targets.filter((t) => t.status === "failed").length;
  const head = `${plural(plan.hosts.length, "host")}${g.sep}${plural(planned, "update")} planned${plan.dryRun ? `${g.sep}dry run` : ""}`;
  const out: string[] = [...wrapHanging(header("", opts) + g.sep.trimEnd() + " ", head, width, 2, opts.utf8)];
  out.push(...discoveryLines(plan, width, opts));

  const labels = targets.map((t) => clean(t.targetId, opts));
  const versions = targets.map((t) => clean(t.currentVersion ?? "-", opts));
  const cols = columnsFor(labels, versions, width);

  for (const host of plan.hosts) {
    out.push("");
    out.push(...hostHeaderLines(host, hostOsFromPlan(host), width, opts));
    if (host.status !== "ok") continue;
    for (const t of host.targets) {
      const prefix = `  ${cell(clean(t.targetId, opts), cols.label, opts)}${cols.gap}`
        + `${cell(clean(t.currentVersion ?? "-", opts), cols.version, opts)}${cols.gap}`;
      const detail = clean(planDetail(t, opts), opts);
      const lines = wrapHanging(prefix, detail, width, displayWidth(prefix), opts.utf8);
      out.push(...(t.status === "planned" ? lines : lines.map((l) => dim(l, opts.color))));
      if (opts.showCommands && t.displayCommand) {
        out.push(...wrapExact("    $ ", cleanExact(t.displayCommand, opts), width).map((l) => cyanIf(l, opts)));
      }
    }
  }

  out.push(...noticeLines(plan, width, opts));
  out.push("");
  const counts = [plural(planned, "update") + " planned", `${skipped} skipped`];
  if (failed) counts.push(`${failed} failed`);
  const bad = plan.hosts.filter((h) => h.status !== "ok").length;
  if (bad) counts.push(`${plural(bad, "host")} not checked`);
  out.push(...wrapHanging("", counts.join(g.sep), width, 0, opts.utf8));
  if (plan.dryRun) out.push(...wrapHanging("", "Dry run: nothing was changed.", width, 0, opts.utf8));
  return out.map((l) => fit(l, width, opts)).join("\n");
}

function cyanIf(line: string, opts: RenderOptions): string {
  return paint(line, "\x1b[36m", opts.color);
}

// ---------------------------------------------------------------------------------------------------
// Live state

export type LiveTargetStatus = "pending" | "running" | TargetStatus;

export interface LiveTarget {
  targetId: string;
  label: string;
  status: LiveTargetStatus;
  method: InstallMethod;
  currentVersion: string | null;
  /** Plan-time reason and note, shown until a result arrives. */
  reason: SkipReason | null;
  note: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  /** Set once the runner reports the target done. */
  result: TargetResult | null;
}

export interface LiveHost {
  key: string;
  label: string;
  isLocal: boolean;
  os: HostOs;
  status: HostStatus | "pending" | "probing";
  error: string | null;
  targets: LiveTarget[];
  done: boolean;
}

export interface LiveUpdateState {
  phase: "discovering" | "probing" | "ready" | "running" | "done";
  startedAt: number;
  /** Clock for elapsed times; the display sets it before each render. */
  now: number;
  /** Spinner frame counter. */
  tick: number;
  hosts: LiveHost[];
  warnings: string[];
}

export function createLiveState(now: number): LiveUpdateState {
  return { phase: "discovering", startedAt: now, now, tick: 0, hosts: [], warnings: [] };
}

function liveTargetFromPlan(t: TargetPlan): LiveTarget {
  return {
    targetId: t.targetId, label: t.label, status: t.status === "planned" ? "pending" : t.status, method: t.method,
    currentVersion: t.currentVersion, reason: t.reason, note: t.note, startedAt: null, finishedAt: null, result: null,
  };
}

function liveHostFromPlan(host: HostPlan): LiveHost {
  return {
    key: hostKey(host), label: host.hostLabel, isLocal: host.isLocal, os: hostOsFromPlan(host), status: host.status,
    error: host.error, targets: host.targets.map(liveTargetFromPlan), done: false,
  };
}

/** A live state that starts from a finished plan (for tests and for displays created after planning). */
export function liveStateFromPlan(plan: UpdatePlan, now: number): LiveUpdateState {
  return { ...createLiveState(now), phase: "ready", hosts: plan.hosts.map(liveHostFromPlan) };
}

function findHost(state: LiveUpdateState, key: string, label: string): LiveHost | undefined {
  return state.hosts.find((h) => h.key === key) ?? state.hosts.find((h) => h.label === label);
}

function applyResult(target: LiveTarget, result: TargetResult, now: number): void {
  target.result = result;
  target.status = result.status;
  target.finishedAt = target.finishedAt ?? now;
}

/** Fold one runner event into the live state. */
export function applyUpdateEvent(state: LiveUpdateState, event: UpdateEvent, now: number): void {
  state.now = now;
  switch (event.type) {
    case "discovery_start":
      state.phase = "discovering";
      return;
    case "discovery_done":
      state.phase = "probing";
      state.warnings = [...event.warnings];
      state.hosts = event.hosts.map((h) => ({
        key: hostKey({ hostId: h.hostId, isLocal: h.isLocal, selector: h.selector, hostLabel: h.label }),
        label: h.label, isLocal: h.isLocal, os: null,
        status: h.reachable && !h.conflictError ? "pending" : "unreachable",
        error: h.reachable ? (h.conflictError ?? null) : h.unreachableReason, targets: [], done: false,
      }));
      return;
    case "probe_start": {
      const host = findHost(state, event.hostId, event.hostLabel);
      if (host) host.status = "probing";
      return;
    }
    case "probe_done": {
      const next = liveHostFromPlan(event.host);
      const i = state.hosts.findIndex((h) => h.key === next.key || h.label === next.label);
      if (i >= 0) state.hosts[i] = next;
      else state.hosts.push(next);
      return;
    }
    case "plan_ready":
      state.phase = "ready";
      state.hosts = event.plan.hosts.map(liveHostFromPlan);
      return;
    case "target_start": {
      state.phase = "running";
      const target = findHost(state, event.hostId, event.hostLabel)?.targets.find((t) => t.targetId === event.targetId);
      if (target) {
        target.status = "running";
        target.startedAt = now;
      }
      return;
    }
    case "target_done": {
      state.phase = "running";
      const host = findHost(state, event.hostId, event.hostLabel);
      if (!host) return;
      let target = host.targets.find((t) => t.targetId === event.result.targetId);
      if (!target) {
        target = {
          targetId: event.result.targetId, label: event.result.label, status: "pending", method: event.result.method,
          currentVersion: event.result.beforeVersion, reason: null, note: null, startedAt: null, finishedAt: null, result: null,
        };
        host.targets.push(target);
      }
      applyResult(target, event.result, now);
      return;
    }
    case "host_done": {
      const host = findHost(state, hostKey({ ...event.host, selector: null }), event.host.hostLabel);
      if (!host) return;
      host.done = true;
      host.error = event.host.error;
      for (const r of event.host.results) {
        const target = host.targets.find((t) => t.targetId === r.targetId);
        if (target && target.result === null) applyResult(target, r, now);
      }
      if (state.hosts.every((h) => h.done)) state.phase = "done";
      return;
    }
  }
}

function isSettled(t: LiveTarget): boolean {
  return t.status !== "pending" && t.status !== "running";
}

// ---------------------------------------------------------------------------------------------------
// Live frame

function liveSymbol(t: LiveTarget, state: LiveUpdateState, opts: RenderOptions): string {
  if (t.status === "running") {
    const frames = opts.utf8 ? SPINNER_UTF8 : SPINNER_ASCII;
    const frame = frames[state.tick % frames.length]!;
    return opts.utf8 ? `${frame} ` : `[${frame}] `;
  }
  if (t.status === "pending") return glyphs(opts).pending;
  return statusSymbol(t.status, opts);
}

function liveDetail(t: LiveTarget, opts: RenderOptions): string {
  const g = glyphs(opts);
  if (t.result) return resultText(t.result, opts);
  const current = t.currentVersion ?? "?";
  switch (t.status) {
    case "running":
      return `${current} ${g.arrow} ${g.ellipsis}`;
    case "pending":
      return `${current}${g.sep.trimEnd()} waiting`;
    case "skipped":
      return `skipped: ${skipText(t.reason, t.note)}`;
    case "failed":
      return `failed: ${t.note || reasonText(t.reason) || "unknown error"}`;
    default:
      return current;
  }
}

function elapsedFor(t: LiveTarget, now: number): string {
  if (t.result?.durationMs != null) return formatDuration(t.result.durationMs);
  if (t.startedAt === null) return "";
  return formatDuration((t.finishedAt ?? now) - t.startedAt);
}

/** One target row: symbol, label, detail, and elapsed time on the right. Always fits `width`. */
function liveRow(t: LiveTarget, state: LiveUpdateState, labelWidth: number, width: number, opts: RenderOptions): string {
  const symbol = liveSymbol(t, state, opts);
  const left = `  ${symbol} ${cell(clean(t.targetId, opts), labelWidth, opts)} ${clean(liveDetail(t, opts), opts)}`;
  const elapsed = elapsedFor(t, state.now);
  const leftColored = t.status === "failed" ? red(left, opts.color) : t.status === "updated" ? green(left, opts.color) : left;
  if (!elapsed) return fit(leftColored, width, opts);
  const rightWidth = displayWidth(elapsed) + 1;
  const leftMax = width - rightWidth;
  if (leftMax < 16) return fit(leftColored, width, opts);
  const fitted = fit(leftColored, leftMax, opts);
  return padEndWidth(fitted, leftMax) + " " + dim(elapsed, opts.color);
}

/** The live progress frame. Every line fits `opts.width`. */
export function renderLiveFrame(state: LiveUpdateState, opts: RenderOptions): string {
  const width = contentWidth(opts);
  const g = glyphs(opts);
  const out: string[] = [];
  const all = state.hosts.flatMap((h) => h.targets);
  const phaseText = state.phase === "discovering" ? `finding hosts${g.ellipsis}`
    : state.phase === "probing" ? `checking ${plural(state.hosts.length, "host")}${g.ellipsis}`
    : state.phase === "done" ? "done"
    : `updating ${plural(state.hosts.length, "host")}`;
  out.push(fit(header(phaseText, opts), width, opts));

  const labelWidth = Math.min(width < 60 ? 10 : 14, Math.max(4, ...all.map((t) => displayWidth(clean(t.targetId, opts)))));
  for (const host of state.hosts) {
    const symbol = hostSymbol(host.isLocal, host.status, host.os, opts);
    const stateText = host.status === "ok" ? (host.done ? "done" : "") : hostStateText(host.status, host.error, opts);
    const label = `${hostName(host.label, opts)}${host.isLocal && opts.utf8 ? " (local)" : ""}`;
    const line = `${symbol} ${bold(label, opts.color)}${stateText ? g.sep + clean(stateText, opts) : ""}`;
    out.push(fit(line, width, opts));
    if (host.status !== "ok") continue;
    for (const t of host.targets) out.push(liveRow(t, state, labelWidth, width, opts));
  }

  if (all.length > 0) {
    const done = all.filter(isSettled).length;
    const text = ` ${done}/${all.length}${g.sep}${formatDuration(state.now - state.startedAt)}`;
    const barWidth = Math.max(4, Math.min(30, width - displayWidth(text)));
    const bar = renderProgressBar(done, all.length, barWidth, opts.utf8);
    out.push(fit(paint(bar, "\x1b[36m", opts.color) + text, width, opts));
  }
  return out.join("\n");
}

// ---------------------------------------------------------------------------------------------------
// Settled lines (append-only output)

/** A finished target as standalone wrapped lines, such as `[ok] afk / codex: 0.1 -> 0.2 (3.0s)`. */
export function renderSettledLine(hostLabel: string, r: TargetResult, opts: RenderOptions): string {
  const width = contentWidth(opts);
  const symbol = statusSymbol(r.status, opts);
  const name = `${hostName(hostLabel, opts)} / ${clean(r.targetId, opts)}`;
  const duration = r.durationMs === null ? "" : ` (${formatDuration(r.durationMs)})`;
  const body = clean(`${name}: ${resultText(r, opts)}${duration}`, opts);
  const prefix = `${symbol} `;
  return wrapHanging(prefix, body, width, displayWidth(prefix), opts.utf8).join("\n");
}

// ---------------------------------------------------------------------------------------------------
// Summary

function hostFailed(h: HostReport): boolean {
  return h.status === "unreachable" || h.status === "probe_failed";
}

/** Final rows, counts, failure details with full log paths, and restart notes. */
export function renderSummary(
  report: ExecutedUpdateReport, opts: RenderOptions & { includeRows?: boolean },
): string {
  const width = contentWidth(opts);
  const g = glyphs(opts);
  const out: string[] = [];
  const started = Date.parse(report.startedAt);
  const finished = Date.parse(report.finishedAt);
  const took = Number.isFinite(started) && Number.isFinite(finished) ? formatDuration(finished - started) : "";
  const interrupted = report.exitCode === 130 || report.exitCode === 143;
  const status = interrupted ? "interrupted" : report.dryRun ? "dry run" : "finished";
  out.push(...wrapHanging(header("", opts) + g.sep.trimEnd() + " ", `${status}${took ? ` in ${took}` : ""}`, width, 2, opts.utf8));
  out.push(...discoveryLines(report, width, opts));

  if (opts.includeRows !== false) {
    const results = report.hosts.flatMap((h) => h.results);
    const labelWidth = Math.min(width < 60 ? 10 : 14, Math.max(4, ...results.map((r) => displayWidth(clean(r.targetId, opts)))));
    for (const host of report.hosts) {
      out.push("");
      out.push(...hostHeaderLines(host, null, width, opts));
      if (hostFailed(host)) continue;
      for (const r of host.results) {
        const symbol = statusSymbol(r.status, opts);
        const prefix = `  ${symbol} ${cell(clean(r.targetId, opts), labelWidth, opts)} `;
        const duration = r.durationMs === null ? "" : ` (${formatDuration(r.durationMs)})`;
        const lines = wrapHanging(prefix, clean(resultText(r, opts) + duration, opts), width, displayWidth(prefix), opts.utf8);
        out.push(...(r.status === "failed" ? lines.map((l) => red(l, opts.color)) : lines));
      }
    }
  }

  const s = report.summary;
  const counts = [
    `${s.updated} updated`, `${s.alreadyLatest} already latest`, `${s.skipped} skipped`,
    ...(s.restartPending ? [`${s.restartPending} restart pending`] : []),
    `${s.failed} failed`,
  ];
  if (s.hostsReachable < s.hostsTotal) counts.push(`${s.hostsTotal - s.hostsReachable} of ${plural(s.hostsTotal, "host")} unreachable`);
  out.push("");
  out.push(...wrapHanging("", counts.join(g.sep), width, 0, opts.utf8));

  const failures: Array<{ title: string; reason: string; logPath: string | null }> = [];
  for (const host of report.hosts) {
    if (hostFailed(host)) {
      const error = (host.error ?? host.status).replace(/\s*\(log: [^)]*\)\s*$/, "");
      failures.push({
        title: hostName(host.hostLabel, opts),
        reason: host.status === "unreachable" ? `not reachable: ${error}` : `probe failed: ${error}`,
        logPath: host.results.find((r) => r.logPath)?.logPath ?? null,
      });
      continue;
    }
    for (const r of host.results) {
      if (r.status !== "failed") continue;
      failures.push({
        title: `${hostName(host.hostLabel, opts)} / ${clean(r.targetId, opts)}`,
        reason: r.note || reasonText(r.reason) || "unknown error",
        logPath: r.logPath,
      });
    }
  }
  if (failures.length) {
    out.push("");
    out.push(bold("Failures:", opts.color));
    for (const f of failures) {
      const prefix = `  ${g.fail} `;
      out.push(...wrapHanging(prefix, clean(`${f.title}: ${f.reason}`, opts), width, displayWidth(prefix), opts.utf8).map((l) => red(l, opts.color)));
      if (f.logPath) out.push(...wrapExact(" ".repeat(displayWidth(prefix)) + "log: ", cleanExact(f.logPath, opts), width));
    }
  }

  const pending = report.hosts.flatMap((h) => h.results.filter((r) => r.status === "restart_pending").map((r) => ({ host: h, r })));
  if (pending.length) {
    out.push("");
    out.push(bold("Restart pending:", opts.color));
    for (const { host, r } of pending) {
      const prefix = `  ${g.restart} `;
      const running = r.beforeVersion ?? r.afterVersion ?? "?";
      const disk = r.diskVersion ?? r.afterVersion ?? "?";
      const text = `${hostName(host.hostLabel, opts)}: Rex Server ${disk} is on disk but ${running} is still running. `
        + `It takes effect the next time Rex Server restarts${r.note ? ` (${r.note})` : ""}.`;
      out.push(...wrapHanging(prefix, clean(text, opts), width, displayWidth(prefix), opts.utf8));
    }
  }

  out.push(...noticeLines(report, width, opts));

  if (report.logDir && (failures.length || s.updated || s.restartPending)) {
    out.push("");
    out.push(...wrapExact("Logs: ", cleanExact(report.logDir, opts), width));
  }
  return out.map((l) => fit(l, width, opts)).join("\n");
}

// ---------------------------------------------------------------------------------------------------
// Live display

export interface LiveDisplayStream {
  write(chunk: string): unknown;
  isTTY?: boolean | undefined;
  columns?: number | undefined;
  rows?: number | undefined;
  on?: ((event: "resize", listener: () => void) => unknown) | undefined;
  off?: ((event: "resize", listener: () => void) => unknown) | undefined;
}

export interface LiveDisplayHooks {
  now?: () => number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
}

export interface LiveDisplay {
  /** `live` redraws in place; `append` only ever appends lines. */
  readonly mode: "live" | "append";
  onEvent(event: UpdateEvent): void;
  /** Write text above the live region (or plainly in append mode). */
  print(text: string): void;
  /** Clear the live region and stop redrawing, such as while a prompt is open. */
  pause(): void;
  resume(): void;
  /** Clear the live region and write the final summary. */
  finish(report: ExecutedUpdateReport): void;
  /** Clear the live region without a summary. Safe to call more than once. */
  stop(): void;
}

/**
 * Show progress. In an interactive color terminal this redraws a live frame every LIVE_TICK_MS and on
 * every event, and falls back to appending lines when the frame is taller than the terminal. In
 * plain mode it never moves the cursor: each finished target is appended as one settled line.
 */
export function createLiveDisplay(
  stream: LiveDisplayStream, renderOpts: RenderOptions, hooks: LiveDisplayHooks = {},
): LiveDisplay {
  const now = hooks.now ?? Date.now;
  const opts: RenderOptions = { ...renderOpts };
  const state = createLiveState(now());
  const announced = new Set<string>();
  const live = opts.tty && opts.color && opts.utf8;
  let appendOnly = !live;
  let paused = false;
  let closed = false;
  let timer: unknown = null;
  const writer = live ? new PaneWriter(stream, { isTTY: true, columns: stream.columns ?? opts.width, utf8: true }) : null;

  const setTimer = hooks.setInterval ?? ((fn: () => void, ms: number) => {
    const handle = setInterval(fn, ms);
    handle.unref?.();
    return handle;
  });
  const clearTimer = hooks.clearInterval ?? ((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>));

  const write = (text: string): void => {
    if (writer) writer.commit(text);
    else stream.write(text);
  };

  const frameWidth = (): number => {
    const cols = typeof stream.columns === "number" && stream.columns > 0 ? Math.floor(stream.columns) : undefined;
    return cols === undefined ? opts.width : Math.max(20, Math.min(opts.width, cols - 1));
  };

  const flushSettled = (): void => {
    for (const host of state.hosts) {
      for (const t of host.targets) {
        if (!t.result) continue;
        const key = `${host.key}\u0000${t.targetId}`;
        if (announced.has(key)) continue;
        announced.add(key);
        write(renderSettledLine(host.label, t.result, opts) + "\n");
      }
    }
  };

  const stopTimer = (): void => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };

  const switchToAppend = (): void => {
    appendOnly = true;
    stopTimer();
    writer?.clearLive();
    flushSettled();
  };

  const render = (): void => {
    if (!writer || appendOnly || paused || closed) return;
    state.now = now();
    const lines = renderLiveFrame(state, { ...opts, width: frameWidth() }).split("\n");
    if (opts.height !== undefined && lines.length > opts.height - 1) {
      switchToAppend();
      return;
    }
    writer.updateLive(lines);
  };

  const ensureTimer = (): void => {
    if (!writer || appendOnly || closed || timer !== null) return;
    timer = setTimer(() => {
      state.tick++;
      render();
    }, LIVE_TICK_MS);
  };

  const onResize = (): void => {
    if (closed) return;
    const cols = stream.columns;
    if (typeof cols === "number" && cols > 0) opts.width = clampWidth(cols);
    if (typeof stream.rows === "number" && stream.rows > 0) opts.height = Math.floor(stream.rows);
    if (!writer || appendOnly) return;
    writer.resize(cols);
    render();
  };
  if (writer) stream.on?.("resize", onResize);

  const close = (): void => {
    if (closed) return;
    closed = true;
    stopTimer();
    if (writer) stream.off?.("resize", onResize);
    writer?.stop();
  };

  return {
    get mode() {
      return appendOnly ? "append" : "live";
    },
    onEvent(event) {
      if (closed) return;
      applyUpdateEvent(state, event, now());
      if (!live && event.type === "discovery_start") {
        stream.write(`${header("", opts)}${glyphs(opts).sep}checking hosts${glyphs(opts).ellipsis}\n`);
      }
      if (appendOnly) {
        if (event.type === "target_done" || event.type === "host_done") flushSettled();
        return;
      }
      ensureTimer();
      render();
    },
    print(text) {
      if (closed) {
        stream.write(text);
        return;
      }
      write(text);
    },
    pause() {
      paused = true;
      writer?.pauseLive();
    },
    resume() {
      if (!paused) return;
      paused = false;
      if (!writer || appendOnly || closed) return;
      writer.resumeLive();
      render();
    },
    finish(report) {
      close();
      stream.write(renderSummary(report, opts) + "\n");
    },
    stop() {
      close();
    },
  };
}
