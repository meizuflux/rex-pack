import assert from "node:assert/strict";
import { test } from "node:test";
import { displayWidth } from "../src/host/format.ts";
import {
  applyUpdateEvent, createLiveDisplay, liveStateFromPlan, renderLiveFrame, renderPlan, renderSettledLine, renderSummary,
  resolveRenderOptions, type LiveDisplayStream, type RenderOptions,
} from "../src/update/render.ts";
import { summarizeReport, type ExecutedUpdateReport, type UpdateEvent } from "../src/update/runner.ts";
import type { HostReport, TargetPlan, TargetResult, UpdatePlan } from "../src/update/types.ts";

const WIDTHS = [120, 80, 60, 40] as const;
const LONG_COMMAND = "env NPM_CONFIG_PREFIX=/opt/homebrew npm --prefix "
  + "'/Users/jesse/Library/Application Support/some very long folder name/that keeps going and going' "
  + "install -g @openai/codex@latest";
const LONG_LOG = "/Users/jesse/.local/state/rex-pack/updates/20261201T000000Z-abcdef/"
  + "0123456789abcdef-codex-with-a-really-long-name-that-must-wrap.log";

function target(id: string, extra: Partial<TargetPlan> = {}): TargetPlan {
  return {
    targetId: id, kind: id === "rex-server" ? "rex-server" : "cli", label: id, aliases: [], customWrapper: false,
    status: "planned", method: "native", reason: null, note: null, action: null, displayCommand: `${id} update`,
    currentVersion: "2.1.330", diskVersion: null, needsRestartConfirm: false, ...extra,
  };
}

function plan(dryRun = true): UpdatePlan {
  return {
    runId: "run", createdAt: "2026-12-01T00:00:00.000Z", dryRun,
    hosts: [
      {
        hostLabel: "Mercury.local", selector: null, hostId: "host-local", endpoint: null, isLocal: true, status: "ok",
        error: null,
        targets: [
          target("claude"),
          target("codex", { method: "npm", displayCommand: LONG_COMMAND }),
          target("muse", { status: "skipped", reason: "not_installed", currentVersion: null, displayCommand: null }),
          target("rex-server", {
            status: "skipped", reason: "managed_by_rex_app", note: "managed by Rex.app",
            currentVersion: "0.1.0-preview.25", displayCommand: null,
          }),
        ],
      },
      {
        hostLabel: "afk", selector: "afk", hostId: "host-afk", endpoint: "https://rex-afk.example.ts.net", isLocal: false,
        status: "ok", error: null,
        targets: [
          target("claude", { method: "mise", displayCommand: "mise upgrade claude" }),
          target("rex-server", {
            method: "release_archive", needsRestartConfirm: true, currentVersion: "0.1.0-preview.24",
            action: {
              kind: "rex-archive", channel: "preview", os: "linux", arch: "amd64",
              destPath: "/home/jesse/.local/bin/rex", serviceManager: "systemd-user",
            },
            displayCommand: "install rex preview release (linux-amd64)",
          }),
        ],
      },
      {
        hostLabel: "old-box", selector: "old-box", hostId: null, endpoint: null, isLocal: false, status: "unreachable",
        error: "connection refused after 30s while dialing the configured endpoint", targets: [],
      },
    ],
  };
}

function result(id: string, extra: Partial<TargetResult> = {}): TargetResult {
  return {
    targetId: id, label: id, status: "updated", reason: null, method: "native", note: null, beforeVersion: "2.1.330",
    afterVersion: "2.1.332", diskVersion: null, displayCommand: null, exitCode: 0, durationMs: 12_100, logPath: null,
    ...extra,
  };
}

function report(): ExecutedUpdateReport {
  const hosts: HostReport[] = [
    {
      hostLabel: "Mercury.local", hostId: "host-local", endpoint: null, isLocal: true, status: "ok", error: null,
      results: [
        result("claude"),
        result("codex", {
          status: "failed", note: "exit 1: npm ERR! code EACCES permission denied", logPath: LONG_LOG, afterVersion: null,
        }),
        result("muse", { status: "skipped", reason: "not_installed", durationMs: null }),
        result("agy", { status: "already_latest", beforeVersion: "1.5.21", afterVersion: "1.5.21" }),
      ],
    },
    {
      hostLabel: "afk", hostId: "host-afk", endpoint: null, isLocal: false, status: "ok", error: null,
      results: [result("rex-server", {
        status: "restart_pending", reason: "active_sessions", beforeVersion: "0.1.0", afterVersion: "0.1.0",
        diskVersion: "0.1.1",
      })],
    },
    {
      hostLabel: "old-box", hostId: null, endpoint: null, isLocal: false, status: "unreachable",
      error: "connection refused", results: [result("claude", { status: "skipped", reason: "host_unreachable", logPath: LONG_LOG })],
    },
  ];
  return {
    runId: "run", startedAt: "2026-12-01T00:00:00.000Z", finishedAt: "2026-12-01T00:01:03.000Z", dryRun: false,
    exitCode: 1, hosts, logDir: "/Users/jesse/.local/state/rex-pack/updates/run", summary: summarizeReport({ hosts }),
  };
}

const UTF8 = (width: number): RenderOptions => ({ width, color: true, utf8: true, tty: true });
const PLAIN = (width: number): RenderOptions => ({ width, color: false, utf8: false, tty: false });

function assertFits(text: string, width: number, what: string): void {
  for (const line of text.split("\n")) {
    assert.ok(displayWidth(line) <= width, `${what} line is ${displayWidth(line)} > ${width}: ${JSON.stringify(line)}`);
  }
}

function assertPlain(text: string, what: string): void {
  assert.ok(!text.includes("\x1b"), `${what} has an escape sequence`);
  assert.match(text, /^[\x0a\x20-\x7e]*$/, `${what} has non-ASCII output`);
}

/** Text with colors removed and wrapped lines joined back together. */
function flat(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+/g, " ");
}

/** Text after `prefix` on the line that starts it and on every continuation line indented to match. */
function unwrap(text: string, prefix: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.includes(prefix));
  assert.ok(start >= 0, `no line contains ${prefix}`);
  const col = lines[start]!.indexOf(prefix) + prefix.length;
  let out = lines[start]!.slice(col);
  for (const line of lines.slice(start + 1)) {
    if (line.length <= col || line.slice(0, col).trim() !== "") break;
    out += line.slice(col);
  }
  return out;
}

function runningState(now = 5_000) {
  const state = liveStateFromPlan(plan(false), 0);
  applyUpdateEvent(state, {
    type: "target_start", hostId: "local", hostLabel: "Mercury.local", targetId: "claude", label: "claude", method: "native",
  }, 1_000);
  applyUpdateEvent(state, { type: "target_done", hostId: "host-afk", hostLabel: "afk", result: result("claude") }, 2_000);
  state.now = now;
  return state;
}

test("renderPlan fits every width in UTF-8 and ASCII", () => {
  for (const width of WIDTHS) {
    for (const opts of [UTF8(width), PLAIN(width)]) {
      const out = renderPlan(plan(), { ...opts, showCommands: true });
      assertFits(out, width, `plan@${width}`);
      const text = flat(out);
      assert.match(text, /Mercury\.local/);
      assert.match(text, /afk/);
      assert.match(text, /not reachable: connection refused after 30s while dialing the configured endpoint/);
      assert.match(text, /skipped: not installed/);
      assert.match(text, /asks before restarting/);
      assert.match(text, /Dry run: nothing was changed\./);
    }
  }
  const utf8 = renderPlan(plan(), UTF8(100));
  assert.match(utf8, /🦖 rex-pack update/);
  assert.match(utf8, /💻/);
  assert.match(utf8, /🐧 /);
  assert.match(utf8, /🌐 /);
  assert.match(utf8, /⚠️ not reachable/);
  const ascii = renderPlan(plan(), PLAIN(100));
  assertPlain(ascii, "ascii plan");
  assert.match(ascii, /^rex-pack update \| 3 hosts/);
  assert.match(ascii, /\[local\] Mercury\.local/);
  assert.match(ascii, /\[host\] afk/);
});

test("renderPlan wraps a long dry-run command without losing any of it", () => {
  for (const width of WIDTHS) {
    for (const opts of [UTF8(width), PLAIN(width)]) {
      const out = renderPlan(plan(), { ...opts, showCommands: true }).replace(/\x1b\[[0-9;]*m/g, "");
      assertFits(out, width, `dry-run@${width}`);
      assert.equal(unwrap(out, "$ "), "claude update");
      const lines = out.split("\n");
      const at = lines.findIndex((l) => l.includes("$ env"));
      const col = lines[at]!.indexOf("$ ") + 2;
      let command = lines[at]!.slice(col);
      for (const l of lines.slice(at + 1)) {
        if (l.slice(0, col).trim() !== "" || l.length <= col) break;
        command += l.slice(col);
      }
      assert.equal(command, LONG_COMMAND, `command at ${width}`);
      if (width <= 80) assert.ok(lines.slice(at + 1).some((l) => l.includes("@openai/codex@latest")), "wrapped");
    }
  }
  assert.ok(!renderPlan(plan(), PLAIN(80)).includes("$ "), "commands only with showCommands");
});

test("renderLiveFrame fits every width and shows spinner, results, elapsed and progress", () => {
  for (const width of WIDTHS) {
    for (const opts of [UTF8(width), PLAIN(width)]) {
      const out = renderLiveFrame(runningState(), opts);
      assertFits(out, width, `frame@${width}`);
    }
  }
  const utf8 = renderLiveFrame(runningState(), UTF8(100));
  assert.match(utf8, /⠋/);
  assert.match(utf8, /✅/);
  assert.match(utf8, /2\.1\.330 → 2\.1\.332/);
  assert.match(utf8, /12\.1s/);
  assert.match(utf8, /▰/);
  assert.match(utf8, /3\/6/);
  const ascii = renderLiveFrame(runningState(), PLAIN(100));
  assertPlain(ascii, "ascii frame");
  assert.match(ascii, /\[\|\]/);
  assert.match(ascii, /\[ok\]/);
  assert.match(ascii, /\[--\]/);
  assert.match(ascii, /2\.1\.330 -> 2\.1\.332/);
  assert.match(ascii, /#+-+ 3\/6/);
});

test("renderSummary fits every width, lists failures with the full log path, and notes restarts", () => {
  for (const width of WIDTHS) {
    for (const opts of [UTF8(width), PLAIN(width)]) {
      const out = renderSummary(report(), opts);
      assertFits(out, width, `summary@${width}`);
      const bare = out.replace(/\x1b\[[0-9;]*m/g, "");
      assert.equal(unwrap(bare, "log: "), LONG_LOG, `log path at ${width}`);
      const text = flat(out);
      assert.match(text, /Failures:/);
      assert.match(text, /Restart pending:/);
      assert.match(text, /Mercury\.local \/ codex: exit 1: npm ERR! code EACCES permission denied/);
      assert.match(text, /old-box: not reachable: connection refused/);
      assert.match(text, /Rex Server 0\.1\.1 is on disk but 0\.1\.0 is still running/);
    }
  }
  const ascii = renderSummary(report(), PLAIN(100));
  assertPlain(ascii, "ascii summary");
  assert.match(flat(ascii), /1 updated \| 1 already latest \| 2 skipped \| 1 restart pending \| 1 failed/);
  assert.match(ascii, /already latest \(1\.5\.21\)/);
  assert.match(ascii, /\[!!\] codex/);
  const utf8 = renderSummary(report(), UTF8(100));
  assert.match(utf8, /❌/);
  assert.match(utf8, /🔁/);
});

test("renderSettledLine wraps and keeps the host and target", () => {
  const line = renderSettledLine("afk", result("codex", { status: "failed", note: "x".repeat(90) }), PLAIN(40));
  assertFits(line, 40, "settled");
  assertPlain(line, "settled");
  assert.match(line, /^\[!!\] afk \/ codex: failed:/);
});

test("resolveRenderOptions: plain for NO_COLOR, --no-color, --ascii, TERM=dumb, and pipes even with FORCE_COLOR", () => {
  const tty = { isTTY: true, columns: 160, rows: 50 };
  const live = resolveRenderOptions({ stdout: tty, env: { TERM: "xterm-256color" } });
  assert.deepEqual(live, { width: 100, height: 50, color: true, utf8: true, tty: true });
  const cases = [
    resolveRenderOptions({ stdout: tty, env: { NO_COLOR: "1" } }),
    resolveRenderOptions({ stdout: tty, env: {}, noColor: true }),
    resolveRenderOptions({ stdout: tty, env: {}, ascii: true }),
    resolveRenderOptions({ stdout: tty, env: { TERM: "dumb" } }),
    resolveRenderOptions({ stdout: { isTTY: false, columns: 200 }, env: { FORCE_COLOR: "1" } }),
  ];
  for (const opts of cases) {
    assert.equal(opts.color, false);
    assert.equal(opts.utf8, false);
  }
  assert.equal(cases[4]!.tty, false);
  assert.equal(cases[4]!.width, 80, "a pipe ignores its columns");
  assert.equal(resolveRenderOptions({ stdout: { isTTY: true, columns: 20 }, env: {} }).width, 40);
});

class FakeStream implements LiveDisplayStream {
  chunks: string[] = [];
  listeners: Array<() => void> = [];
  isTTY: boolean;
  columns: number;
  rows: number;
  constructor(isTTY: boolean, columns: number, rows: number) {
    this.isTTY = isTTY;
    this.columns = columns;
    this.rows = rows;
  }
  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }
  on(_event: "resize", fn: () => void): void {
    this.listeners.push(fn);
  }
  off(_event: "resize", fn: () => void): void {
    this.listeners = this.listeners.filter((l) => l !== fn);
  }
  get text(): string {
    return this.chunks.join("");
  }
}

function fakeTimers() {
  let fn: (() => void) | null = null;
  return {
    hooks: {
      setInterval: (f: () => void) => {
        fn = f;
        return 1;
      },
      clearInterval: () => {
        fn = null;
      },
    },
    tick: () => fn?.(),
    get active() {
      return fn !== null;
    },
  };
}

function events(): UpdateEvent[] {
  const p = plan(false);
  const r = report();
  return [
    { type: "discovery_start" },
    { type: "plan_ready", plan: p },
    { type: "target_start", hostId: "local", hostLabel: "Mercury.local", targetId: "claude", label: "claude", method: "native" },
    { type: "target_done", hostId: "local", hostLabel: "Mercury.local", result: r.hosts[0]!.results[0]! },
    { type: "target_start", hostId: "local", hostLabel: "Mercury.local", targetId: "codex", label: "codex", method: "npm" },
    { type: "target_done", hostId: "local", hostLabel: "Mercury.local", result: r.hosts[0]!.results[1]! },
    { type: "target_done", hostId: "host-afk", hostLabel: "afk", result: result("claude", { method: "mise" }) },
    { type: "host_done", host: r.hosts[0]! },
    { type: "host_done", host: r.hosts[1]! },
  ];
}

/** Visible rows of everything written, with cursor movement and colors removed. */
function visibleLines(text: string): string[] {
  return text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").split(/[\r\n]/);
}

test("createLiveDisplay redraws a live TTY frame at 40 columns through completion", () => {
  const stream = new FakeStream(true, 40, 40);
  const timers = fakeTimers();
  let clock = 0;
  const display = createLiveDisplay(stream, resolveRenderOptions({ stdout: stream, env: {} }), {
    ...timers.hooks, now: () => clock,
  });
  assert.equal(display.mode, "live");
  for (const event of events()) {
    clock += 500;
    display.onEvent(event);
    timers.tick();
  }
  assert.ok(stream.text.includes("\x1b[1A"), "live mode redraws in place");
  assert.ok(stream.listeners.length === 1, "listens for resize");
  display.finish(report());
  assert.equal(timers.active, false, "finish stops the spinner");
  assert.equal(stream.listeners.length, 0, "finish removes the resize listener");
  for (const line of visibleLines(stream.text)) assert.ok(displayWidth(line) <= 40, `wide row: ${JSON.stringify(line)}`);
  const tail = stream.chunks.at(-1)!;
  assert.match(tail, /Failures:/);
  assert.ok(!tail.includes("\x1b[1A"), "the summary is written plainly after the live region is cleared");
});

test("createLiveDisplay follows a terminal resize", () => {
  const stream = new FakeStream(true, 100, 40);
  const timers = fakeTimers();
  const display = createLiveDisplay(stream, resolveRenderOptions({ stdout: stream, env: {} }), timers.hooks);
  const all = events();
  for (const event of all.slice(0, 4)) display.onEvent(event);
  stream.chunks = [];
  stream.columns = 40;
  for (const l of stream.listeners) l();
  for (const event of all.slice(4)) display.onEvent(event);
  timers.tick();
  for (const line of visibleLines(stream.text)) assert.ok(displayWidth(line) <= 40, `wide row after resize: ${JSON.stringify(line)}`);
  display.stop();
});

test("createLiveDisplay falls back to append-only lines when the frame is taller than the terminal", () => {
  const stream = new FakeStream(true, 80, 6);
  const timers = fakeTimers();
  const display = createLiveDisplay(stream, resolveRenderOptions({ stdout: stream, env: {} }), timers.hooks);
  const all = events();
  display.onEvent(all[0]!);
  display.onEvent(all[1]!);
  assert.equal(display.mode, "append");
  assert.equal(timers.active, false);
  const before = stream.text.length;
  for (const event of all.slice(2)) display.onEvent(event);
  const appended = stream.text.slice(before);
  assert.ok(!appended.includes("\x1b[1A"), "no cursor-up after the fallback");
  assert.match(flat(appended), /✅ Mercury\.local \/ claude: 2\.1\.330 → 2\.1\.332/);
  assert.match(flat(appended), /❌ Mercury\.local \/ codex: failed:/);
  display.finish(report());
});

for (const [name, input] of [
  ["NO_COLOR=1", { env: { NO_COLOR: "1" }, stdout: { isTTY: true, columns: 80, rows: 40 } }],
  ["--no-color", { env: {}, noColor: true, stdout: { isTTY: true, columns: 80, rows: 40 } }],
  ["--ascii", { env: {}, ascii: true, stdout: { isTTY: true, columns: 80, rows: 40 } }],
  ["TERM=dumb", { env: { TERM: "dumb" }, stdout: { isTTY: true, columns: 80, rows: 40 } }],
  ["a pipe with FORCE_COLOR=1", { env: { FORCE_COLOR: "1" }, stdout: { isTTY: false, columns: 80 } }],
] as const) {
  test(`createLiveDisplay is append-only ASCII with no escapes for ${name}`, () => {
    const stream = new FakeStream(input.stdout.isTTY, 40, 40);
    const timers = fakeTimers();
    const opts = resolveRenderOptions({ ...input, stdout: input.stdout });
    const display = createLiveDisplay(stream, { ...opts, width: 40 }, timers.hooks);
    assert.equal(display.mode, "append");
    for (const event of events()) {
      display.onEvent(event);
      timers.tick();
    }
    display.pause();
    display.print("plan text\n");
    display.resume();
    display.finish(report());
    assert.equal(timers.active, false, "no spinner timer in plain mode");
    assertPlain(stream.text, name);
    assertFits(stream.text, 40, name);
    assert.match(stream.text, /^rex-pack update \| checking hosts\.\.\.\n/);
    const text = flat(stream.text);
    assert.match(text, /\[ok\] Mercury\.local \/ claude: 2\.1\.330 -> 2\.1\.332 \(12\.1s\)/);
    assert.match(text, /\[!!\] Mercury\.local \/ codex: failed:/);
    assert.match(text, /\[--\] Mercury\.local \/ muse: skipped: not installed/);
    assert.match(stream.text, /Failures:/);
    const claudeLines = stream.text.split("\n").filter((l) => l.startsWith("[ok] Mercury.local / claude"));
    assert.equal(claudeLines.length, 1, "each settled line is written once");
  });
}

// ---------------------------------------------------------------------------------------------------
// Round 1 review regressions

test("#29: a 50-character host label at 40 columns stays strictly ASCII in plain mode", () => {
  const label = "a-very-long-host-label-for-the-plain-ascii-fixture"; // 50 chars
  assert.equal(label.length, 50);
  const p = plan(false);
  p.hosts[1]!.hostLabel = label;
  const r = report();
  r.hosts[1]!.hostLabel = label;
  const outputs = [
    renderPlan(p, { ...PLAIN(40), showCommands: true }),
    renderSummary(r, PLAIN(40)),
    renderSettledLine(label, r.hosts[1]!.results[0]!, PLAIN(40)),
    renderLiveFrame(liveStateFromPlan(p, 0), PLAIN(40)),
  ];
  for (const text of outputs) {
    assertPlain(text, "plain output");
    assert.ok(!text.includes("…"));
    assertFits(text, 40, "plain 40-col output");
  }
  assert.match(outputs[0]!, /\.\.\./, "ASCII truncation uses ...");
});

test("#12: host labels and errors never show endpoint credentials or query secrets", () => {
  const label = "https://jesse:hunter2@rex-afk.example.ts.net/?token=qwerty123456&sig=abcdef";
  const p = plan(false);
  p.hosts[1]!.hostLabel = label;
  p.hosts[2]!.error = `dial https://jesse:hunter2@old-box.example.ts.net failed with api_key=${"z".repeat(20)}`;
  const r = report();
  r.hosts[1]!.hostLabel = label;
  r.hosts[2]!.error = p.hosts[2]!.error;
  const state = liveStateFromPlan(p, 0);
  for (const opts of [UTF8(120), PLAIN(80)]) {
    const outputs = [
      renderPlan(p, opts), renderSummary(r, opts), renderLiveFrame(state, opts),
      renderSettledLine(label, r.hosts[1]!.results[0]!, opts),
    ];
    for (const text of outputs) {
      assert.ok(!text.includes("hunter2"), "no password");
      assert.ok(!text.includes("qwerty123456"), "no query token");
      assert.ok(!text.includes("abcdef&") && !text.includes("sig="), "no query string");
      assert.ok(!text.includes("z".repeat(20)), "no api key");
    }
    assert.match(flat(renderPlan(p, opts)), /rex-afk\.example\.ts\.net/);
  }
});

test("#22 #14: discovery failure and cleanup warnings are shown prominently in plan and summary", () => {
  const p = { ...plan(true), discoveryError: "Could not list Rex hosts (exit 1); the fleet is incomplete",
    warnings: ["Could not list Rex hosts (exit 1); only this machine is available", "mini is the same machine as mini.local; updating it once"],
    cleanupWarnings: ["could not confirm cleanup of Rex session rex-pack-update-x on afk: no reply"] };
  const r = { ...report(), discoveryError: p.discoveryError, warnings: p.warnings, cleanupWarnings: p.cleanupWarnings };
  for (const opts of [UTF8(80), PLAIN(80), PLAIN(40)]) {
    for (const text of [renderPlan(p, opts), renderSummary(r, opts)]) {
      const f = flat(text);
      assert.match(f, /Fleet incomplete: Could not list Rex hosts/);
      assert.match(f, /Cleanup warnings/);
      assert.match(f, /rex-pack-update-x on afk/);
      assert.match(f, /same machine as mini\.local/);
      assert.ok(!f.includes("only this machine is available"), "the discovery error is not repeated as a warning");
      assertFits(text, opts.width, "notice output");
      if (!opts.utf8) assertPlain(text, "plain notices");
    }
    const lines = renderPlan(p, opts).split("\n");
    const fleetLine = lines.findIndex((l) => l.includes("Fleet incomplete"));
    const firstHost = lines.findIndex((l) => l.includes("Mercury.local"));
    assert.ok(fleetLine > 0 && fleetLine < firstHost, "the discovery error sits above the hosts");
  }
});

test("#28: a pending restart names the running version, not the disk version, as running", () => {
  const r = report();
  r.hosts[1]!.results[0] = result("rex-server", {
    status: "restart_pending", reason: "active_sessions", beforeVersion: "0.1.0", afterVersion: "0.2.0", diskVersion: "0.2.0",
    note: "disk already at 0.2.0, running 0.1.0; restart skipped (active sessions)",
  });
  const text = flat(renderSummary(r, PLAIN(120)));
  assert.match(text, /afk: Rex Server 0\.2\.0 is on disk but 0\.1\.0 is still running/);
});
