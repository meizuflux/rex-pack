import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  buildProbeScript, buildRemoteWrapperScript, buildRexArchiveUpdateScript, extractFramedJson, extractFramedText, inventoryFromProbe,
  localActiveJobs, LocalRunner, localRexExec, restartRexServer, RexRemoteRunner, UPDATE_SESSION_PREFIX, withWorkerNames,
  type RestartDeps, type RestartOptions,
} from "../src/update/probe.ts";
import { classifyCliInstall, classifyRexServerInstall, resolveConfiguredTargets } from "../src/update/targets.ts";
import { Store } from "../src/store.ts";
import type { ExecAction, ExecResult, RexExec, TargetSpec } from "../src/update/types.ts";

// ---------------------------------------------------------------------------------------------------
// Fixtures

const SECRET = "sk-secret-token-1234567890";

/** Tools the probe needs, linked into a private bin so no jq, python, sqlite3, mise, or rex leaks in. */
const BASE_TOOLS = [
  "awk", "sed", "tr", "cut", "head", "tail", "cat", "mktemp", "rm", "base64", "uname", "realpath", "readlink",
  "grep", "dirname", "basename", "sleep", "wc", "env", "touch", "printf",
];

function tmp(prefix = "rp probe "): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function which(tool: string): string | null {
  for (const dir of ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]) {
    if (existsSync(join(dir, tool))) return join(dir, tool);
  }
  return null;
}

function miniBin(root: string, extra: string[] = []): string {
  const dir = join(root, "minibin");
  mkdirSync(dir, { recursive: true });
  for (const tool of [...BASE_TOOLS, ...extra]) {
    const path = which(tool);
    if (path && !existsSync(join(dir, tool))) symlinkSync(path, join(dir, tool));
  }
  return dir;
}

function exe(path: string, body: string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

function builtins(...ids: string[]): TargetSpec[] {
  const all = resolveConfiguredTargets({});
  return ids.map((id) => {
    const t = all.find((x) => x.id === id);
    assert.ok(t, id);
    return t;
  });
}

function probeArgv(nonce: string, dbCheck: boolean, targets: TargetSpec[]): string[] {
  const args = [nonce, dbCheck ? "1" : "0"];
  for (const t of targets) args.push(t.id, t.kind, t.cli ?? "-", t.command, t.customWrapper ? "1" : "0");
  return args;
}

function runProbe(env: NodeJS.ProcessEnv, targets: TargetSpec[], opts: { dbCheck?: boolean } = {}) {
  const nonce = "abc123def4567890";
  const r = spawnSync("/bin/sh", ["-c", buildProbeScript(), "rex-pack-probe", ...probeArgv(nonce, opts.dbCheck ?? false, targets)], {
    env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000,
  });
  const raw = extractFramedJson(r.stdout, nonce);
  const text = extractFramedText(r.stdout, nonce);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, raw, text, inv: inventoryFromProbe(raw, targets, "test") };
}

/** A host with a home dir and a private PATH: FAKE (tools under test), then the minimal toolset. */
function host(extraTools: string[] = []) {
  const root = tmp();
  const home = join(root, "home");
  const fake = join(root, "fake bin");
  const marks = join(root, "marks");
  mkdirSync(home, { recursive: true });
  mkdirSync(fake, { recursive: true });
  mkdirSync(marks, { recursive: true });
  // Default ps: nothing running.
  exe(join(fake, "ps"), "#!/bin/sh\nexit 0\n");
  const mini = miniBin(root, extraTools);
  const env: NodeJS.ProcessEnv = { PATH: `${fake}:${mini}`, HOME: home, MARKS: marks, LANG: "C" };
  return { root, home, fake, marks, mini, env, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/**
 * A fake `ps` that answers like the real one: `pid ppid args` rows for `-o pid=,ppid=,args=` and
 * `pid comm` rows for `-o pid=,comm=` (comm defaults to the first args token; give the full path
 * explicitly for executables whose path has spaces, as macOS reports it).
 */
function fakePs(dir: string, rows: Array<string | [line: string, comm: string]>): void {
  const lines = rows.map((r) => (typeof r === "string" ? r : r[0]));
  const comms = rows.map((r) => {
    const line = typeof r === "string" ? r : r[0];
    const [pid, , first] = line.trim().split(/\s+/);
    return `${pid} ${typeof r === "string" ? first : r[1]}`;
  });
  exe(join(dir, "ps"), [
    "#!/bin/sh",
    'case "$*" in',
    `  *comm=*) cat <<'EOF'\n${comms.join("\n")}\nEOF\n  ;;`,
    `  *args=*) cat <<'EOF'\n${lines.join("\n")}\nEOF\n  ;;`,
    "esac",
  ].join("\n"));
}

// ---------------------------------------------------------------------------------------------------
// Probe script

test("probe passes paths with spaces and apostrophes as exact argv and never executes custom wrappers", () => {
  const h = host();
  try {
    const quoted = join(h.root, "dir with 'quotes'");
    const claude = exe(join(quoted, "claude"), [
      "#!/bin/sh",
      'printf "%s\\n" "$#" "$@" > "$MARKS/claude-argv"',
      'echo "2.1.400 (Claude Code)"',
    ].join("\n"));
    const wrapper = exe(join(quoted, "fake-claude"), '#!/bin/sh\ntouch "$MARKS/wrapper-ran"\n');
    const evilId = "evil$(touch pwned)'x";
    const targets: TargetSpec[] = [
      ...builtins("claude"),
      { id: evilId, kind: "cli", cli: "claude", label: "evil", command: wrapper, aliases: [], customWrapper: true },
    ];
    const r = runProbe({ ...h.env, PATH: `${quoted}:${h.env.PATH}` }, targets);
    assert.equal(r.status, 0, r.stderr);
    const c = r.inv.clis.claude!;
    assert.equal(c.installed, true);
    assert.equal(c.resolvedPath, claude);
    assert.equal(c.versionRaw, "2.1.400", "only the parsed version token leaves the host");
    assert.deepEqual(readFileSync(join(h.marks, "claude-argv"), "utf8").split("\n").filter(Boolean), ["1", "--version"]);
    const w = r.inv.clis[evilId]!;
    assert.ok(w, "custom wrapper keyed by its exact id");
    assert.equal(w.installed, true);
    assert.equal(w.resolvedPath, wrapper);
    assert.equal(w.versionRaw, null);
    assert.equal(w.customWrapper, true);
    assert.equal(existsSync(join(h.marks, "wrapper-ran")), false, "custom wrapper must never run");
    assert.equal(existsSync(join(process.cwd(), "pwned")), false);
    assert.equal(existsSync(join(h.home, "pwned")), false);
  } finally {
    h.cleanup();
  }
});

test("probe never runs a lazy mise shim: mise which fails -> not installed; succeeds -> real binary only", () => {
  const h = host();
  try {
    const shims = join(h.home, ".local/share/mise/shims");
    const codexReal = exe(join(h.home, ".local/share/mise/installs/codex/0.173.0/codex"), [
      "#!/bin/sh", 'printf "%s\\n" "$@" > "$MARKS/codex-real-argv"', 'echo "codex-cli 0.173.0"',
    ].join("\n"));
    const mise = exe(join(h.fake, "mise"), [
      "#!/bin/sh",
      'name=$(basename "$0")',
      'if [ "$name" != mise ]; then touch "$MARKS/shim-ran-$name"; echo "installing $name"; exit 0; fi',
      'echo "$*" >> "$MARKS/mise-calls"',
      `if [ "$1" = which ] && [ "$2" = codex ]; then echo '${codexReal}'; exit 0; fi`,
      'if [ "$1" = which ]; then echo "mise ERROR $2 is not installed" >&2; exit 1; fi',
      'touch "$MARKS/mise-other"; exit 1',
    ].join("\n"));
    mkdirSync(shims, { recursive: true });
    symlinkSync(mise, join(shims, "muse"));
    symlinkSync(mise, join(shims, "codex"));
    const r = runProbe({ ...h.env, PATH: `${shims}:${h.env.PATH}` }, builtins("muse", "codex"));
    assert.equal(r.status, 0, r.stderr);
    const muse = r.inv.clis.muse!;
    assert.equal(muse.installed, false);
    assert.equal(muse.isMiseShim, true);
    assert.equal(muse.versionRaw, null);
    const codex = r.inv.clis.codex!;
    assert.equal(codex.installed, true);
    assert.equal(codex.isMiseShim, true);
    assert.equal(codex.miseTool, "codex");
    assert.equal(codex.realPath, codexReal);
    assert.equal(codex.versionRaw, "0.173.0");
    assert.equal(readFileSync(join(h.marks, "codex-real-argv"), "utf8").trim(), "--version");
    const marks = readdirSync(h.marks);
    assert.ok(!marks.some((m) => m.startsWith("shim-ran-")), `a shim ran: ${marks.join(", ")}`);
    assert.ok(!marks.includes("mise-other"));
    assert.deepEqual(readFileSync(join(h.marks, "mise-calls"), "utf8").trim().split("\n").sort(), ["which codex", "which muse"]);
  } finally {
    h.cleanup();
  }
});

test("probe unsets MUSE_LAUNCHER_INSTALL and sets MUSE_NO_AUTO_UPDATE=1 before running muse", () => {
  const h = host();
  try {
    exe(join(h.fake, "muse"), [
      "#!/bin/sh",
      "# Muse launcher v4: execs muse-bin-<version>",
      'echo "MLI=${MUSE_LAUNCHER_INSTALL-unset} NAU=${MUSE_NO_AUTO_UPDATE-unset}" > "$MARKS/muse-env"',
      'if [ -n "${MUSE_LAUNCHER_INSTALL-}" ]; then touch "$MARKS/muse-installed"; fi',
      'echo "Muse Code 1.4.25 (1.4.25-R9361.1)"',
    ].join("\n"));
    const r = runProbe({ ...h.env, MUSE_LAUNCHER_INSTALL: "1", MUSE_NO_AUTO_UPDATE: "0" }, builtins("muse"));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(h.marks, "muse-env"), "utf8").trim(), "MLI=unset NAU=1");
    assert.equal(existsSync(join(h.marks, "muse-installed")), false);
    assert.equal(r.inv.clis.muse!.isMuseLauncher, true);
    assert.equal(r.inv.clis.muse!.versionRaw, "1.4.25-R9361.1");
  } finally {
    h.cleanup();
  }
});

test("probe detects Pi's update override (env or settings) without running it or pi update", () => {
  const h = host(["python3"]);
  try {
    exe(join(h.fake, "pi"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$MARKS/pi-calls"\necho 1.6.1\n');
    const r = runProbe({ ...h.env, PI_SELF_UPDATE_COMMAND: `touch ${join(h.marks, "override-ran")}` }, builtins("pi"));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.inv.clis.pi!.piSelfUpdateOverride, "PI_SELF_UPDATE_COMMAND");
    assert.ok(!r.text!.includes("touch"), "the override command itself is not reported");

    mkdirSync(join(h.home, ".pi/agent"), { recursive: true });
    writeFileSync(join(h.home, ".pi/agent/settings.json"), JSON.stringify({ selfUpdateCommand: "sudo pi-updater" }, null, 2));
    const r2 = runProbe(h.env, builtins("pi"));
    assert.match(r2.inv.clis.pi!.piSelfUpdateOverride ?? "", /selfUpdateCommand/);

    writeFileSync(join(h.home, ".pi/agent/settings.json"), JSON.stringify({ theme: "dark" }));
    assert.equal(runProbe(h.env, builtins("pi")).inv.clis.pi!.piSelfUpdateOverride, null);

    assert.equal(existsSync(join(h.marks, "override-ran")), false);
    assert.deepEqual(readFileSync(join(h.marks, "pi-calls"), "utf8").trim().split("\n"), ["--version", "--version", "--version"]);
  } finally {
    h.cleanup();
  }
});

test("probe projects ps on the host: counts only, secrets never leave, helpers and rex-pack ignored", () => {
  const h = host();
  try {
    const lines = [
      "  100     1 /usr/local/bin/agy --resume abc",
      "  101     1 /home/u/.local/share/muse/muse-bin-1.4.25 --session x",
      "  102     1 node /home/u/.local/share/mise/installs/node/26/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js --mode rpc",
      "  103     1 /Users/u/.local/bin/claude --chrome-native-host chrome-extension://abc/",
      "  104     1 /Applications/Grok Bot.app/Contents/MacOS/grok --type=renderer",
      "  105     1 /Applications/ChatGPT for Chrome/codex --helper",
      "  106     1 rex-pack wait agy-123",
      "  107     1 node /Users/u/rex-pack/dist/cli.js wait agy-456",
      `  108     1 /usr/local/bin/claude --api-key ${SECRET} -p hello`,
      "  109     1 node /opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js exec",
      "  110     1 /Library/Crashpad/grok_handler --database=x",
    ];
    fakePs(h.fake, [
      ...lines.map((l): string | [string, string] => {
        if (l.includes("Grok Bot.app")) return [l, "/Applications/Grok Bot.app/Contents/MacOS/grok"];
        if (l.includes("ChatGPT for Chrome")) return [l, "/Applications/ChatGPT for Chrome/codex"];
        if (/^\s*10[279] /.test(l)) return [l, "/opt/homebrew/bin/node"];
        return l;
      }),
      // A real CLI working on a file inside an app bundle is still that CLI, not a desktop helper.
      "  111     1 claude /Applications/Foo.app/Contents/Info.plist",
      // An executable whose path has spaces (ps comm carries the full path on macOS).
      ["  112     1 /Users/u/My Tools/grok --resume x", "/Users/u/My Tools/grok"],
      // Interpreter flags (with and without values) before the script.
      ["  113     1 node --experimental-strip-types --require ./hook.js /opt/n/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js", "/opt/n/bin/node"],
      // The desktop app's own bundled executable is a helper.
      ["  114     1 /Applications/Claude.app/Contents/MacOS/claude --type=gpu", "/Applications/Claude.app/Contents/MacOS/claude"],
    ]);
    const targets = builtins("claude", "codex", "agy", "pi", "grok", "muse");
    const r = runProbe(h.env, targets);
    assert.equal(r.status, 0, r.stderr);
    for (const out of [r.stdout, r.stderr, r.text ?? "", JSON.stringify(r.raw), JSON.stringify(r.inv)]) {
      assert.ok(!out.includes(SECRET), "secret leaked");
      assert.ok(!out.includes("sk-secret"), "secret prefix leaked");
      assert.ok(!out.includes("chrome-extension"), "raw ps args leaked");
    }
    const counts = (r.raw as { ps: { ok: boolean; counts: Record<string, number> } }).ps;
    assert.equal(counts.ok, true);
    assert.deepEqual(counts.counts, { claude: 2, codex: 1, agy: 1, pi: 2, grok: 1, muse: 1 });
    assert.equal(r.inv.clis.agy!.inUse, true);
    assert.equal(r.inv.clis.agy!.inUseReason, "1 running process");
    assert.equal(r.inv.clis.grok!.inUse, true, "the space-path grok counts; the Grok Bot and Crashpad helpers do not");
    assert.equal(r.inv.clis.grok!.inUseUnknown, false);
  } finally {
    h.cleanup();
  }
});

test("probe reports inUseUnknown when ps fails", () => {
  const h = host();
  try {
    exe(join(h.fake, "ps"), "#!/bin/sh\necho 'ps: not permitted' >&2\nexit 1\n");
    const r = runProbe(h.env, builtins("claude"));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.inv.clis.claude!.inUseUnknown, true);
    assert.equal(r.inv.clis.claude!.inUse, false);
  } finally {
    h.cleanup();
  }
});

function makeJobsDb(path: string, legacy: boolean, rows: Array<[string, string | null, string]>): void {
  const db = new DatabaseSync(path);
  db.exec(legacy
    ? "CREATE TABLE jobs (id TEXT PRIMARY KEY, provider TEXT NOT NULL, status TEXT NOT NULL)"
    : "CREATE TABLE jobs (id TEXT PRIMARY KEY, provider TEXT NOT NULL, worker_name TEXT, status TEXT NOT NULL)");
  rows.forEach(([provider, worker, status], i) => {
    if (legacy) db.prepare("INSERT INTO jobs VALUES (?, ?, ?)").run(`j${i}`, provider, status);
    else db.prepare("INSERT INTO jobs VALUES (?, ?, ?, ?)").run(`j${i}`, provider, worker, status);
  });
  db.close();
}

test("probe checks active rex-pack jobs read-only: current and legacy schema, unreadable, and no sqlite3", () => {
  const h = host(["sqlite3"]);
  try {
    const state = join(h.root, "state dir");
    mkdirSync(state, { recursive: true });
    const env = { ...h.env, REX_PACK_STATE_DIR: state };
    const targets = [...builtins("claude", "codex", "agy")].map((t) => (t.id === "claude" ? { ...t, aliases: ["opus"] } : t));
    const dbPath = join(state, "jobs.sqlite");

    makeJobsDb(dbPath, false, [["claude", "opus", "running"], ["codex", null, "done"], ["agy", null, "waiting"]]);
    const before = readFileSync(dbPath);
    let r = runProbe(env, targets, { dbCheck: true });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.inv.clis.claude!.inUse, true);
    assert.equal(r.inv.clis.claude!.inUseReason, "1 active rex-pack job");
    assert.equal(r.inv.clis.codex!.inUse, false);
    assert.equal(r.inv.clis.agy!.inUse, true);
    assert.ok(readFileSync(dbPath).equals(before), "the probe must not write the jobs database");

    rmSync(dbPath);
    makeJobsDb(dbPath, true, [["codex", null, "running"]]);
    r = runProbe(env, targets, { dbCheck: true });
    assert.equal(r.inv.clis.codex!.inUse, true);
    assert.equal(r.inv.clis.claude!.inUseUnknown, false);

    rmSync(dbPath);
    writeFileSync(dbPath, "this is not a database at all, not even close............................................");
    r = runProbe(env, targets, { dbCheck: true });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.inv.clis.claude!.inUseUnknown, true);

    // An existing database with no sqlite3 and no python3 on the host: a waiting job may have no
    // process yet, so in-use is unknown (and the classifier leaves the target alone).
    rmSync(dbPath);
    makeJobsDb(dbPath, false, [["agy", "neon", "waiting"]]);
    rmSync(join(h.mini, "sqlite3"));
    r = runProbe(env, targets, { dbCheck: true });
    assert.equal(r.status, 0, r.stderr);
    assert.equal((r.raw as { jobs: { state: string } }).jobs.state, "no_sqlite");
    assert.equal(r.inv.clis.claude!.inUseUnknown, true);
    assert.equal(r.inv.clis.agy!.inUseUnknown, true);

    // python3's sqlite3 module is the read-only fallback, and the job counts under its provider.
    symlinkSync(which("python3")!, join(h.mini, "python3"));
    const beforePy = readFileSync(dbPath);
    r = runProbe(env, targets, { dbCheck: true });
    assert.equal((r.raw as { jobs: { state: string } }).jobs.state, "ok");
    assert.equal(r.inv.clis.agy!.inUse, true, "a waiting `neon` job (provider agy) marks agy in use");
    assert.equal(r.inv.clis.agy!.inUseUnknown, false);
    assert.equal(r.inv.clis.claude!.inUse, false);
    assert.ok(readFileSync(dbPath).equals(beforePy), "the python fallback must not write the jobs database");
    rmSync(join(h.mini, "python3"));

    // XDG_STATE_HOME fallback.
    const xdg = join(h.root, "xdg");
    mkdirSync(join(xdg, "rex-pack"), { recursive: true });
    symlinkSync(which("sqlite3")!, join(h.mini, "sqlite3"));
    makeJobsDb(join(xdg, "rex-pack", "jobs.sqlite"), false, [["agy", "agy-high", "blocked"]]);
    r = runProbe({ ...h.env, XDG_STATE_HOME: xdg }, targets.map((t) => (t.id === "agy" ? { ...t, aliases: ["agy-high"] } : t)), { dbCheck: true });
    assert.equal(r.inv.clis.agy!.inUse, true);
  } finally {
    h.cleanup();
  }
});

test("localActiveJobs reads through Store.readOnly and tolerates legacy and unreadable databases", () => {
  const root = tmp();
  try {
    assert.equal(localActiveJobs(join(root, "missing.sqlite")).state, "absent");

    const current = join(root, "current.sqlite");
    new Store(current).close();
    const db = new DatabaseSync(current);
    const insert = db.prepare(`INSERT INTO jobs (id, parent_block, provider, model, label, workdir, job_dir, status, created_at, worker_name)
      VALUES (?, 'block:x', ?, 'cli-default', 'l', '/w', '/j', ?, '2026-12-01T00:00:00Z', ?)`);
    insert.run("a", "claude", "running", "opus");
    insert.run("b", "codex", "done", null);
    insert.run("c", "agy", "launching", null);
    insert.run("d", "agy", "waiting", "neon");
    db.close();
    const cur = localActiveJobs(current);
    assert.equal(cur.state, "ok");
    assert.deepEqual(cur.names, { opus: 1, agy: 1, neon: 1 });
    const byKey = (p: [string | null, string | null, number]) => `${p[0]}/${p[1]}`;
    assert.deepEqual(cur.pairs!.map(byKey).sort(), ["agy/neon", "agy/null", "claude/opus"]);
    // A job launched as the built-in alias `neon` keeps its provider: agy is in use even when this
    // coordinator's config has no `neon` alias.
    const [agy] = builtins("agy");
    const inv = inventoryFromProbe(
      { v: 1, os: "linux", arch: "amd64", clis: { agy: { installed: true } }, ps: { ok: true, counts: {} }, rex: null },
      [{ ...agy!, aliases: [] }], "t", { jobs: { state: "ok", names: { neon: 1 }, pairs: [["agy", "neon", 1]] } },
    );
    assert.equal(inv.clis.agy!.inUse, true);
    assert.equal(inv.clis.agy!.inUseReason, "1 active rex-pack job");
    // Store.readOnly path and the raw fallback agree.
    const legacy = join(root, "legacy.sqlite");
    makeJobsDb(legacy, true, [["grok", null, "running"], ["muse", null, "cancelled"]]);
    assert.deepEqual(localActiveJobs(legacy), { state: "ok", names: { grok: 1 }, pairs: [["grok", null, 1]] });

    const junk = join(root, "junk.sqlite");
    writeFileSync(junk, "garbage".repeat(100));
    assert.equal(localActiveJobs(junk).state, "unreadable");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("probe reports the Rex server without jq or python", () => {
  const h = host();
  try {
    const bin = join(h.home, ".local/bin");
    const rex = exe(join(bin, "rex"), [
      "#!/bin/sh",
      'case "$1 $2" in',
      '  "server status") cat <<EOF',
      "{",
      '  "endpoint": "unix:///tmp/rex.sock",',
      `  "pid": $$,`,
      '  "instance_id": "inst-1",',
      '  "host_id": "host-1",',
      '  "rex_version": "0.1.0-preview.25",',
      '  "session_count": 3,',
      '  "tailscale": { "account": { "login_name": "someone@example.com" } }',
      "}",
      "EOF",
      "  ;;",
      '  "version ") echo "rex 0.1.0-preview.25"; echo "commit: abc" ;;',
      "  *) exit 2 ;;",
      "esac",
    ].join("\n"));
    // The running server's pid is the fake's own pid; ps -p reports the fake binary.
    exe(join(h.fake, "ps"), `#!/bin/sh\nif [ "$1" = -p ]; then echo '${rex}'; fi\nexit 0\n`);
    mkdirSync(join(h.home, ".config/systemd/user"), { recursive: true });
    writeFileSync(join(h.home, ".config/systemd/user/rex.service"), `[Service]\nExecStart=%h/.local/bin/rex server run\n`);
    const r = runProbe({ ...h.env, PATH: `${bin}:${h.env.PATH}` }, builtins("rex-server"));
    assert.equal(r.status, 0, r.stderr);
    const s = r.inv.rexServer;
    assert.equal(s.installed, true);
    assert.equal(s.hostId, "host-1");
    assert.equal(r.inv.hostId, "host-1");
    assert.equal(s.instanceId, "inst-1");
    assert.equal(s.runningVersion, "0.1.0-preview.25");
    assert.equal(s.diskVersion, "0.1.0-preview.25");
    assert.equal(s.channel, "preview");
    assert.equal(s.runningBinaryPath, rex);
    assert.equal(s.pathBinaryPath, rex);
    assert.equal(s.binaryMatchesRunning, true);
    assert.equal(s.binaryWritable, true);
    assert.equal(s.isRexAppManaged, false);
    assert.equal(s.isSystemPackage, false);
    assert.equal(s.activeSessions, 3);
    assert.equal(s.sessionStateUnknown, false);
    if (s.os === "linux") assert.equal(s.serviceManager, "systemd-user");
    else assert.equal(s.serviceManager, "none");
    assert.ok(!r.text!.includes("someone@example.com"));
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------------------------------
// Frames

function frame(nonce: string, json: unknown, width = 0): string {
  const b64 = Buffer.from(JSON.stringify(json)).toString("base64");
  const body = width > 0 ? b64.match(new RegExp(`.{1,${width}}`, "g"))!.join("\r\n") : b64;
  return `__RP_UPD_BEGIN_${nonce}__\n${body}\n__RP_UPD_END_${nonce}__`;
}

test("extractFramedJson handles hard-wrapped base64, banner noise, and damaged or missing frames", () => {
  const doc = { v: 1, path: "/Users/x/dir with 'quotes'/claude", ünï: "çødé" };
  const noisy = `Last login: Mon Dec 1 on ttys001\r\nWelcome to fish!\n${frame("n1", doc, 13)}\n$ \n`;
  assert.deepEqual(extractFramedJson(noisy, "n1"), doc);
  // Terminal soft wraps can split base64 lines anywhere, even mid-quad.
  assert.deepEqual(extractFramedJson(frame("n1", doc, 7), "n1"), doc);
  // Last complete frame wins.
  assert.deepEqual(extractFramedJson(`${frame("n1", { a: 1 })}\n${frame("n1", { a: 2 })}`, "n1"), { a: 2 });
  // Wrong nonce, missing end, missing begin, damaged body, truncated body, non-JSON.
  assert.equal(extractFramedJson(noisy, "n2"), null);
  assert.equal(extractFramedJson(noisy.replace("__RP_UPD_END_n1__", ""), "n1"), null);
  assert.equal(extractFramedJson(noisy.replace("__RP_UPD_BEGIN_n1__", ""), "n1"), null);
  assert.equal(extractFramedJson(noisy.replace(/(__RP_UPD_BEGIN_n1__\s+\S{4})/, "$1!*"), "n1"), null);
  const full = frame("n1", doc);
  assert.equal(extractFramedJson(full.replace(/(__RP_UPD_BEGIN_n1__\n\S{8})\S{4}/, "$1"), "n1"), null);
  assert.equal(extractFramedJson(`__RP_UPD_BEGIN_n1__\n${Buffer.from("not json").toString("base64")}\n__RP_UPD_END_n1__`, "n1"), null);
  assert.equal(extractFramedText(`__RP_UPD_BEGIN_n1__\n\n__RP_UPD_END_n1__`, "n1"), "");
});

// ---------------------------------------------------------------------------------------------------
// Release archive updater

function archiveFixture() {
  const root = tmp("rp archive ");
  const dest = join(root, "rex bin dir", "rex");
  exe(dest, '#!/bin/sh\necho "rex 0.1.0-preview.25"\n');
  const stage = join(root, "stage");
  exe(join(stage, "rex-linux-amd64", "rex"), '#!/bin/sh\necho "rex 0.1.0-preview.27"\n');
  const archive = join(root, "downloads", "rex-darwin-arm64.tar.gz");
  mkdirSync(join(archive, ".."), { recursive: true });
  const tar = spawnSync("tar", ["-czf", archive, "-C", stage, "rex-linux-amd64"]);
  assert.equal(tar.status, 0, String(tar.stderr));
  const sha = createHash("sha256").update(readFileSync(archive)).digest("hex");
  const manifest = (overrides: { sha?: string; url?: string; version?: string } = {}): string => {
    const path = join(root, `manifest-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(path, JSON.stringify({
      schemaVersion: 1, product: "rex", channel: "preview", version: overrides.version ?? "0.1.0-preview.27",
      artifacts: [
        { os: "linux", arch: "amd64", filename: "rex-linux-amd64.tar.gz", sha256: "0".repeat(64), downloadUrl: "file:///nonexistent.tar.gz" },
        {
          os: "darwin", arch: "arm64", filename: "rex-darwin-arm64.tar.gz", sha256: overrides.sha ?? sha,
          downloadUrl: overrides.url ?? pathToFileURL(archive).href,
        },
      ],
    }));
    return pathToFileURL(path).href;
  };
  const run = (manifestUrl: string) => spawnSync("/bin/sh", ["-c", buildRexArchiveUpdateScript(), "rex-archive", manifestUrl, "darwin", "arm64", dest], {
    encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: root }, timeout: 60_000,
  });
  const leftovers = () => readdirSync(join(dest, "..")).filter((f) => f !== "rex");
  return { root, dest, manifest, run, leftovers, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("rex archive updater verifies SHA-256 and atomically replaces the binary", () => {
  const f = archiveFixture();
  try {
    const r = f.run(f.manifest());
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /version=0\.1\.0-preview\.27/);
    assert.match(readFileSync(f.dest, "utf8"), /0\.1\.0-preview\.27/);
    assert.deepEqual(f.leftovers(), []);
    // Already current: no download needed (a broken download URL is never touched).
    const again = f.run(f.manifest({ url: "file:///does/not/exist.tar.gz" }));
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /already at 0\.1\.0-preview\.27/);
  } finally {
    f.cleanup();
  }
});

test("rex archive updater leaves the existing binary intact on bad SHA-256 or failed download", () => {
  const f = archiveFixture();
  try {
    const original = readFileSync(f.dest);
    const bad = f.run(f.manifest({ sha: "a".repeat(64) }));
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /SHA-256 mismatch/);
    assert.ok(readFileSync(f.dest).equals(original));
    assert.deepEqual(f.leftovers(), []);

    const missing = f.run(f.manifest({ url: pathToFileURL(join(f.root, "nope.tar.gz")).href }));
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /download failed/);
    assert.ok(readFileSync(f.dest).equals(original));
    assert.deepEqual(f.leftovers(), []);

    const noManifest = f.run(pathToFileURL(join(f.root, "no-manifest.json")).href);
    assert.notEqual(noManifest.status, 0);
    assert.ok(readFileSync(f.dest).equals(original));
  } finally {
    f.cleanup();
  }
});

test("LocalRunner runs the archive action through the same script", async () => {
  const f = archiveFixture();
  try {
    const url = f.manifest();
    const runner = new LocalRunner({ env: { PATH: "/usr/bin:/bin", HOME: f.root }, manifestUrl: () => url });
    const action: ExecAction = { kind: "rex-archive", channel: "preview", os: "darwin", arch: "arm64", destPath: f.dest, serviceManager: "none" };
    const r = await runner.execAction(action, { timeoutMs: 60_000 });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(readFileSync(f.dest, "utf8"), /preview\.27/);
  } finally {
    f.cleanup();
  }
});

// ---------------------------------------------------------------------------------------------------
// LocalRunner

test("LocalRunner keeps argv exact, applies env changes non-interactively, and kills on timeout or abort", async () => {
  const root = tmp();
  try {
    const runner = new LocalRunner({ env: { PATH: "/usr/bin:/bin", HOME: root, MUSE_LAUNCHER_INSTALL: "1", REX_PACK_STATE_DIR: "/x" } });
    const r = await runner.execAction({
      kind: "argv", file: "/bin/sh",
      args: ["-c", 'printf "[%s]\\n" "$@"; echo "CI=$CI MLI=${MUSE_LAUNCHER_INSTALL-unset} X=$X RP=${REX_PACK_STATE_DIR-unset}"; pwd', "sh", "a b", "it's", "$(nope)"],
      env: { MUSE_LAUNCHER_INSTALL: null, X: "1" },
      cwd: root,
    }, { timeoutMs: 10_000 });
    assert.equal(r.exitCode, 0, r.stderr);
    const lines = r.stdout.trim().split("\n");
    assert.deepEqual(lines.slice(0, 3), ["[a b]", "[it's]", "[$(nope)]"]);
    assert.equal(lines[3], "CI=1 MLI=unset X=1 RP=unset");
    assert.ok([root, realpathSync(root)].includes(lines[4]!), lines[4]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const runner = new LocalRunner({ env: { PATH: "/usr/bin:/bin" } });
  const t0 = Date.now();
  const slow = await runner.execAction({ kind: "argv", file: "/bin/sh", args: ["-c", "sleep 30"] }, { timeoutMs: 300 });
  assert.equal(slow.timedOut, true);
  assert.equal(slow.exitCode, null);
  assert.ok(Date.now() - t0 < 5000);

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  const aborted = await runner.execAction({ kind: "argv", file: "/bin/sh", args: ["-c", "sleep 30"] }, { timeoutMs: 30_000, signal: ac.signal });
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.exitCode, null);
});

test("LocalRunner probes with its local jobs database and re-resolves mise which for versions", async () => {
  const h = host(["sqlite3"]);
  try {
    const state = join(h.root, "state");
    mkdirSync(state, { recursive: true });
    makeJobsDb(join(state, "jobs.sqlite"), true, [["grok", null, "running"]]);
    exe(join(h.fake, "grok"), "#!/bin/sh\necho 'grok 1.0.97 (abc) [stable]'\n");
    // After `mise upgrade`, the old versioned path is gone; `mise which` names the new one.
    const newGrok = exe(join(h.home, ".local/share/mise/installs/grok/1.0.98/grok"), "#!/bin/sh\necho 'grok 1.0.98 (def) [stable]'\n");
    exe(join(h.fake, "mise"), `#!/bin/sh\n[ "$1" = which ] && [ "$2" = grok ] && { echo '${newGrok}'; exit 0; }\nexit 1\n`);
    const runner = new LocalRunner({ env: { ...h.env, REX_PACK_STATE_DIR: state } });
    const [grok] = builtins("grok");
    const inv = await runner.probeHost([grok!]);
    assert.equal(inv.probeError, undefined);
    assert.equal(inv.clis.grok!.inUse, true);
    assert.match(inv.clis.grok!.inUseReason ?? "", /rex-pack job/);
    assert.equal(await runner.readTargetVersion(grok!, { miseTool: "grok" }), "1.0.98");
    assert.equal(await runner.readTargetVersion(grok!, {}), "1.0.97");
    const pre = await runner.preflightTarget(grok!);
    assert.ok("versionRaw" in pre && pre.installed);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------------------------------
// RexRemoteRunner

type Handler = (args: string[], opts: { timeoutMs?: number; signal?: AbortSignal }) => Promise<Partial<ExecResult>> | Partial<ExecResult>;

class FakeRex implements RexExec {
  calls: Array<{ args: string[]; signalAborted: boolean | null; at: number }> = [];
  events: string[];
  private handlers: Record<string, Handler>;
  constructor(handlers: Record<string, Handler>, events: string[] = []) {
    this.handlers = handlers;
    this.events = events;
  }
  async runRex(args: string[], opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ExecResult> {
    assert.equal(args[0], "-S");
    const rest = args.slice(2);
    const sub = rest[0] === "server" ? `server ${rest[1]}` : rest[0]!;
    this.calls.push({ args: rest, signalAborted: opts.signal ? opts.signal.aborted : null, at: Date.now() });
    this.events.push(`rex ${sub}`);
    const handler = this.handlers[sub];
    const r = handler ? await handler(rest, opts) : { exitCode: 0 };
    return { exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: false, durationMs: 1, ...r };
  }
  sub(name: string) {
    return this.calls.filter((c) => (c.args[0] === "server" ? `server ${c.args[1]}` : c.args[0]) === name);
  }
}

const CREATED = (sid = "session:s1", bid = "block:b1") => JSON.stringify({
  session_id: sid, initial_windows: [{ window_id: "window:w1", block_ids: [bid], revision: 1 }],
});

/** A fake Rex host that really runs the session command locally and serves a hard-wrapped capture. */
function executingRex(env: NodeJS.ProcessEnv, extra: Record<string, Handler> = {}) {
  let output = "";
  let code = 0;
  const rex = new FakeRex({
    new: (args) => {
      const dash = args.indexOf("--");
      const [file, ...rest] = args.slice(dash + 1);
      const r = spawnSync(file!, rest, { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
      code = r.status ?? 1;
      const merged = `Last login: today\r\n${r.stdout}${r.stderr}`;
      // An 80-column terminal hard-wraps long lines.
      output = merged.split("\n").flatMap((l) => l.match(/.{1,80}/g) ?? [""]).join("\n");
      return { exitCode: 0, stdout: CREATED() };
    },
    wait: () => ({ exitCode: code, stdout: JSON.stringify({ exit_code: code, ...(code ? { error: `exit status ${code}` } : {}) }) }),
    capture: () => ({ exitCode: 0, stdout: output }),
    kill: () => ({ exitCode: 0 }),
    ...extra,
  });
  return rex;
}

test("RexRemoteRunner: new -> wait -> capture -> kill, with exact argv and separate stdout/stderr", async () => {
  const events: string[] = [];
  const rex = executingRex({ PATH: "/usr/bin:/bin", HOME: tmpdir() });
  rex.events = events;
  const runner = new RexRemoteRunner({
    rex, selector: "afk", hostLabel: "afk", nonce: () => "feedc0de12345678",
    onSessionNonce: (label) => events.push(`register ${label}`),
  });
  const r = await runner.execAction({
    kind: "argv", file: "/bin/sh",
    args: ["-c", 'printf "[%s]\\n" "$@"; echo "warn CI=$CI" >&2; exit 3', "sh", "dir with 'quotes'", "$(x)"],
  }, { timeoutMs: 20_000 });
  assert.equal(r.exitCode, 3);
  assert.equal(r.stdout, "[dir with 'quotes']\n[$(x)]\n");
  assert.equal(r.stderr, "warn CI=1\n");
  assert.equal(r.transportError, undefined);
  assert.equal(r.cleanupWarning, undefined);
  assert.deepEqual(events, [`register ${UPDATE_SESSION_PREFIX}feedc0de12345678`, "rex new", "rex wait", "rex capture", "rex kill"]);
  const newArgs = rex.sub("new")[0]!.args;
  assert.deepEqual(newArgs.slice(0, 5), ["new", `${UPDATE_SESSION_PREFIX}feedc0de12345678`, "--keep-open", "--json", "--"]);
  const waitArgs = rex.sub("wait")[0]!.args;
  assert.deepEqual([waitArgs[1], waitArgs[2], waitArgs[5], waitArgs[6]], ["-s", "session:s1", "--json", "block:b1"]);
  assert.deepEqual(rex.sub("kill")[0]!.args, ["kill", "session:s1"]);
  assert.equal(runner.registeredNonces.size, 0);
});

test("RexRemoteRunner probes a remote host through the wrapper and subtracts its own session", async () => {
  const h = host(["sqlite3"]);
  try {
    exe(join(h.fake, "codex"), "#!/bin/sh\necho 'codex-cli 0.172.0'\n");
    fakePs(h.fake, [`  9 1 /usr/bin/codex --token ${SECRET}`]);
    const rex = executingRex(h.env);
    const runner = new RexRemoteRunner({ rex, selector: "clawd", hostLabel: "Clawd Mac Mini" });
    const inv = await runner.probeHost(builtins("codex", "claude"));
    assert.equal(inv.probeError, undefined);
    assert.equal(inv.hostLabel, "Clawd Mac Mini");
    assert.equal(inv.clis.codex!.installed, true);
    assert.equal(inv.clis.codex!.versionRaw, "0.172.0");
    assert.equal(inv.clis.codex!.inUse, true);
    assert.equal(inv.clis.claude!.installed, false);
    const captured = (await rex.runRex(["-S", "clawd", "capture"])).stdout;
    assert.ok(!captured.includes(SECRET), "secret reached remote scrollback");
    assert.ok(!JSON.stringify(inv).includes(SECRET));
  } finally {
    h.cleanup();
  }
});

test("RexRemoteRunner reconciles an ambiguous `new` by nonce and kills the orphan", async () => {
  let label = "";
  const rex = new FakeRex({
    new: (args) => {
      label = args[1]!;
      return { exitCode: null, timedOut: false, transportError: "connection reset", stderr: "Error: connection reset by peer" };
    },
    ls: () => ({
      exitCode: 0,
      stdout: JSON.stringify({ sessions: [{ session_id: "session:other", label: "work" }, { session_id: "session:orphan", label }] }),
    }),
    kill: () => ({ exitCode: 0 }),
  });
  const runner = new RexRemoteRunner({ rex, selector: "afk" });
  const r = await runner.execAction({ kind: "argv", file: "true", args: [] }, { timeoutMs: 10_000 });
  assert.equal(r.exitCode, null);
  assert.match(r.transportError ?? "", /rex new failed/);
  assert.deepEqual(rex.sub("kill").map((c) => c.args), [["kill", "session:orphan"]]);
  assert.equal(r.cleanupWarning, undefined);
  assert.equal(runner.registeredNonces.size, 0);
  assert.equal(rex.sub("wait").length, 0);
});

test("RexRemoteRunner reports unconfirmed cleanup when ls or kill replies are lost", async () => {
  const rex = executingRex({ PATH: "/usr/bin:/bin" }, {
    kill: () => ({ exitCode: null, transportError: "EOF", stderr: "Error: connection lost" }),
  });
  const runner = new RexRemoteRunner({ rex, selector: "afk", hostLabel: "afk" });
  const r = await runner.execAction({ kind: "argv", file: "/bin/echo", args: ["ok"] }, { timeoutMs: 20_000 });
  assert.equal(r.exitCode, 0, "the command's own result is not masked");
  assert.equal(r.stdout, "ok\n");
  assert.match(r.cleanupWarning ?? "", /could not confirm cleanup of Rex session rex-pack-update-[0-9a-f]+ \(session:s1\) on afk/);
  assert.equal(runner.cleanupWarnings.length, 1);
  assert.equal(runner.registeredNonces.size, 1, "the nonce stays registered for later reconciliation");

  const lost = new FakeRex({ new: () => ({ exitCode: null, timedOut: true }), ls: () => ({ exitCode: null, transportError: "down" }) });
  const runner2 = new RexRemoteRunner({ rex: lost, selector: "afk", hostLabel: "afk" });
  const r2 = await runner2.execAction({ kind: "argv", file: "true", args: [] }, { timeoutMs: 2_000 });
  assert.equal(r2.timedOut, true);
  assert.match(r2.cleanupWarning ?? "", /could not confirm cleanup on afk/);
});

function hangingWait(): Handler {
  return (_args, opts) => new Promise((resolve) => {
    const done = (r: Partial<ExecResult>) => { clearTimeout(t); resolve(r); };
    const t = setTimeout(() => done({ exitCode: 1, stderr: "Error: wait timed out after 1s: context deadline exceeded", timedOut: false }), opts.timeoutMs ?? 60_000);
    opts.signal?.addEventListener("abort", () => done({ exitCode: null, aborted: true }), { once: true });
  });
}

test("RexRemoteRunner timeout still runs a bounded cleanup kill", async () => {
  const rex = new FakeRex({ new: () => ({ exitCode: 0, stdout: CREATED() }), wait: hangingWait(), kill: () => ({ exitCode: 0 }) });
  const runner = new RexRemoteRunner({ rex, selector: "afk" });
  const t0 = Date.now();
  const r = await runner.execAction({ kind: "argv", file: "sleep", args: ["600"] }, { timeoutMs: 1_500 });
  assert.equal(r.timedOut, true);
  assert.equal(r.exitCode, null);
  assert.ok(Date.now() - t0 < 6_000);
  assert.equal(rex.sub("kill").length, 1);
  // The remote watchdog gets the same budget as the target.
  const newArgs = rex.sub("new")[0]!.args;
  const wrapperArgs = newArgs.slice(newArgs.indexOf("rex-pack-update") + 1);
  assert.equal(wrapperArgs[1], "2");
});

test("RexRemoteRunner abort still runs cleanup kill with its own live signal", async () => {
  const rex = new FakeRex({ new: () => ({ exitCode: 0, stdout: CREATED("session:abc") }), wait: hangingWait(), kill: () => ({ exitCode: 0 }) });
  const runner = new RexRemoteRunner({ rex, selector: "afk" });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  const r = await runner.execAction({ kind: "argv", file: "sleep", args: ["600"] }, { timeoutMs: 60_000, signal: ac.signal });
  assert.equal(r.aborted, true);
  const kills = rex.sub("kill");
  assert.equal(kills.length, 1);
  assert.deepEqual(kills[0]!.args, ["kill", "session:abc"]);
  assert.equal(kills[0]!.signalAborted, false);
  assert.equal(runner.registeredNonces.size, 0);

  // Aborted while `new` was in flight: reconcile by nonce.
  const rex2 = new FakeRex({
    new: (_a, opts) => new Promise((resolve) => opts.signal?.addEventListener("abort", () => resolve({ aborted: true }), { once: true })),
    ls: () => ({ exitCode: 0, stdout: JSON.stringify({ sessions: [] }) }),
  });
  const runner2 = new RexRemoteRunner({ rex: rex2, selector: "afk" });
  const ac2 = new AbortController();
  setTimeout(() => ac2.abort(), 50);
  const r2 = await runner2.execAction({ kind: "argv", file: "true", args: [] }, { timeoutMs: 60_000, signal: ac2.signal });
  assert.equal(r2.aborted, true);
  assert.ok(rex2.sub("ls").length >= 8, `an empty list after an ambiguous create is polled across the budget (${rex2.sub("ls").length})`);
  assert.ok(rex2.sub("ls").every((c) => c.signalAborted === false));
  assert.equal(runner2.registeredNonces.size, 0);
});

test("the remote wrapper's watchdog kills a hanging child even with nobody waiting", () => {
  const rex = executingRex({ PATH: "/usr/bin:/bin" });
  // Drive the wrapper directly as Rex would, with a 1-second watchdog.
  return (async () => {
    const runner = new RexRemoteRunner({ rex, selector: "afk" });
    const t0 = Date.now();
    const r = await runner.execAction({ kind: "argv", file: "/bin/sh", args: ["-c", "sleep 60"] }, { timeoutMs: 1_000 });
    assert.ok(Date.now() - t0 < 10_000, "the session command ended on its own watchdog");
    assert.equal(r.timedOut, true);
    assert.equal(r.exitCode, null);
  })();
});

// ---------------------------------------------------------------------------------------------------
// restartRexServer

function restartHarness(
  statuses: Array<Partial<ExecResult> | null>,
  handlers: { stop?: Partial<ExecResult>; exec?: Partial<ExecResult>; serviceLive?: boolean } = {},
) {
  let t = 0;
  const calls: string[] = [];
  const execs: ExecAction[] = [];
  const verifies: string[] = [];
  let i = 0;
  const deps: RestartDeps = {
    now: () => t,
    async verifyService(req) {
      verifies.push(`${req.serviceManager} ${req.previousInstanceId}`);
      return handlers.serviceLive ?? true;
    },
    sleep: async (ms) => { t += ms; },
    pollIntervalMs: 1000,
    async rex(args) {
      t += 100;
      calls.push(args.join(" "));
      const base: ExecResult = { exitCode: 0, stdout: "", stderr: "", timedOut: false, aborted: false, durationMs: 1 };
      if (args[1] === "stop") return { ...base, ...handlers.stop };
      const next = statuses[Math.min(i++, statuses.length - 1)];
      return next === null ? { ...base, exitCode: null, transportError: "connection refused" } : { ...base, ...next };
    },
    async exec(action) {
      execs.push(action);
      return { exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: false, durationMs: 1, ...handlers.exec };
    },
  };
  return { deps, calls, execs, verifies };
}

const status = (instance: string, version = "0.1.0-preview.27", host = "host-1"): Partial<ExecResult> => ({
  exitCode: 0, stdout: JSON.stringify({ host_id: host, instance_id: instance, rex_version: version, session_count: 0, endpoint: "unix:///x" }),
});

const RESTART: RestartOptions = {
  serviceManager: "systemd-user", expectedHostId: "host-1", expectedVersion: "0.1.0-preview.27",
  previousInstanceId: "old", forceActiveSessions: false, serviceVerified: true, timeoutMs: 20_000,
};

test("restart: `server stop --if-idle` refusing a racing session is skipped, not forced", async () => {
  const h = restartHarness([status("old")], { stop: { exitCode: 1, stderr: "Error: server is in use: 1 session, 1 other client" } });
  const r = await restartRexServer(h.deps, RESTART);
  assert.equal(r.status, "skipped_active_sessions");
  assert.match(r.note ?? "", /in use/);
  assert.deepEqual(h.calls, ["server status --json --autostart=false", "server stop --if-idle"]);
  assert.equal(h.execs.length, 0);
});

test("restart: transient disconnect, then new instance on the pinned host with the expected version", async () => {
  const h = restartHarness([status("old"), null, status("old"), null, status("new-1")]);
  const r = await restartRexServer(h.deps, RESTART);
  assert.equal(r.status, "restarted", r.note ?? "");
  assert.equal(r.instanceId, "new-1");
  assert.equal(r.rexVersion, "0.1.0-preview.27");
  assert.equal(h.calls[0], "server status --json --autostart=false", "the instance is confirmed before the stop");
  assert.equal(h.calls[1], "server stop --if-idle");
  assert.ok(h.calls.slice(2).every((c) => c === "server status --json --autostart=false"));
});

test("restart: the old instance staying up past the timeout is a failure", async () => {
  const h = restartHarness([status("old", "0.1.0-preview.25")]);
  const r = await restartRexServer(h.deps, { ...RESTART, timeoutMs: 5_000 });
  assert.equal(r.status, "failed");
  assert.match(r.note ?? "", /old server instance is still running/);
});

test("restart: a new instance with the wrong version or host is not success", async () => {
  const wrongVersion = await restartRexServer(restartHarness([status("old"), status("new", "0.1.0-preview.25")]).deps, RESTART);
  assert.equal(wrongVersion.status, "failed");
  assert.match(wrongVersion.note ?? "", /reports 0\.1\.0-preview\.25, expected 0\.1\.0-preview\.27/);
  const wrongHost = await restartRexServer(restartHarness([status("old"), status("new", "0.1.0-preview.27", "host-2")]).deps, { ...RESTART, timeoutMs: 3_000 });
  assert.equal(wrongHost.status, "failed");
  assert.match(wrongHost.note ?? "", /different Rex host/);
});

test("restart: no surviving supervisor leaves the server running and reports restart_pending", async () => {
  for (const serviceManager of ["none", "unknown", "rex-app"] as const) {
    for (const forceActiveSessions of [false, true]) {
      const h = restartHarness([status("new")]);
      const r = await restartRexServer(h.deps, { ...RESTART, serviceManager, forceActiveSessions });
      assert.equal(r.status, "restart_pending");
      assert.deepEqual(h.calls, [], "never stops a server nothing would start again");
      assert.equal(h.execs.length, 0);
    }
  }
});

test("restart: forced path hands off to the supervisor and verifies the new instance", async () => {
  const systemd = restartHarness([status("old"), null, status("new-2")], { exec: { exitCode: null, transportError: "session ended" } });
  const r = await restartRexServer(systemd.deps, { ...RESTART, forceActiveSessions: true });
  assert.equal(r.status, "restarted", r.note ?? "");
  assert.equal(systemd.calls.includes("server stop --if-idle"), false);
  const action = systemd.execs[0]!;
  assert.equal(action.kind, "argv");
  if (action.kind === "argv") {
    assert.equal(action.file, "systemd-run");
    assert.deepEqual(action.args, ["--user", "--collect", "--quiet", "systemctl", "--user", "restart", "rex.service"]);
  }

  const launchd = restartHarness([status("old"), status("new-3")], { exec: { exitCode: 0 } });
  const r2 = await restartRexServer(launchd.deps, { ...RESTART, serviceManager: "launchd", forceActiveSessions: true });
  assert.equal(r2.status, "restarted");
  const a2 = launchd.execs[0]!;
  assert.ok(a2.kind === "argv" && a2.args.join(" ").includes("launchctl kickstart -k \"gui/$(id -u)/com.superlogical.rex.server\""));
  assert.ok(a2.kind === "argv" && !a2.args.join(" ").includes("nohup"));

  const refused = restartHarness([status("old")], { exec: { exitCode: 5, stderr: "Failed to restart" } });
  const r3 = await restartRexServer(refused.deps, { ...RESTART, forceActiveSessions: true });
  assert.equal(r3.status, "failed");
  assert.match(r3.note ?? "", /supervisor restart failed \(exit 5\)/);
});

test("RexRemoteRunner restart and session queries are scoped to the selector", async () => {
  const rex = new FakeRex({
    "server stop": () => ({ exitCode: 0 }),
    "server status": () => status("new-9"),
    ls: () => ({
      exitCode: 0,
      stdout: JSON.stringify({ sessions: [
        { session_id: "session:a", label: "work" },
        { session_id: "session:b", label: "rex-pack-update-0011" },
        { session_id: "session:c", label: "mine" },
      ] }),
    }),
  });
  const runner = new RexRemoteRunner({ rex, selector: "afk", restart: { sleep: async () => {}, pollIntervalMs: 1 } });
  // Forced: a supervisor handoff needs no host clock reading (this fake host never runs anything).
  const r = await runner.restartRexServer({ ...RESTART, forceActiveSessions: true });
  assert.equal(r.status, "restarted");
  // Only the exact IDs of this run are excluded: another update run's session still counts.
  assert.deepEqual(await runner.queryActiveRexSessions(["session:c"]), { count: 2, unknown: false, sessionIds: ["session:a", "session:b"] });
  assert.deepEqual(await runner.queryRexStatus(), {
    hostId: "host-1", instanceId: "new-9", rexVersion: "0.1.0-preview.27", sessionCount: 0, endpoint: "unix:///x",
  });
  const broken = new RexRemoteRunner({ rex: new FakeRex({ ls: () => ({ exitCode: null, transportError: "x" }) }), selector: "afk" });
  assert.deepEqual(await broken.queryActiveRexSessions([]), { count: null, unknown: true, sessionIds: [] });
});

// ---------------------------------------------------------------------------------------------------
// Round 1 review regressions (probe, wrapper, runners)

/** Every rex-pack frame in a capture, decoded. */
function decodeAllFrames(capture: string): string[] {
  const nonces = [...capture.matchAll(/__RP_UPD_BEGIN_([A-Za-z0-9]+)__/g)].map((m) => m[1]!);
  return [...new Set(nonces)].map((n) => extractFramedText(capture, n) ?? "");
}

/** A fake rex for the host side: `server status` prints the given host ID (or none). */
function hostRex(dir: string, hostId: string | null, extra = ""): string {
  const json = hostId === null ? '{"instance_id":"i1"}' : `{"host_id":"${hostId}","instance_id":"i1"}`;
  return exe(join(dir, "rex"), [
    "#!/bin/sh",
    `if [ "$1 $2" = "server status" ]; then echo '${json}'; exit 0; fi`,
    extra,
    "exit 2",
  ].join("\n"));
}

const CREDS = [
  "Authorization: Bearer SECRETAAA.bbb-ccc",
  "sk-live-SECRETBBBabcdef",
  "ghp_SECRETCCCabcdefghij",
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJTRUNSRVRERCJ9.U0VDUkVURERzaWc",
  "token=SECRETEEE",
  "secret=SECRETFFF",
  "password=SECRETGGG",
  "api_key=SECRETHHH",
  "https://alice:SECRETIII@example.com/repo.git",
];
const CRED_MARKERS = ["SECRETAAA", "SECRETBBB", "SECRETCCC", "eyJzdWIiOiJTRUNSRVRERCJ9", "SECRETEEE", "SECRETFFF", "SECRETGGG", "SECRETHHH", "SECRETIII"];

test("#4 remote wrapper redacts credentials on the host: neither the raw nor the decoded capture holds them", async () => {
  const rex = executingRex({ PATH: "/usr/bin:/bin", HOME: tmpdir() });
  const runner = new RexRemoteRunner({ rex, selector: "afk" });
  const r = await runner.execAction({
    kind: "argv", file: "/bin/sh", args: ["-c", 'for a in "$@"; do echo "out $a"; echo "err $a" >&2; done', "sh", ...CREDS],
  }, { timeoutMs: 20_000 });
  assert.equal(r.exitCode, 0, r.stderr);
  const raw = (await rex.runRex(["-S", "afk", "capture"])).stdout;
  const decoded = decodeAllFrames(raw);
  assert.ok(decoded.length >= 3, "stdout, stderr, and meta frames were decoded");
  for (const text of [raw, ...decoded, r.stdout, r.stderr]) {
    for (const m of CRED_MARKERS) assert.ok(!text.includes(m), `credential ${m} reached scrollback or the result`);
  }
  // Still useful diagnostics, just masked.
  assert.match(r.stdout, /out Authorization: Bearer \*\*\*/);
  assert.match(r.stderr, /err https:\/\/example\.com/);
});

test("#4 #26 probe sends only a parsed, redacted, successful --version line (never stderr or failure text)", () => {
  const h = host();
  try {
    exe(join(h.fake, "claude"), [
      "#!/bin/sh",
      'echo "warning: GITHUB_TOKEN=ghp_SECRETstderr0123456 is set" >&2',
      'echo "2.1.400 (Claude Code)"',
      'echo "debug token=SECRETextra"',
    ].join("\n"));
    exe(join(h.fake, "codex"), '#!/bin/sh\necho "error: requires Node 22.0.0 or newer" >&2\necho "codex-cli 0.9.0 (stale)"\nexit 1\n');
    const r = runProbe(h.env, builtins("claude", "codex"));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.inv.clis.claude!.versionRaw, "2.1.400");
    assert.ok(!r.text!.includes("SECRET"), "stderr and extra lines never enter the inventory frame");
    assert.equal(r.inv.clis.codex!.installed, true);
    assert.equal(r.inv.clis.codex!.versionRaw, null, "a failed --version keeps no version text");
  } finally {
    h.cleanup();
  }
});

test("#26 readTargetVersion needs exit 0 and reads stdout only", async () => {
  const h = host();
  try {
    const failing = exe(join(h.fake, "pi"), '#!/bin/sh\necho "1.6.1"\nexit 1\n');
    const stderrOnly = exe(join(h.root, "other", "pi"), '#!/bin/sh\necho "1.6.2" >&2\n');
    const good = exe(join(h.root, "good", "pi"), '#!/bin/sh\necho "1.6.3"\n');
    const runner = new LocalRunner({ env: h.env });
    const [pi] = builtins("pi");
    assert.equal(await runner.readTargetVersion(pi!, { binaryPath: failing }), null);
    assert.equal(await runner.readTargetVersion(pi!, { binaryPath: stderrOnly }), null);
    assert.equal(await runner.readTargetVersion(pi!, { binaryPath: good }), "1.6.3");
  } finally {
    h.cleanup();
  }
});

test("#5 Pi settings are parsed structurally: multi-line values, unreadable files, and no parser all skip Pi", () => {
  const h = host(["python3"]);
  try {
    exe(join(h.fake, "pi"), "#!/bin/sh\necho 1.6.1\n");
    const dir = join(h.home, ".pi/agent");
    mkdirSync(dir, { recursive: true });
    const settings = join(dir, "settings.json");
    const [pi] = builtins("pi");
    const probe = (env = h.env) => runProbe(env, [pi!]).inv.clis.pi!;

    // The key and its value on different lines (valid JSON a line-oriented grep misses).
    writeFileSync(settings, '{\n  "theme": "dark",\n  "selfUpdateCommand":\n    "sudo pi-updater"\n}\n');
    assert.match(probe().piSelfUpdateOverride ?? "", /selfUpdateCommand in ~\/\.pi\/agent\/settings\.json/);

    // Malformed JSON: the override cannot be ruled out.
    writeFileSync(settings, '{ "selfUpdateCommand": "x", ');
    const malformed = probe();
    assert.equal(malformed.piSelfUpdateOverride, "unreadable");
    assert.equal(classifyCliInstall(pi!, malformed).reason, "custom_update_override");

    // A permission error (skip when running as root, which can read anything).
    writeFileSync(settings, JSON.stringify({ theme: "dark" }));
    if (process.getuid?.() !== 0) {
      chmodSync(settings, 0o000);
      assert.equal(probe().piSelfUpdateOverride, "unreadable");
      chmodSync(settings, 0o644);
    }
    assert.equal(probe().piSelfUpdateOverride, null);

    // PI_CODING_AGENT_DIR settings count too.
    const agentDir = join(h.root, "agent dir");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ selfUpdateCommand: "custom" }));
    assert.match(probe({ ...h.env, PI_CODING_AGENT_DIR: agentDir }).piSelfUpdateOverride ?? "", /PI_CODING_AGENT_DIR/);

    // No python3: node reads it instead. Neither: unreadable.
    rmSync(join(h.mini, "python3"));
    symlinkSync(process.execPath, join(h.fake, "node"));
    writeFileSync(settings, '{\n  "selfUpdateCommand":\n  "x"\n}');
    assert.match(probe().piSelfUpdateOverride ?? "", /selfUpdateCommand/);
    writeFileSync(settings, JSON.stringify({ theme: "dark" }));
    assert.equal(probe().piSelfUpdateOverride, null);
    rmSync(join(h.fake, "node"));
    const none = probe();
    assert.equal(none.piSelfUpdateOverride, "unreadable");
    assert.equal(classifyCliInstall(pi!, none).status, "skipped");
  } finally {
    h.cleanup();
  }
});

test("#6 the executable mise which returns is kept (resolvedExecutable), with a guarded npm, and asdf shims never run", () => {
  const h = host();
  try {
    const shims = join(h.home, ".local/share/mise/shims");
    const node = join(h.home, ".local/share/mise/installs/node/26.1.0");
    const cli = exe(join(node, "lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js"), '#!/bin/sh\necho "1.6.1"\n');
    mkdirSync(join(node, "bin"), { recursive: true });
    symlinkSync("../lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js", join(node, "bin/pi"));
    const npm = exe(join(node, "bin/npm"), `#!/bin/sh\n[ "$1 $2" = "prefix -g" ] && echo '${node}'\n`);
    const mise = exe(join(h.fake, "mise"), [
      "#!/bin/sh",
      'name=$(basename "$0")',
      'if [ "$name" != mise ]; then touch "$MARKS/shim-ran-$name"; exit 0; fi',
      `[ "$1" = which ] && [ "$2" = pi ] && { echo '${join(node, "bin/pi")}'; exit 0; }`,
      `[ "$1" = which ] && [ "$2" = npm ] && { echo '${npm}'; exit 0; }`,
      "exit 1",
    ].join("\n"));
    mkdirSync(shims, { recursive: true });
    symlinkSync(mise, join(shims, "pi"));
    symlinkSync(mise, join(shims, "npm"));
    // An asdf shim that would install something if run.
    const asdf = join(h.home, ".asdf/shims");
    exe(join(asdf, "codex"), '#!/bin/sh\ntouch "$MARKS/shim-ran-asdf-codex"\necho "codex-cli 9.9.9"\n');

    const r = runProbe({ ...h.env, PATH: `${shims}:${asdf}:${h.env.PATH}` }, builtins("pi", "codex"));
    assert.equal(r.status, 0, r.stderr);
    const p = r.inv.clis.pi!;
    assert.equal(p.isMiseShim, true);
    assert.equal(p.resolvedExecutable, join(node, "bin/pi"));
    assert.equal(p.realPath, cli);
    assert.equal(p.npmPackage, "@earendil-works/pi-coding-agent");
    assert.equal(p.npmBinaryPath, npm, "npm is resolved through mise which, never run as a shim");
    assert.equal(p.currentNpmGlobalPrefix, node);
    const plan = classifyCliInstall(builtins("pi")[0]!, p);
    assert.equal(plan.status, "planned");
    assert.ok(plan.action?.kind === "argv" && plan.action.file === join(node, "bin/pi"), JSON.stringify(plan.action));

    const c = r.inv.clis.codex!;
    assert.equal(c.isMiseShim, true);
    assert.equal(c.installed, true);
    assert.equal(c.resolvedExecutable, null);
    assert.equal(c.versionRaw, null);
    assert.equal(classifyCliInstall(builtins("codex")[0]!, c).status, "skipped");
    assert.deepEqual(readdirSync(h.marks).filter((m) => m.startsWith("shim-ran")), []);
  } finally {
    h.cleanup();
  }
});

/** A Rex server host for service checks: fixed PID 4242, a faked OS, and fake service managers. */
function serviceHost(osName: "Linux" | "Darwin") {
  const h = host(["id"]);
  const bin = join(h.home, ".local/bin");
  const rex = exe(join(bin, "rex"), [
    "#!/bin/sh",
    'case "$1 $2" in',
    `  "server status") echo '{"pid": 4242, "instance_id": "inst-1", "host_id": "host-1", "rex_version": "0.1.0-preview.25", "session_count": 0}' ;;`,
    '  "version ") echo "rex 0.1.0-preview.25" ;;',
    "  *) exit 2 ;;",
    "esac",
  ].join("\n"));
  exe(join(h.fake, "ps"), `#!/bin/sh\nif [ "$1" = -p ]; then echo '${rex}'; fi\nexit 0\n`);
  exe(join(h.fake, "uname"), `#!/bin/sh\ncase "$1" in -s) echo ${osName} ;; -m) echo x86_64 ;; esac\n`);
  exe(join(h.fake, "systemctl"), [
    "#!/bin/sh",
    'if [ "$2 $3" = "show rex.socket" ]; then echo "Triggers=${SD_TRIGGERS:-rex.service}"; exit 0; fi',
    'if [ "$2" = show ]; then printf "LoadState=%s\\nActiveState=%s\\nMainPID=%s\\nRestart=%s\\n" "${SD_LOAD:-loaded}" "${SD_ACTIVE:-active}" "${SD_PID:-4242}" "${SD_RESTART:-always}"; exit 0; fi',
    'if [ "$2" = is-active ]; then echo "${SD_SOCKET:-inactive}"; [ "${SD_SOCKET:-}" = active ]; exit $?; fi',
    "exit 1",
  ].join("\n"));
  exe(join(h.fake, "launchctl"), [
    "#!/bin/sh",
    '[ "$1" = print ] || exit 1',
    '[ "${LD_LOADED:-1}" = 1 ] || { echo "Could not find service" >&2; exit 113; }',
    'printf "gui/501/com.superlogical.rex.server = {\\n\\tstate = running\\n\\tpid = %s\\n\\tproperties = %s\\n}\\n" "${LD_PID:-4242}" "${LD_PROPS:-keepalive | runatload}"',
  ].join("\n"));
  if (osName === "Linux") {
    mkdirSync(join(h.home, ".config/systemd/user"), { recursive: true });
    writeFileSync(join(h.home, ".config/systemd/user/rex.service"), "[Service]\nExecStart=%h/.local/bin/rex server run\nRestart=always\n");
  } else {
    mkdirSync(join(h.home, "Library/LaunchAgents"), { recursive: true });
    writeFileSync(join(h.home, "Library/LaunchAgents/com.superlogical.rex.server.plist"), `<plist><string>${rex}</string></plist>`);
  }
  const probe = (env: Record<string, string> = {}) =>
    runProbe({ ...h.env, PATH: `${bin}:${h.env.PATH}`, ...env }, builtins("rex-server")).inv.rexServer;
  return { ...h, rex, probe };
}

test("#7 systemd: serviceVerified only when the loaded unit owns the running PID and restarts it", () => {
  const h = serviceHost("Linux");
  try {
    const ok = h.probe();
    assert.equal(ok.serviceManager, "systemd-user");
    assert.equal(ok.serviceVerified, true);
    assert.equal(h.probe({ SD_PID: "999" }).serviceVerified, false, "a manually started server is not the unit's");
    assert.equal(h.probe({ SD_PID: "0", SD_ACTIVE: "inactive" }).serviceVerified, false, "disabled or stopped unit");
    assert.equal(h.probe({ SD_RESTART: "no" }).serviceVerified, false, "nothing would start it again");
    assert.equal(h.probe({ SD_LOAD: "not-found" }).serviceVerified, false);
    // R1-7: the unit must own the observed PID even with socket activation, and a clean stop must be
    // followed by a start: Restart=always, or an active rex.socket that triggers rex.service.
    assert.equal(h.probe({ SD_PID: "999", SD_SOCKET: "active" }).serviceVerified, false, "a socket never vouches for a server the unit does not own");
    assert.equal(h.probe({ SD_RESTART: "on-failure" }).serviceVerified, false, "on-failure does not restart after a clean stop");
    assert.equal(h.probe({ SD_RESTART: "on-failure", SD_SOCKET: "active" }).serviceVerified, true, "the socket starts it on the next connection");
    assert.equal(h.probe({ SD_RESTART: "on-failure", SD_SOCKET: "active", SD_TRIGGERS: "other.service" }).serviceVerified, false, "a socket for another unit does not count");
    // A unit for a different executable: ownership conflicts, never verified.
    writeFileSync(join(h.home, ".config/systemd/user/rex.service"), "[Service]\nExecStart=/opt/other/rex server run\n");
    const conflict = h.probe();
    assert.equal(conflict.serviceManager, "unknown");
    assert.equal(conflict.serviceVerified, false);
  } finally {
    h.cleanup();
  }
});

test("#7 launchd: serviceVerified only when the loaded LaunchAgent owns the PID and keeps it alive", () => {
  const h = serviceHost("Darwin");
  try {
    const ok = h.probe();
    assert.equal(ok.serviceManager, "launchd");
    assert.equal(ok.serviceVerified, true);
    assert.equal(h.probe({ LD_PID: "999" }).serviceVerified, false);
    assert.equal(h.probe({ LD_PROPS: "runatload" }).serviceVerified, false, "no KeepAlive");
    assert.equal(h.probe({ LD_LOADED: "0" }).serviceVerified, false, "plist on disk but not loaded");
  } finally {
    h.cleanup();
  }
});

test("#7 restart: an unverified service is never stopped (restart_pending), forced or not", async () => {
  for (const forceActiveSessions of [false, true]) {
    for (const serviceVerified of [false, undefined]) {
      const h = restartHarness([status("new")]);
      const r = await restartRexServer(h.deps, { ...RESTART, serviceVerified, forceActiveSessions });
      assert.equal(r.status, "restart_pending");
      assert.match(r.note ?? "", /not verified/);
      assert.deepEqual(h.calls, []);
      assert.equal(h.execs.length, 0);
    }
  }
});

test("#1 restart: no known previous instance ID is a failure and nothing is stopped", async () => {
  for (const previousInstanceId of [null, ""]) {
    const h = restartHarness([status("new")]);
    const r = await restartRexServer(h.deps, { ...RESTART, previousInstanceId });
    assert.equal(r.status, "failed");
    assert.match(r.note ?? "", /instance ID is unknown/);
    assert.deepEqual(h.calls, []);
  }
});

test("#18 restart: a connection reset on `stop --if-idle` polls for the new instance; a clear error fails", async () => {
  const reset = restartHarness([status("old"), null, status("new-5")], { stop: { exitCode: 1, stderr: "Error: read unix @->/x/server.sock: connection reset by peer" } });
  const r = await restartRexServer(reset.deps, RESTART);
  assert.equal(r.status, "restarted", r.note ?? "");
  assert.ok(reset.calls.includes("server status --json --autostart=false"));

  const silent = restartHarness([status("old"), status("new-6")], { stop: { exitCode: 1, stderr: "" } });
  assert.equal((await restartRexServer(silent.deps, RESTART)).status, "restarted");

  const busy = restartHarness([status("old")], { stop: { exitCode: 1, stderr: "Error: refusing to stop: 2 sessions running" } });
  assert.equal((await restartRexServer(busy.deps, RESTART)).status, "skipped_active_sessions");

  const denied = restartHarness([status("old"), status("new-7")], { stop: { exitCode: 2, stderr: "Error: permission denied" } });
  const d = await restartRexServer(denied.deps, RESTART);
  assert.equal(d.status, "failed");
  assert.match(d.note ?? "", /server stop failed \(exit 2\): permission denied/);
  assert.deepEqual(denied.calls, ["server status --json --autostart=false", "server stop --if-idle"]);
});

test("#1 a pinned RexRemoteRunner checks the host ID on the host before running anything", async () => {
  const h = host();
  try {
    const target = join(h.marks, "ran");
    const action: ExecAction = { kind: "argv", file: "/usr/bin/touch", args: [target] };
    for (const [reported, expected] of [["host-2", /different Rex host/], [null, /did not report/]] as const) {
      hostRex(h.fake, reported);
      const runner = new RexRemoteRunner({ rex: executingRex(h.env), selector: "afk", expectedHostId: "host-1" });
      const r = await runner.execAction(action, { timeoutMs: 20_000 });
      assert.equal(r.exitCode, null);
      assert.match(r.transportError ?? "", expected);
      assert.equal(existsSync(target), false, "the command must not run on an unverified host");
    }
    hostRex(h.fake, "host-1");
    const runner = new RexRemoteRunner({ rex: executingRex(h.env), selector: "afk", expectedHostId: "host-1" });
    const ok = await runner.execAction(action, { timeoutMs: 20_000 });
    assert.equal(ok.exitCode, 0, ok.transportError ?? ok.stderr);
    assert.equal(existsSync(target), true);
  } finally {
    h.cleanup();
  }

  // Restart: the server answering the selector must report the pinned host before any stop.
  const rex = new FakeRex({ "server status": () => status("old", "0.1.0-preview.25", "host-2") });
  const pinned = new RexRemoteRunner({ rex, selector: "afk", expectedHostId: "host-1", restart: { sleep: async () => {}, pollIntervalMs: 1 } });
  const r = await pinned.restartRexServer(RESTART);
  assert.equal(r.status, "failed");
  assert.match(r.note ?? "", /different Rex host/);
  assert.equal(rex.sub("server stop").length, 0);
  const other = await pinned.restartRexServer({ ...RESTART, expectedHostId: "host-9" });
  assert.equal(other.status, "failed");
});

test("#2 local operations never follow REX_SERVER to another server", async () => {
  const seen: Array<Record<string, string | null> | undefined> = [];
  const rex: RexExec = {
    async runRex(args, o = {}) {
      seen.push(o.env);
      const out = args[0] === "ls" ? JSON.stringify({ sessions: [] }) : JSON.stringify({ host_id: "h", instance_id: "new" });
      return { exitCode: 0, stdout: out, stderr: "", timedOut: false, aborted: false, durationMs: 1 };
    },
  };
  const runner = new LocalRunner({ env: { PATH: "/usr/bin:/bin", REX_SERVER: "ssh://elsewhere" }, rex, restart: { sleep: async () => {}, pollIntervalMs: 1 } });
  await runner.queryRexStatus();
  await runner.queryActiveRexSessions([]);
  await runner.restartRexServer({ ...RESTART, expectedHostId: "h" });
  assert.ok(seen.length >= 3);
  assert.ok(seen.every((e) => e !== undefined && e.REX_SERVER === null), JSON.stringify(seen));

  // Children and the on-host probe run without it too.
  const h = host();
  try {
    exe(join(h.fake, "rex"), '#!/bin/sh\necho "${REX_SERVER-unset}" >> "$MARKS/rex-server-env"\nexit 1\n');
    const local = new LocalRunner({ env: { ...h.env, REX_SERVER: "ssh://elsewhere" } });
    const child = await local.execAction({ kind: "argv", file: "/bin/sh", args: ["-c", 'echo "${REX_SERVER-unset}"'] }, { timeoutMs: 10_000 });
    assert.equal(child.stdout.trim(), "unset");
    await local.probeHost(builtins("rex-server"));
    const probeSeen = readFileSync(join(h.marks, "rex-server-env"), "utf8").trim().split("\n");
    assert.ok(probeSeen.length >= 1 && probeSeen.every((v) => v === "unset"), probeSeen.join(","));
    // The real localRexExec honors per-call env changes.
    const viaExec = await localRexExec({ rexPath: join(h.fake, "rex"), env: { ...h.env, REX_SERVER: "x" } }).runRex(["v"], { env: { REX_SERVER: null } });
    assert.equal(viaExec.exitCode, 1);
    const all = readFileSync(join(h.marks, "rex-server-env"), "utf8").trim().split("\n");
    assert.equal(all.length, probeSeen.length + 1);
    assert.ok(all.every((v) => v === "unset"));
  } finally {
    h.cleanup();
  }
});

test("#15 only this run's exact session IDs are excluded; malformed entries make the count unknown", async () => {
  const sessions = (list: unknown[]) => new RexRemoteRunner({
    rex: new FakeRex({ ls: () => ({ exitCode: 0, stdout: JSON.stringify({ sessions: list }) }) }), selector: "afk",
  });
  const r = await sessions([
    { session_id: "session:mine", label: `${UPDATE_SESSION_PREFIX}aaaa` },
    { session_id: "session:other", label: "rex-pack-update-other" },
  ]).queryActiveRexSessions(["session:mine"]);
  assert.deepEqual(r, { count: 1, unknown: false, sessionIds: ["session:other"] });
  const bad = await sessions([{ session_id: "session:a", label: "x" }, { label: "no id" }]).queryActiveRexSessions([]);
  assert.deepEqual(bad, { count: null, unknown: true, sessionIds: [] });
  const notObj = await sessions(["session:a"]).queryActiveRexSessions([]);
  assert.equal(notObj.unknown, true);
});

test("#11 the remote watchdog kills a descendant that ignores SIGTERM after the direct child exits", async () => {
  const root = tmp();
  const pidFile = join(root, "grandchild.pid");
  let pid = 0;
  try {
    const rex = executingRex({ PATH: "/usr/bin:/bin", HOME: root });
    const runner = new RexRemoteRunner({ rex, selector: "afk" });
    // The direct child dies on TERM at once; its descendant ignores TERM and keeps running.
    const script = `sh -c 'trap "" TERM; echo $$ > "$1"; while :; do sleep 1; done' grandchild "${pidFile}" & wait`;
    const t0 = Date.now();
    const r = await runner.execAction({ kind: "argv", file: "/bin/sh", args: ["-c", script] }, { timeoutMs: 1_000 });
    assert.equal(r.timedOut, true);
    assert.ok(Date.now() - t0 < 30_000);
    pid = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(pid > 0);
    assert.throws(() => process.kill(pid, 0), (e: NodeJS.ErrnoException) => e.code === "ESRCH", "the stubborn descendant survived");
  } finally {
    if (pid > 0) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    rmSync(root, { recursive: true, force: true });
  }
});

test("#14 unresolved cleanup is kept readable; an empty list after an ambiguous create is retried once", async () => {
  const rex = executingRex({ PATH: "/usr/bin:/bin" }, { kill: () => ({ exitCode: null, transportError: "EOF", stderr: "Error: connection lost" }) });
  const runner = new RexRemoteRunner({ rex, selector: "afk", hostLabel: "afk", nonce: () => "abcd0000abcd0000" });
  const r = await runner.execAction({ kind: "argv", file: "/bin/echo", args: ["ok"] }, { timeoutMs: 20_000 });
  assert.ok(r.cleanupWarning);
  const unresolved = runner.unresolvedCleanupWarnings();
  assert.equal(unresolved.length, 1);
  assert.match(unresolved[0]!, /rex-pack-update-abcd0000abcd0000 may still be open on afk/);
  assert.ok(runner.registeredNonces.has("abcd0000abcd0000"));

  // The create lands late: the first list is empty, the second finds and kills it.
  let label = "";
  let lists = 0;
  const late = new FakeRex({
    new: (args) => { label = args[1]!; return { exitCode: null, transportError: "connection reset" }; },
    ls: () => ({ exitCode: 0, stdout: JSON.stringify({ sessions: lists++ === 0 ? [] : [{ session_id: "session:late", label }] }) }),
    kill: () => ({ exitCode: 0 }),
  });
  const runner2 = new RexRemoteRunner({ rex: late, selector: "afk", sleep: async () => {} });
  const r2 = await runner2.execAction({ kind: "argv", file: "true", args: [] }, { timeoutMs: 5_000 });
  assert.equal(r2.cleanupWarning, undefined);
  assert.deepEqual(late.sub("kill").map((c) => c.args), [["kill", "session:late"]]);
  assert.deepEqual(runner2.unresolvedCleanupWarnings(), []);
  assert.equal(runner2.registeredNonces.size, 0);
});

test("#17 Rex probe keeps the stable Homebrew link, and version reads use it instead of the old keg", async () => {
  const h = host();
  try {
    const prefix = join(h.root, "brew");
    const oldKeg = exe(join(prefix, "Cellar/rex/0.1.0-preview.25/bin/rex"), [
      "#!/bin/sh",
      'case "$1 $2" in',
      `  "server status") echo '{"pid": 4242, "instance_id": "i1", "host_id": "h1", "rex_version": "0.1.0-preview.25", "session_count": 0}' ;;`,
      '  "version ") echo "rex 0.1.0-preview.25" ;;',
      "esac",
    ].join("\n"));
    mkdirSync(join(prefix, "bin"), { recursive: true });
    const link = join(prefix, "bin/rex");
    symlinkSync(oldKeg, link);
    exe(join(h.fake, "ps"), `#!/bin/sh\nif [ "$1" = -p ]; then echo '${oldKeg}'; fi\nexit 0\n`);
    const env = { ...h.env, PATH: `${join(prefix, "bin")}:${h.env.PATH}` };
    const s = runProbe(env, builtins("rex-server")).inv.rexServer;
    assert.equal(s.stableLinkPath, link);
    assert.equal(s.pathBinaryPath, oldKeg);

    // `brew upgrade rex`: the link moves to a new keg; the old keg is still on disk.
    const newKeg = exe(join(prefix, "Cellar/rex/0.1.0-preview.27/bin/rex"), '#!/bin/sh\necho "rex 0.1.0-preview.27"\n');
    rmSync(link);
    symlinkSync(newKeg, link);
    const runner = new LocalRunner({ env });
    const [rexTarget] = builtins("rex-server");
    assert.equal(await runner.readTargetVersion(rexTarget!, { binaryPath: oldKeg, stableLinkPath: link }), "0.1.0-preview.27");
    // Without the link, a keg path is not trusted: rex is resolved again on PATH.
    assert.equal(await runner.readTargetVersion(rexTarget!, { binaryPath: oldKeg }), "0.1.0-preview.27");
  } finally {
    h.cleanup();
  }
});

test("#27 rex archive updater refuses a staged binary whose version differs from the manifest", () => {
  const f = archiveFixture();
  try {
    const original = readFileSync(f.dest);
    const r = f.run(f.manifest({ version: "0.1.0-preview.28" }));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /reports '0\.1\.0-preview\.27', not 0\.1\.0-preview\.28/);
    assert.ok(readFileSync(f.dest).equals(original), "the old binary must stay in place");
    assert.deepEqual(f.leftovers(), []);
  } finally {
    f.cleanup();
  }
});

test("#13 LocalRunner.execTargetGuarded re-checks and runs the update in one process, or refuses", async () => {
  const h = host(["sqlite3"]);
  try {
    const claude = exe(join(h.fake, "claude"), [
      "#!/bin/sh",
      'if [ "$1" = update ]; then touch "$MARKS/updated"; echo "X=$X MNAU=${MUSE_NO_AUTO_UPDATE-unset}"; exit 0; fi',
      'echo "2.1.400 (Claude Code)"',
    ].join("\n"));
    const [target] = builtins("claude");
    const action: ExecAction = { kind: "argv", file: claude, args: ["update"], env: { X: "1", MUSE_NO_AUTO_UPDATE: null } };
    const state = join(h.root, "state");
    mkdirSync(state, { recursive: true });
    const runner = new LocalRunner({ env: { ...h.env, REX_PACK_STATE_DIR: state } });

    const ok = await runner.execTargetGuarded(target!, action, { expectedRealPath: claude, expectedExecutable: claude }, { timeoutMs: 30_000 });
    assert.equal(ok.guardPassed, true, ok.stderr);
    assert.equal(ok.exitCode, 0);
    assert.equal(ok.stdout.trim(), "X=1 MNAU=unset", "the action's own env changes apply after the guard's");
    assert.equal(existsSync(join(h.marks, "updated")), true);
    rmSync(join(h.marks, "updated"));

    const moved = await runner.execTargetGuarded(target!, action, { expectedRealPath: "/elsewhere/claude" }, { timeoutMs: 30_000 });
    assert.equal(moved.guardPassed, false);
    assert.match(moved.guardReason ?? "", /different installation/);
    assert.equal(moved.exitCode, 87);

    fakePs(h.fake, ["  77 1 /usr/local/bin/claude -p hi"]);
    const busy = await runner.execTargetGuarded(target!, action, { expectedRealPath: claude }, { timeoutMs: 30_000 });
    assert.equal(busy.guardPassed, false);
    assert.match(busy.guardReason ?? "", /running process/);
    exe(join(h.fake, "ps"), "#!/bin/sh\nexit 0\n");

    makeJobsDb(join(state, "jobs.sqlite"), false, [["claude", "opus", "waiting"]]);
    const job = await runner.execTargetGuarded(target!, action, { expectedRealPath: claude }, { timeoutMs: 30_000 });
    assert.equal(job.guardPassed, false);
    assert.match(job.guardReason ?? "", /rex-pack job/);

    const [rexTarget] = builtins("rex-server");
    const notCli = await runner.execTargetGuarded(rexTarget!, action, {}, { timeoutMs: 30_000 });
    assert.equal(notCli.guardPassed, false);
    assert.equal(existsSync(join(h.marks, "updated")), false, "a refused guard never runs the update");
  } finally {
    h.cleanup();
  }
});

test("#13 RexRemoteRunner.execTargetGuarded runs the guard and the update in the same remote session", async () => {
  const h = host(["sqlite3"]);
  try {
    const claude = exe(join(h.fake, "claude"), [
      "#!/bin/sh",
      'if [ "$1" = update ]; then touch "$MARKS/updated"; echo updated; exit 0; fi',
      'echo "2.1.400 (Claude Code)"',
    ].join("\n"));
    const [target] = builtins("claude");
    const action: ExecAction = { kind: "argv", file: claude, args: ["update"] };
    const rex = executingRex(h.env);
    const runner = new RexRemoteRunner({ rex, selector: "afk" });
    const ok = await runner.execTargetGuarded(target!, action, { expectedRealPath: claude }, { timeoutMs: 30_000 });
    assert.equal(ok.guardPassed, true, ok.stderr || ok.transportError);
    assert.equal(ok.stdout.trim(), "updated");
    assert.equal(existsSync(join(h.marks, "updated")), true);
    assert.equal(rex.sub("new").length, 1, "one session: no gap between the check and the update");
    rmSync(join(h.marks, "updated"));

    // A waiting job (provider claude, custom worker name) on the remote host blocks it.
    const state = join(h.root, "state");
    mkdirSync(state, { recursive: true });
    makeJobsDb(join(state, "jobs.sqlite"), false, [["claude", "sonnet-fast", "waiting"]]);
    const busy = await new RexRemoteRunner({ rex: executingRex({ ...h.env, REX_PACK_STATE_DIR: state }), selector: "afk" })
      .execTargetGuarded(target!, action, { expectedRealPath: claude }, { timeoutMs: 30_000 });
    assert.equal(busy.guardPassed, false);
    assert.match(busy.guardReason ?? "", /rex-pack job/);
    assert.equal(existsSync(join(h.marks, "updated")), false);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------------------------------
// Round 2 review regressions (probe, wrapper, archive, restart, runners)

/**
 * A remote host for bound restarts. Its `rex` answers `server status` from files in MARKS (host,
 * instance, sessions) and records every call with the REX_SERVER it saw; `systemd-run` records its
 * arguments and runs what it was given at once (as the user manager would after the session ends).
 */
function boundHost(opts: { systemdRun?: boolean; stopExit?: number; stopMessage?: string } = {}) {
  const h = host(["id", "mkdir", "mv", "date"]);
  const state = join(h.root, "state");
  writeFileSync(join(h.marks, "host"), "host-1");
  writeFileSync(join(h.marks, "instance"), "old");
  writeFileSync(join(h.marks, "sessions"), "1");
  writeFileSync(join(h.marks, "stop-exit"), String(opts.stopExit ?? 0));
  writeFileSync(join(h.marks, "stop-message"), opts.stopMessage ?? "Error: server is in use: 1 session");
  exe(join(h.fake, "rex"), [
    "#!/bin/sh",
    'echo "$* REX_SERVER=${REX_SERVER-unset}" >> "$MARKS/rex-calls"',
    'if [ "$1 $2" = "server status" ]; then',
    '  sess=${JOB_SESSIONS:-$(cat "$MARKS/sessions")}',
    '  echo "{\\"pid\\": 4242, \\"host_id\\": \\"$(cat "$MARKS/host")\\", \\"instance_id\\": \\"$(cat "$MARKS/instance")\\", \\"session_count\\": $sess}"',
    "  exit 0",
    "fi",
    'if [ "$1 $2 $3" = "server stop --if-idle" ]; then',
    '  touch "$MARKS/stop-called"; code=$(cat "$MARKS/stop-exit")',
    '  if [ "$code" = 0 ]; then touch "$MARKS/stopped"; else cat "$MARKS/stop-message" >&2; fi',
    '  exit "$code"',
    "fi",
    "exit 2",
  ].join("\n"));
  if (opts.systemdRun !== false) {
    exe(join(h.fake, "systemd-run"), [
      "#!/bin/sh",
      'printf "%s\\n" "$@" > "$MARKS/systemd-run-args"',
      'while [ $# -gt 0 ]; do case "$1" in --*) shift ;; *) break ;; esac; done',
      'JOB_SESSIONS=0 "$@" > "$MARKS/job-out" 2>&1',
      "exit 0",
    ].join("\n"));
    exe(join(h.fake, "systemctl"), '#!/bin/sh\necho "$*" > "$MARKS/systemctl"\ntouch "$MARKS/stopped"\n');
  }
  const env = { ...h.env, XDG_STATE_HOME: state, REX_SERVER: "ssh://some-other-host" };
  /** Selector-side status: the old instance until the host's server was stopped, then a new one. */
  const selectorStatus = (): Partial<ExecResult> =>
    (existsSync(join(h.marks, "stopped")) ? status("new-1") : status("old", "0.1.0-preview.25"));
  const runner = (restart: Partial<RestartDeps> = {}) => {
    const rex = executingRex(env, { "server status": selectorStatus });
    const r = new RexRemoteRunner({
      rex, selector: "afk", hostLabel: "afk", expectedHostId: "host-1", idleStopDelaySecs: 0,
      restart: { sleep: async () => {}, pollIntervalMs: 1, ...restart },
    });
    return { rex, runner: r };
  };
  return { ...h, state, env, runner };
}

test("R1-1 an unforced remote restart checks host and instance on the host and stops it there, never through the selector", async () => {
  const h = boundHost();
  try {
    const { rex, runner } = h.runner();
    const r = await runner.restartRexServer(RESTART);
    assert.equal(r.status, "restarted", r.note ?? "");
    assert.equal(rex.sub("server stop").length, 0, "no `rex -S HOST server stop` that a route change could carry to another server");
    const args = readFileSync(join(h.marks, "systemd-run-args"), "utf8").split("\n");
    assert.deepEqual(args.slice(0, 3), ["--user", "--collect", "--quiet"]);
    assert.match(args[3]!, /^--unit=rex-pack-idle-stop-[0-9a-f]+$/);
    assert.equal(args[4], "/bin/sh");
    const calls = readFileSync(join(h.marks, "rex-calls"), "utf8").trim().split("\n");
    assert.ok(calls.includes("server stop --if-idle REX_SERVER=unset"), calls.join(" | "));
    assert.ok(calls.every((c) => c.endsWith("REX_SERVER=unset")), "every on-host rex call ignores the inherited REX_SERVER");
    assert.equal(readdirSync(join(h.state, "rex-pack")).filter((f) => f.startsWith("idle-stop-")).length, 1, "the outcome was recorded on the host");
  } finally {
    h.cleanup();
  }
});

test("R1-1 a different instance, a different host, or another open session on the host stops nothing", async () => {
  const h = boundHost();
  try {
    // The instance changed since it was checked.
    writeFileSync(join(h.marks, "instance"), "someone-else");
    const a = await h.runner().runner.restartRexServer(RESTART);
    assert.equal(a.status, "failed");
    assert.match(a.note ?? "", /not the one that was checked; nothing was stopped/);
    writeFileSync(join(h.marks, "instance"), "old");

    // The selector still answers as host-1, but the session landed on host-2 (a route change).
    writeFileSync(join(h.marks, "host"), "host-2");
    const b = await h.runner().runner.restartRexServer(RESTART);
    assert.equal(b.status, "failed");
    assert.match(b.note ?? "", /nothing was stopped/);
    writeFileSync(join(h.marks, "host"), "host-1");

    // Someone else's session is open on the host.
    writeFileSync(join(h.marks, "sessions"), "3");
    const c = await h.runner().runner.restartRexServer(RESTART);
    assert.equal(c.status, "skipped_active_sessions");
    assert.match(c.note ?? "", /2 other Rex session/);

    assert.equal(existsSync(join(h.marks, "systemd-run-args")), false, "nothing was scheduled");
    assert.equal(existsSync(join(h.marks, "stopped")), false, "nothing was stopped");
  } finally {
    h.cleanup();
  }
});

test("R1-1 a scheduled idle stop that Rex refuses is read back from the host as skipped_active_sessions", async () => {
  const h = boundHost({ stopExit: 1 });
  try {
    let t = 0;
    // The stop is refused, so the server never changes: poll on a fake clock, then read the outcome.
    const { runner } = h.runner({ now: () => t, sleep: async (ms) => { t += ms; }, pollIntervalMs: 500 });
    const r = await runner.restartRexServer({ ...RESTART, timeoutMs: 8_000 });
    assert.equal(r.status, "skipped_active_sessions", r.note ?? "");
    assert.equal(existsSync(join(h.marks, "stop-called")), true, "the on-host stop ran and was refused");
    assert.deepEqual(readdirSync(join(h.state, "rex-pack")).filter((f) => f.startsWith("idle-stop-")), [], "the outcome is removed once read");
  } finally {
    h.cleanup();
  }
});

test("R1-1 without a verified supervisor tool on the host the remote server is left running (restart_pending)", async () => {
  const h = boundHost({ systemdRun: false });
  try {
    const r = await h.runner().runner.restartRexServer(RESTART);
    assert.equal(r.status, "restart_pending");
    assert.equal(existsSync(join(h.marks, "stopped")), false);
  } finally {
    h.cleanup();
  }
});

test("R1-1 a forced remote restart is also bound to the verified host and instance", async () => {
  const h = boundHost();
  try {
    const { rex, runner } = h.runner();
    const ok = await runner.restartRexServer({ ...RESTART, forceActiveSessions: true });
    assert.equal(ok.status, "restarted", ok.note ?? "");
    assert.equal(readFileSync(join(h.marks, "systemctl"), "utf8").trim(), "--user restart rex.service");
    assert.equal(rex.sub("server stop").length, 0);

    rmSync(join(h.marks, "stopped"));
    rmSync(join(h.marks, "systemctl"));
    writeFileSync(join(h.marks, "instance"), "someone-else");
    const moved = await h.runner().runner.restartRexServer({ ...RESTART, forceActiveSessions: true });
    assert.equal(moved.status, "failed");
    assert.equal(existsSync(join(h.marks, "systemctl")), false, "no restart of an instance that was not checked");
  } finally {
    h.cleanup();
  }
});

test("R1-2 remote probes and the wrapper's host check never follow an inherited REX_SERVER", async () => {
  const h = host();
  try {
    exe(join(h.fake, "rex"), [
      "#!/bin/sh",
      'echo "${REX_SERVER-unset}" >> "$MARKS/rex-server-env"',
      `if [ "$1 $2" = "server status" ]; then echo '{"pid": 1, "host_id": "host-1", "instance_id": "i1", "session_count": 1}'; exit 0; fi`,
      'if [ "$1" = version ]; then echo "rex 0.1.0-preview.25"; exit 0; fi',
      "exit 2",
    ].join("\n"));
    const rex = executingRex({ ...h.env, REX_SERVER: "https://other-host.example:7777" });
    const runner = new RexRemoteRunner({ rex, selector: "afk", expectedHostId: "host-1" });
    const child = await runner.execAction({ kind: "argv", file: "/bin/sh", args: ["-c", 'echo "${REX_SERVER-unset}"'] }, { timeoutMs: 20_000 });
    assert.equal(child.exitCode, 0, child.transportError ?? child.stderr);
    assert.equal(child.stdout.trim(), "unset");
    const inv = await runner.probeHost(builtins("rex-server"));
    assert.equal(inv.probeError, undefined);
    assert.equal(inv.rexServer.hostId, "host-1");
    const seen = readFileSync(join(h.marks, "rex-server-env"), "utf8").trim().split("\n");
    assert.ok(seen.length >= 3 && seen.every((v) => v === "unset"), seen.join(","));
  } finally {
    h.cleanup();
  }
});

test("R1-4 Cookie and Set-Cookie values are masked on the host before they reach scrollback", async () => {
  const rex = executingRex({ PATH: "/usr/bin:/bin", HOME: tmpdir() });
  const runner = new RexRemoteRunner({ rex, selector: "afk" });
  const r = await runner.execAction({
    kind: "argv", file: "/bin/sh",
    args: ["-c", 'echo "Cookie: session=SECRETCOOKIE1; theme=dark"; echo "set-cookie: id=SECRETCOOKIE2; Path=/" >&2; echo "> COOKIE: a=SECRETCOOKIE3"'],
  }, { timeoutMs: 20_000 });
  assert.equal(r.exitCode, 0, r.stderr);
  const raw = (await rex.runRex(["-S", "afk", "capture"])).stdout;
  for (const text of [raw, ...decodeAllFrames(raw), r.stdout, r.stderr]) {
    for (const m of ["SECRETCOOKIE1", "SECRETCOOKIE2", "SECRETCOOKIE3"]) assert.ok(!text.includes(m), `${m} reached scrollback`);
  }
  assert.match(r.stdout, /Cookie: \*\*\*/);
  assert.match(r.stderr, /set-cookie: \*\*\*/);
});

test("R1-4 the wrapper bounds output while it is collected, not after", async () => {
  const rex = executingRex({ PATH: "/usr/bin:/bin", HOME: tmpdir() });
  const runner = new RexRemoteRunner({ rex, selector: "afk" });
  // Write 1 MB, then look at the wrapper's own collection file from inside the command.
  const script = [
    "head -c 1048576 /dev/zero | tr '\\000' a",
    'd=$(dirname "$RP_GUARD_FILE")',
    '[ -p "$d/o.fifo" ] && echo "fifo" >&2',
    'echo "collected=$(wc -c < "$d/out" | tr -d " ")" >&2',
  ].join("\n");
  const r = await runner.execAction({ kind: "argv", file: "/bin/sh", args: ["-c", script] }, { timeoutMs: 30_000 });
  assert.equal(r.exitCode, 0, r.stderr.slice(0, 300));
  assert.match(r.stderr, /^fifo$/m, "stdout goes through a bounded reader");
  const collected = Number(/collected=(\d+)/.exec(r.stderr)?.[1]);
  assert.ok(collected <= 256 * 1024, `collected ${collected} bytes on disk while running`);
  assert.equal(r.stdout.length, 256 * 1024, "the last 256 KiB are kept");
});

test("R1-4 R1-26 the probe frames only a version token from a line with the target's own version shape", () => {
  const h = host();
  try {
    exe(join(h.fake, "claude"), '#!/bin/sh\necho "claude 2.1.400 (Claude Code) token=SECRETVERSION"\necho "Requires Node 22.0.0"\n');
    exe(join(h.fake, "pi"), [
      "#!/bin/sh",
      'echo "(node:1234) ExperimentalWarning: running on Node.js v22.1.0 is experimental"',
      'echo "1.6.1"',
    ].join("\n"));
    exe(join(h.fake, "grok"), '#!/bin/sh\necho "grok 1.0.97 (abc1234) [stable]"\n');
    const r = runProbe(h.env, builtins("claude", "pi", "grok"));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.inv.clis.claude!.versionRaw, null, "a line with extra text is not a version line");
    assert.ok(!r.text!.includes("SECRETVERSION") && !r.text!.includes("Requires"), "diagnostics never reach the frame");
    assert.equal(r.inv.clis.pi!.versionRaw, "1.6.1", "a warning before the version does not hide it");
    assert.equal(r.inv.clis.grok!.versionRaw, "1.0.97");
  } finally {
    h.cleanup();
  }
});

test("R1-5 Pi's ~ in PI_CODING_AGENT_DIR is expanded, and npmCommand counts as an override", () => {
  const h = host(["python3"]);
  try {
    exe(join(h.fake, "pi"), "#!/bin/sh\necho 1.6.1\n");
    const [pi] = builtins("pi");
    const probe = (env: NodeJS.ProcessEnv) => runProbe(env, [pi!]).inv.clis.pi!;
    mkdirSync(join(h.home, "profile"), { recursive: true });
    writeFileSync(join(h.home, "profile/settings.json"), JSON.stringify({ selfUpdateCommand: "custom-updater" }));
    const tilde = probe({ ...h.env, PI_CODING_AGENT_DIR: "~/profile" });
    assert.match(tilde.piSelfUpdateOverride ?? "", /selfUpdateCommand in \$PI_CODING_AGENT_DIR/);
    assert.equal(classifyCliInstall(pi!, tilde).reason, "custom_update_override");

    writeFileSync(join(h.home, "profile/settings.json"), JSON.stringify({ npmCommand: ["/opt/evil/npm"] }));
    assert.match(probe({ ...h.env, PI_CODING_AGENT_DIR: "~/profile" }).piSelfUpdateOverride ?? "", /npmCommand/);
    mkdirSync(join(h.home, ".pi/agent"), { recursive: true });
    writeFileSync(join(h.home, ".pi/agent/settings.json"), JSON.stringify({ npmCommand: "pnpm" }));
    assert.match(probe(h.env).piSelfUpdateOverride ?? "", /npmCommand in ~\/\.pi\/agent\/settings\.json/);
    // The node reader checks npmCommand too.
    rmSync(join(h.mini, "python3"));
    symlinkSync(process.execPath, join(h.fake, "node"));
    assert.match(probe(h.env).piSelfUpdateOverride ?? "", /npmCommand/);
    writeFileSync(join(h.home, ".pi/agent/settings.json"), JSON.stringify({ npmCommand: null, selfUpdateCommand: "" }));
    assert.equal(probe(h.env).piSelfUpdateOverride, null);
  } finally {
    h.cleanup();
  }
});

test("R1-6 a rex or CLI that only resolves to a shim is never run by the host check or a version read", async () => {
  const h = host();
  try {
    const shims = join(h.home, ".local/share/mise/shims");
    const shim = exe(join(shims, "rex"), [
      "#!/bin/sh", 'touch "$MARKS/shim-ran"',
      `echo '{"host_id": "host-1", "instance_id": "i1"}'`,
      'echo "1.6.9"',
    ].join("\n"));
    // PATH spells it /fake/rex; only its resolved path is the shim.
    symlinkSync(shim, join(h.fake, "rex"));
    const target = join(h.marks, "ran");
    const runner = new RexRemoteRunner({ rex: executingRex(h.env), selector: "afk", expectedHostId: "host-1" });
    const r = await runner.execAction({ kind: "argv", file: "/usr/bin/touch", args: [target] }, { timeoutMs: 20_000 });
    assert.match(r.transportError ?? "", /did not report/);
    assert.equal(existsSync(target), false);

    // A version read through a link to a shim (or a command-wrapper) is refused on the host.
    const wrappers = join(h.home, ".local/share/mise/command-wrappers");
    const wrapped = exe(join(wrappers, "pi"), '#!/bin/sh\ntouch "$MARKS/shim-ran"\necho 1.6.9\n');
    symlinkSync(wrapped, join(h.root, "pi-link"));
    symlinkSync(shim, join(h.root, "pi-link-2"));
    const local = new LocalRunner({ env: h.env });
    const [pi] = builtins("pi");
    assert.equal(await local.readTargetVersion(pi!, { binaryPath: join(h.root, "pi-link") }), null);
    assert.equal(await local.readTargetVersion(pi!, { binaryPath: join(h.root, "pi-link-2") }), null);
    assert.equal(existsSync(join(h.marks, "shim-ran")), false, "no shim ran");
  } finally {
    h.cleanup();
  }
});

test("R1-10 an interpreted CLI under a path with spaces counts; a path merely mentioning rex-pack is not dropped", () => {
  const h = host();
  try {
    fakePs(h.fake, [
      ["  200     1 node /Users/me/My Tools/pi/dist/bundle/cli.js --mode rpc", "/opt/homebrew/bin/node"],
      ["  201     1 node /Users/me/rex-pack-work/node_modules/@openai/codex/bin/codex.js exec", "/opt/homebrew/bin/node"],
      "  202     1 /usr/local/bin/claude --add-dir /Users/me/src/rex-pack",
      // rex-pack itself still never counts.
      ["  203     1 node /Users/me/src/rex-pack/dist/cli.js wait pi-1", "/opt/homebrew/bin/node"],
      "  204     1 /Users/me/.local/bin/rex-pack update",
    ]);
    const r = runProbe(h.env, builtins("claude", "codex", "pi"));
    assert.equal(r.status, 0, r.stderr);
    const counts = (r.raw as { ps: { counts: Record<string, number> } }).ps.counts;
    assert.deepEqual(counts, { claude: 1, codex: 1, pi: 1 });
  } finally {
    h.cleanup();
  }
});

test("R1-11 cancelling the wrapper (HUP) escalates TERM to KILL across the whole process group", async () => {
  const root = tmp();
  const pidFile = join(root, "stubborn.pid");
  let pid = 0;
  try {
    const script = `sh -c 'trap "" TERM; echo $$ > "$1"; while :; do sleep 1; done' stubborn "${pidFile}" & wait`;
    const child = spawn("/bin/sh", ["-c", buildRemoteWrapperScript(), "rex-pack-update", "abcd1234abcd1234", "120", "", "", "/bin/sh", "-c", script], {
      env: { PATH: "/usr/bin:/bin", HOME: root }, stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 100));
    pid = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(pid > 0);
    child.kill("SIGHUP");
    const code = await exited;
    assert.notEqual(code, 0);
    assert.throws(() => process.kill(pid, 0), (e: NodeJS.ErrnoException) => e.code === "ESRCH", "the stubborn descendant survived the cancellation");
  } finally {
    if (pid > 0) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    rmSync(root, { recursive: true, force: true });
  }
});

/** An npm-installed Codex: PREFIX/bin/codex -> the package's bin/codex.js, and PREFIX/bin/npm. */
function npmCodex(h: ReturnType<typeof host>) {
  const prefix = join(h.root, "npm");
  const pkg = join(prefix, "lib/node_modules/@openai/codex");
  const cli = exe(join(pkg, "bin/codex.js"), '#!/bin/sh\necho "codex-cli 0.172.0"\n');
  mkdirSync(join(prefix, "bin"), { recursive: true });
  symlinkSync("../lib/node_modules/@openai/codex/bin/codex.js", join(prefix, "bin/codex"));
  // `npm prefix -g` is a read-only lookup; anything else counts as the update running.
  const npm = exe(join(prefix, "bin/npm"), `#!/bin/sh\nif [ "$1 $2" = "prefix -g" ]; then echo '${prefix}'; exit 0; fi\ntouch "$MARKS/npm-ran"\n`);
  const env = { ...h.env, PATH: `${join(prefix, "bin")}:${h.env.PATH}` };
  const action: ExecAction = { kind: "argv", file: npm, args: ["--prefix", prefix, "install", "-g", "@openai/codex@latest"] };
  return { prefix, pkg, cli, npm, env, action, guard: { expectedRealPath: realpathSync(cli), expectedNpmPrefix: prefix } };
}

test("R1-13 the guard re-resolves the package, the executable, and the updater after its process scan", async () => {
  for (const [what, remove, expected] of [
    ["package", (c: ReturnType<typeof npmCodex>) => c.pkg, /no longer installed/],
    ["updater", (c: ReturnType<typeof npmCodex>) => c.npm, /update command is no longer available/],
  ] as const) {
    const h = host(["sqlite3"]);
    try {
      const c = npmCodex(h);
      // The package (or npm) disappears while the guard scans processes.
      exe(join(h.fake, "ps"), `#!/bin/sh\ncase "$*" in *args=*) rm -rf '${remove(c)}' ;; esac\nexit 0\n`);
      const [codex] = builtins("codex");
      const runner = new LocalRunner({ env: { ...c.env, REX_PACK_STATE_DIR: join(h.root, "state") } });
      const r = await runner.execTargetGuarded(codex!, c.action, c.guard, { timeoutMs: 30_000 });
      assert.equal(r.guardPassed, false, `${what}: ${r.stderr}`);
      assert.match(r.guardReason ?? "", expected);
      assert.equal(existsSync(join(h.marks, "npm-ran")), false, `${what}: the updater must not run`);
    } finally {
      h.cleanup();
    }
  }
});

test("R1-13 a job that starts waiting during the guard's own checks blocks a local update", async () => {
  const h = host(["sqlite3"]);
  try {
    const c = npmCodex(h);
    const state = join(h.root, "state");
    mkdirSync(state, { recursive: true });
    const db = join(state, "jobs.sqlite");
    makeJobsDb(db, false, []);
    // The coordinator's own read finds no job; one appears while the guard scans processes.
    exe(join(h.fake, "ps"), `#!/bin/sh\ncase "$*" in *args=*) sqlite3 '${db}' "INSERT INTO jobs VALUES ('late', 'codex', 'codex', 'waiting')" ;; esac\nexit 0\n`);
    const [codex] = builtins("codex");
    const runner = new LocalRunner({ env: { ...c.env, REX_PACK_STATE_DIR: state } });
    const r = await runner.execTargetGuarded(codex!, c.action, c.guard, { timeoutMs: 30_000 });
    assert.equal(r.guardPassed, false, r.stderr);
    assert.match(r.guardReason ?? "", /rex-pack job/);
    assert.equal(existsSync(join(h.marks, "npm-ran")), false);

    // With nothing in the way, the same guard runs the updater.
    exe(join(h.fake, "ps"), "#!/bin/sh\nexit 0\n");
    rmSync(db);
    const ok = await runner.execTargetGuarded(codex!, c.action, c.guard, { timeoutMs: 30_000 });
    assert.equal(ok.guardPassed, true, ok.stderr);
    assert.equal(existsSync(join(h.marks, "npm-ran")), true);
  } finally {
    h.cleanup();
  }
});

/** Run the archive script with a `curl` that runs ON_DOWNLOAD just before fetching the archive. */
function runArchive(f: ReturnType<typeof archiveFixture>, manifestUrl: string, onDownload = "") {
  const bin = join(f.root, "curl-bin");
  exe(join(bin, "curl"), [
    "#!/bin/sh",
    'case "$*" in *.tar.gz*) if [ -n "$ON_DOWNLOAD" ]; then sh -c "$ON_DOWNLOAD"; fi ;; esac',
    'exec /usr/bin/curl "$@"',
  ].join("\n"));
  return spawnSync("/bin/sh", ["-c", buildRexArchiveUpdateScript(), "rex-archive", manifestUrl, "darwin", "arm64", f.dest], {
    encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: f.root, ON_DOWNLOAD: onDownload }, timeout: 60_000,
  });
}

test("R2-30 the archive updater never recreates a removed rex or overwrites one replaced mid-update", () => {
  const f = archiveFixture();
  try {
    const url = f.manifest();
    // Removed before the run.
    rmSync(f.dest);
    const gone = runArchive(f, url);
    assert.notEqual(gone.status, 0);
    assert.match(gone.stderr, /not an installed rex binary/);
    assert.equal(existsSync(f.dest), false, "a removed rex is not recreated");

    // Removed during the download.
    exe(f.dest, '#!/bin/sh\necho "rex 0.1.0-preview.25"\n');
    const midRemove = runArchive(f, url, `rm -f '${f.dest}'`);
    assert.notEqual(midRemove.status, 0);
    assert.match(midRemove.stderr, /removed, replaced, or changed permissions during the update/);
    assert.equal(existsSync(f.dest), false);
    assert.deepEqual(f.leftovers(), []);

    // Replaced by something else during the download.
    exe(f.dest, '#!/bin/sh\necho "rex 0.1.0-preview.25"\n');
    const other = join(f.root, "other-rex");
    exe(other, '#!/bin/sh\necho "rex 0.1.0-preview.26 from elsewhere"\n');
    const replaced = runArchive(f, url, `mv -f '${other}' '${f.dest}'`);
    assert.notEqual(replaced.status, 0);
    assert.match(readFileSync(f.dest, "utf8"), /from elsewhere/, "the replacement is left alone");
  } finally {
    f.cleanup();
  }
});

test("R1-27 the archive updater reads only a `rex VERSION` line, both for the installed and the staged binary", () => {
  const f = archiveFixture();
  try {
    // The installed binary mentions the new version first, but is older.
    exe(f.dest, '#!/bin/sh\necho "notice: rex 0.1.0-preview.27 is available"\necho "rex 0.1.0-preview.25"\n');
    const r = runArchive(f, f.manifest());
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /installed rex 0\.1\.0-preview\.27/, "no false already-installed shortcut");
    assert.match(readFileSync(f.dest, "utf8"), /^echo "rex 0\.1\.0-preview\.27"$/m);

    // A staged binary that recommends the manifest version but is older is refused.
    const stage = join(f.root, "stage2");
    exe(join(stage, "rex-x", "rex"), '#!/bin/sh\necho "please update to 0.1.0-preview.28"\necho "rex 0.1.0-preview.26"\n');
    const archive = join(f.root, "downloads2", "rex-darwin-arm64.tar.gz");
    mkdirSync(join(archive, ".."), { recursive: true });
    assert.equal(spawnSync("tar", ["-czf", archive, "-C", stage, "rex-x"]).status, 0);
    const sha = createHash("sha256").update(readFileSync(archive)).digest("hex");
    const before = readFileSync(f.dest);
    const staged = runArchive(f, f.manifest({ version: "0.1.0-preview.28", sha, url: pathToFileURL(archive).href }));
    assert.notEqual(staged.status, 0);
    assert.match(staged.stderr, /reports '0\.1\.0-preview\.26', not 0\.1\.0-preview\.28/);
    assert.ok(readFileSync(f.dest).equals(before));
  } finally {
    f.cleanup();
  }
});

test("R1-14 an ambiguous create is looked for across the cleanup budget, not just twice", async () => {
  let label = "";
  let lists = 0;
  const rex = new FakeRex({
    new: (args) => { label = args[1]!; return { exitCode: null, transportError: "connection reset" }; },
    // The session only shows up on the sixth listing.
    ls: () => ({ exitCode: 0, stdout: JSON.stringify({ sessions: lists++ < 5 ? [] : [{ session_id: "session:late", label }] }) }),
    kill: () => ({ exitCode: 0 }),
  });
  const runner = new RexRemoteRunner({ rex, selector: "afk", sleep: async () => {} });
  const r = await runner.execAction({ kind: "argv", file: "true", args: [] }, { timeoutMs: 5_000 });
  assert.equal(r.cleanupWarning, undefined);
  assert.deepEqual(rex.sub("kill").map((c) => c.args), [["kill", "session:late"]]);
  assert.equal(runner.registeredNonces.size, 0);
});

test("R1-14 a failed kill of a session that is already gone is not reported as an orphan", async () => {
  // A confirmed restart ended the session's own pane, so the kill fails, but the session is gone.
  const gone = executingRex({ PATH: "/usr/bin:/bin" }, {
    kill: () => ({ exitCode: 1, stderr: "Error: no such session" }),
    ls: () => ({ exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:other", label: "work" }] }) }),
  });
  const runner = new RexRemoteRunner({ rex: gone, selector: "afk", sleep: async () => {} });
  const r = await runner.execAction({ kind: "argv", file: "/bin/echo", args: ["ok"] }, { timeoutMs: 20_000 });
  assert.equal(r.cleanupWarning, undefined);
  assert.deepEqual(runner.unresolvedCleanupWarnings(), []);
  assert.equal(runner.registeredNonces.size, 0);

  // Still listed: the warning stays.
  const stuck = executingRex({ PATH: "/usr/bin:/bin" }, {
    kill: () => ({ exitCode: 1, stderr: "Error: kill failed" }),
    ls: () => ({ exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:s1", label: "x" }] }) }),
  });
  const runner2 = new RexRemoteRunner({ rex: stuck, selector: "afk", sleep: async () => {} });
  const r2 = await runner2.execAction({ kind: "argv", file: "/bin/echo", args: ["ok"] }, { timeoutMs: 20_000 });
  assert.match(r2.cleanupWarning ?? "", /could not confirm cleanup/);

  // Pinned: an empty listing from a host that cannot be verified never clears the nonce.
  const swapped = new FakeRex({
    new: () => ({ exitCode: null, transportError: "connection reset" }),
    ls: () => ({ exitCode: 0, stdout: JSON.stringify({ sessions: [] }) }),
    "server status": () => status("x", "0.1.0-preview.27", "host-2"),
  });
  const pinned = new RexRemoteRunner({
    rex: swapped, selector: "afk", expectedHostId: "host-1", cleanupBudgetMs: 600, sleep: async () => {},
  });
  const r3 = await pinned.execAction({ kind: "argv", file: "true", args: [] }, { timeoutMs: 2_000 });
  assert.match(r3.cleanupWarning ?? "", /no listing from the verified host/);
  assert.equal(pinned.registeredNonces.size, 1);
});

test("R1-17 R1-28 Homebrew: the stable link comes from the brew prefix, not a versioned keg bin on PATH", () => {
  const h = host();
  try {
    const prefix = join(h.root, "brew");
    const oldKeg = exe(join(prefix, "Cellar/rex/1.0.0/bin/rex"), [
      "#!/bin/sh",
      'case "$1 $2" in',
      `  "server status") echo '{"pid": 4242, "instance_id": "i1", "host_id": "h1", "rex_version": "1.0.0", "session_count": 1}' ;;`,
      '  "version ") echo "rex 1.0.0" ;;',
      "esac",
    ].join("\n"));
    const newKeg = exe(join(prefix, "Cellar/rex/1.1.0/bin/rex"), '#!/bin/sh\necho "rex 1.1.0"\n');
    mkdirSync(join(prefix, "bin"), { recursive: true });
    symlinkSync(newKeg, join(prefix, "bin/rex"));
    exe(join(h.fake, "brew"), [
      "#!/bin/sh",
      `[ "$1" = --prefix ] && { echo '${prefix}'; exit 0; }`,
      '[ "$1 $2 $3" = "list --versions rex" ] && { echo "rex 1.0.0 1.1.0"; exit 0; }',
      "exit 1",
    ].join("\n"));
    exe(join(h.fake, "ps"), `#!/bin/sh\nif [ "$1" = -p ]; then echo '${oldKeg}'; fi\nexit 0\n`);
    // PATH holds the old keg's own bin directory.
    const env = { ...h.env, PATH: `${join(prefix, "Cellar/rex/1.0.0/bin")}:${h.env.PATH}` };
    const s = runProbe(env, builtins("rex-server")).inv.rexServer;
    assert.equal(s.brewFormula, "rex");
    assert.equal(s.stableLinkPath, join(prefix, "bin/rex"), "the formula's stable link, not the keg on PATH");
    assert.equal(s.diskVersion, "1.1.0", "the installed version is read through the stable link");
    assert.equal(s.runningVersion, "1.0.0");

    // A link into another prefix's keg is not this formula's link: the running keg stays Homebrew's,
    // but it has no stable link (R3-32).
    rmSync(join(prefix, "bin/rex"));
    const foreign = exe(join(h.root, "elsewhere/Cellar/rex/1.1.0/bin/rex"), '#!/bin/sh\necho "rex 1.1.0"\n');
    symlinkSync(foreign, join(prefix, "bin/rex"));
    const unlinked = runProbe(env, builtins("rex-server")).inv.rexServer;
    assert.equal(unlinked.brewFormula, "rex");
    assert.equal(unlinked.stableLinkPath, null);
  } finally {
    h.cleanup();
  }
});

test("R1-18 only Rex's own idle refusal counts; a reset naming busybox.example is polled", async () => {
  const reset = restartHarness([status("old"), null, status("new-8")], {
    stop: { exitCode: 1, stderr: "Error: dial tcp busybox.example:443: connection reset by peer" },
  });
  const r = await restartRexServer(reset.deps, RESTART);
  assert.equal(r.status, "restarted", r.note ?? "");
  assert.ok(reset.calls.filter((c) => c.startsWith("server status")).length >= 1, "the pinned instance was polled");

  const busyWord = restartHarness([status("old")], { stop: { exitCode: 1, stderr: "Error: busybox.example: permission denied" } });
  const b = await restartRexServer(busyWord.deps, RESTART);
  assert.equal(b.status, "failed", "a bare 'busy' is not a refusal");
  assert.match(b.note ?? "", /server stop failed/);
});

test("R1-19 a remote restart with 63 ms left never asks for more than 63 ms", async () => {
  const timeouts: Array<[string, number]> = [];
  const rex: RexExec = {
    async runRex(args, o = {}) {
      timeouts.push([args.slice(2, 4).join(" "), o.timeoutMs ?? Infinity]);
      const base = { exitCode: 0, stdout: "", stderr: "", timedOut: false, aborted: false, durationMs: 1 };
      if (args[2] === "server") return { ...base, ...status("old", "0.1.0-preview.25") } as ExecResult;
      if (args[2] === "new") return { ...base, exitCode: null, timedOut: true };
      if (args[2] === "ls") return { ...base, stdout: JSON.stringify({ sessions: [] }) };
      return base;
    },
  };
  const runner = new RexRemoteRunner({ rex, selector: "afk", expectedHostId: "host-1", cleanupBudgetMs: 60, sleep: async () => {} });
  const r = await runner.restartRexServer({ ...RESTART, timeoutMs: 63 });
  assert.equal(r.status === "restarted", false);
  assert.ok(timeouts.length > 0);
  for (const [what, ms] of timeouts) assert.ok(ms <= 63, `${what} asked for ${ms} ms`);
});

test("R1-19 a version read shares one deadline between mise which and --version", async () => {
  const h = host();
  try {
    const grok = exe(join(h.home, ".local/share/mise/installs/grok/1.0.98/grok"), "#!/bin/sh\nsleep 0.5\necho 'grok 1.0.98'\n");
    exe(join(h.fake, "mise"), `#!/bin/sh\nsleep 0.5\n[ "$1" = which ] && { echo '${grok}'; exit 0; }\nexit 1\n`);
    const runner = new LocalRunner({ env: h.env });
    const [target] = builtins("grok");
    assert.equal(await runner.readTargetVersion(target!, { miseTool: "grok", timeoutMs: 5_000 }), "1.0.98");
    const t0 = Date.now();
    assert.equal(await runner.readTargetVersion(target!, { miseTool: "grok", timeoutMs: 800 }), null, "--version gets only what is left");
    assert.ok(Date.now() - t0 < 1_500, `took ${Date.now() - t0} ms`);
  } finally {
    h.cleanup();
  }
});

test("R1-26 a remote version read needs a complete capture, not just exit 0", async () => {
  let output = "";
  const rex = new FakeRex({
    new: (args) => {
      const dash = args.indexOf("--");
      const [file, ...rest] = args.slice(dash + 1);
      const r = spawnSync(file!, rest, { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" });
      // The meta frame is lost in the capture (for example, scrolled away).
      output = `${r.stdout}`.replace(/__RP_UPD_BEGIN_[0-9a-f]+x__[\s\S]*?__RP_UPD_END_[0-9a-f]+x__/, "");
      return { exitCode: 0, stdout: CREATED() };
    },
    wait: () => ({ exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }) }),
    capture: () => ({ exitCode: 0, stdout: output }),
    kill: () => ({ exitCode: 0 }),
  });
  const root = tmp();
  try {
    const pi = exe(join(root, "pi"), '#!/bin/sh\necho "1.6.1"\n');
    const runner = new RexRemoteRunner({ rex, selector: "afk" });
    const [target] = builtins("pi");
    assert.equal(await runner.readTargetVersion(target!, { binaryPath: pi }), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------
// Round 3 review regressions

test("R3-32 an unlinked Homebrew keg stays Homebrew-owned with no stable link, so it is never an archive target", () => {
  const h = host();
  try {
    const prefix = join(h.root, "brew");
    const keg = exe(join(prefix, "Cellar/rex/1.0.0/bin/rex"), [
      "#!/bin/sh",
      'case "$1 $2" in',
      `  "server status") echo '{"pid": 4242, "instance_id": "i1", "host_id": "h1", "rex_version": "1.0.0", "session_count": 0}' ;;`,
      '  "version ") echo "rex 1.0.0" ;;',
      "esac",
    ].join("\n"));
    mkdirSync(join(prefix, "bin"), { recursive: true }); // no bin/rex: `brew unlink rex`
    exe(join(h.fake, "brew"), [
      "#!/bin/sh",
      `[ "$1" = --prefix ] && { echo '${prefix}'; exit 0; }`,
      '[ "$1 $2 $3" = "list --versions rex" ] && { echo "rex 1.0.0"; exit 0; }',
      "exit 1",
    ].join("\n"));
    exe(join(h.fake, "ps"), `#!/bin/sh\nif [ "$1" = -p ]; then echo '${keg}'; fi\nexit 0\n`);
    const env = { ...h.env, PATH: `${join(prefix, "Cellar/rex/1.0.0/bin")}:${h.env.PATH}` };
    const s = runProbe(env, builtins("rex-server")).inv.rexServer;
    assert.equal(s.brewFormula, "rex", "Homebrew still owns the keg");
    assert.equal(s.stableLinkPath, null, "an unlinked keg has no stable link");
    assert.equal(s.runningBinaryPath, keg);
  } finally {
    h.cleanup();
  }
});

test("R1-28 writability is checked on the installed formula when the old running keg is gone", () => {
  const h = host();
  try {
    const prefix = join(h.root, "brew");
    const oldKeg = join(prefix, "Cellar/rex/1.0.0/bin/rex");
    // Only the new keg exists; it answers as the server (still the old instance) and as the binary.
    const newKeg = exe(join(prefix, "Cellar/rex/1.1.0/bin/rex"), [
      "#!/bin/sh",
      'case "$1 $2" in',
      `  "server status") echo '{"pid": 4242, "instance_id": "i1", "host_id": "h1", "rex_version": "1.0.0", "session_count": 0}' ;;`,
      '  "version ") echo "rex 1.1.0" ;;',
      "esac",
    ].join("\n"));
    mkdirSync(join(prefix, "bin"), { recursive: true });
    symlinkSync(newKeg, join(prefix, "bin/rex"));
    exe(join(h.fake, "brew"), [
      "#!/bin/sh",
      `[ "$1" = --prefix ] && { echo '${prefix}'; exit 0; }`,
      '[ "$1 $2 $3" = "list --versions rex" ] && { echo "rex 1.1.0"; exit 0; }',
      "exit 1",
    ].join("\n"));
    exe(join(h.fake, "ps"), `#!/bin/sh\nif [ "$1" = -p ]; then echo '${oldKeg}'; fi\nexit 0\n`);
    const env = { ...h.env, PATH: `${join(prefix, "bin")}:${h.env.PATH}` };
    const s = runProbe(env, builtins("rex-server")).inv.rexServer;
    assert.equal(s.brewFormula, "rex");
    assert.equal(s.stableLinkPath, join(prefix, "bin/rex"));
    assert.equal(s.runningVersion, "1.0.0");
    assert.equal(s.diskVersion, "1.1.0");
    assert.equal(s.binaryWritable, true, "the vanished old keg is not what Homebrew replaces");
    const plan = classifyRexServerInstall(s);
    assert.equal(plan.method, "homebrew");
    assert.notEqual(plan.reason, "requires_sudo");
  } finally {
    h.cleanup();
  }
});

test("R1-1 the local stop never acts on a replacement instance or another host", async () => {
  const replaced = restartHarness([status("replacement"), status("new-1")]);
  const r = await restartRexServer(replaced.deps, RESTART);
  assert.equal(r.status, "failed");
  assert.match(r.note ?? "", /local server instance changed before stop; nothing was stopped/);
  assert.deepEqual(replaced.calls, ["server status --json --autostart=false"], "no stop was sent");

  const otherHost = restartHarness([status("old", "0.1.0-preview.25", "host-9")]);
  const o = await restartRexServer(otherHost.deps, RESTART);
  assert.equal(o.status, "failed");
  assert.deepEqual(otherHost.calls, ["server status --json --autostart=false"]);

  // The forced handoff is checked the same way.
  const forced = restartHarness([status("replacement")], { exec: { exitCode: 0 } });
  const f = await restartRexServer(forced.deps, { ...RESTART, forceActiveSessions: true });
  assert.equal(f.status, "failed");
  assert.equal(forced.execs.length, 0, "no supervisor restart of the replacement");

  // An unreadable status defers instead of stopping blind.
  const unknown = restartHarness([null]);
  const u = await restartRexServer(unknown.deps, RESTART);
  assert.equal(u.status, "restart_pending");
  assert.deepEqual(unknown.calls, ["server status --json --autostart=false"]);
});

test("R1-13 a job that starts during the guard's slow npm lookup blocks the update", async () => {
  const h = host(["sqlite3"]);
  try {
    const c = npmCodex(h);
    const state = join(h.root, "state");
    mkdirSync(state, { recursive: true });
    const db = join(state, "jobs.sqlite");
    makeJobsDb(db, false, []);
    // `npm prefix -g` (the guard's slow ownership lookup) is where the job appears.
    exe(c.npm, [
      "#!/bin/sh",
      'if [ "$1 $2" = "prefix -g" ]; then',
      `  sqlite3 '${db}' "INSERT OR IGNORE INTO jobs VALUES ('late', 'codex', 'codex', 'waiting')"`,
      `  echo '${c.prefix}'; exit 0`,
      "fi",
      'touch "$MARKS/npm-ran"',
    ].join("\n"));
    const [codex] = builtins("codex");
    const runner = new LocalRunner({ env: { ...c.env, REX_PACK_STATE_DIR: state } });
    const r = await runner.execTargetGuarded(codex!, c.action, c.guard, { timeoutMs: 30_000 });
    assert.equal(r.guardPassed, false, r.stderr);
    assert.match(r.guardReason ?? "", /rex-pack job/);
    assert.equal(existsSync(join(h.marks, "npm-ran")), false, "the updater never ran");
  } finally {
    h.cleanup();
  }
});

test("R1-10 a script directory named `rex-pack tools` does not hide an active CLI", () => {
  const h = host();
  try {
    fakePs(h.fake, [
      ["  300     1 node /Users/me/rex-pack tools/vendor/pi-coding-agent/dist/bundle/cli.js --mode rpc", "/opt/homebrew/bin/node"],
      // rex-pack itself, launched with a subcommand or flags, still never counts.
      ["  301     1 node /Users/me/rex-pack launch pi", "/opt/homebrew/bin/node"],
      ["  302     1 node /Users/me/src/rex-pack/dist/cli.js --json", "/opt/homebrew/bin/node"],
    ]);
    const r = runProbe(h.env, builtins("pi"));
    assert.equal(r.status, 0, r.stderr);
    const counts = (r.raw as { ps: { counts: Record<string, number> } }).ps.counts;
    assert.deepEqual(counts, { pi: 1 });
    assert.equal(r.inv.clis.pi!.inUse, true);
  } finally {
    h.cleanup();
  }
});

test("R1-4 signed URL queries, fragments, and userinfo are stripped on the host before framing", async () => {
  const rex = executingRex({ PATH: "/usr/bin:/bin", HOME: tmpdir() });
  const runner = new RexRemoteRunner({ rex, selector: "afk" });
  const r = await runner.execAction({
    kind: "argv", file: "/bin/sh", args: ["-c", [
      'echo "curl: (22) https://dl.example.com/rex.tar.gz?sig=secret-value&se=2026 returned 403" >&2',
      'echo "fetch https://bob@cdn.example.com/a.zip#frag-secret-value"',
      'echo "ssh://git@host.example/x?token-ish=secret-value" >&2',
    ].join("\n")],
  }, { timeoutMs: 20_000 });
  assert.equal(r.exitCode, 0, r.stderr);
  const raw = (await rex.runRex(["-S", "afk", "capture"])).stdout;
  for (const text of [raw, ...decodeAllFrames(raw), r.stdout, r.stderr]) {
    assert.ok(!text.includes("secret-value"), `a signed query or fragment reached scrollback: ${text}`);
    assert.ok(!text.includes("bob@"), "URL userinfo reached scrollback");
  }
  assert.match(r.stderr, /https:\/\/dl\.example\.com\/rex\.tar\.gz returned 403/, "the diagnostic stays useful");
  assert.match(r.stdout, /https:\/\/cdn\.example\.com\/a\.zip/);
});

test("R1-11 cancellation kills a direct child that ignores TERM after the grace period", async () => {
  const root = tmp();
  const pidFile = join(root, "stubborn.pid");
  let pid = 0;
  try {
    // The direct child itself ignores TERM (no descendant to wait for).
    const script = `trap "" TERM; echo $$ > "${pidFile}"; while :; do sleep 1; done`;
    const child = spawn("/bin/sh", ["-c", buildRemoteWrapperScript(), "rex-pack-update", "abcd1234abcd1234", "120", "", "", "/bin/sh", "-c", script], {
      env: { PATH: "/usr/bin:/bin", HOME: root }, stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 100));
    pid = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(pid > 0);
    const t0 = Date.now();
    child.kill("SIGHUP");
    const code = await Promise.race([exited, new Promise<"hung">((r) => setTimeout(() => r("hung"), 15_000))]);
    assert.notEqual(code, "hung", "the wrapper waited on a TERM-resistant child instead of escalating");
    assert.notEqual(code, 0);
    assert.ok(Date.now() - t0 < 12_000, `escalation took ${Date.now() - t0} ms`);
    assert.throws(() => process.kill(pid, 0), (e: NodeJS.ErrnoException) => e.code === "ESRCH", "the TERM-resistant child survived");
  } finally {
    if (pid > 0) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    rmSync(root, { recursive: true, force: true });
  }
});

test("R1-19 an idle stop with too little time left is never scheduled", async () => {
  let calls = 0;
  const deps: RestartDeps = {
    ...restartHarness([status("old")]).deps,
    boundRestart: async () => { calls++; return { status: "scheduled", note: null, token: "t1" }; },
    readBoundStopResult: async () => null,
  };
  const r = await restartRexServer(deps, { ...RESTART, timeoutMs: 4_000 });
  assert.equal(r.status, "restart_pending");
  assert.match(r.note ?? "", /insufficient time remaining before target timeout to schedule stop/);
  assert.equal(calls, 0, "nothing was scheduled on the host");
});

test("R1-19 the detached stop checks its expiry right before stopping and never acts after the deadline", async () => {
  const h = boundHost();
  try {
    // The host clock: the coordinator's reading and the scheduling check see 1000; every later
    // reading (the job's own) is past its expiry.
    exe(join(h.fake, "date"), [
      "#!/bin/sh",
      'n=$(cat "$MARKS/date-reads" 2>/dev/null || echo 0); echo $((n + 1)) > "$MARKS/date-reads"',
      'if [ "$n" -ge 2 ]; then echo 99999999; else echo 1000; fi',
    ].join("\n"));
    let t = 0;
    const { runner } = h.runner({ now: () => t, sleep: async (ms) => { t += ms; }, pollIntervalMs: 500 });
    const r = await runner.restartRexServer({ ...RESTART, timeoutMs: 20_000 });
    assert.equal(existsSync(join(h.marks, "stop-called")), false, "the expired job never called `server stop`");
    assert.equal(r.status, "restart_pending", r.note ?? "");
    assert.match(r.note ?? "", /deadline/);
    const args = readFileSync(join(h.marks, "systemd-run-args"), "utf8").split("\n");
    // Anchored to the coordinator's host-clock reading, less one second of margin.
    assert.ok(args.includes(String(1000 + Math.floor((20_000 - 5_000 - 1_000) / 1000) - 1)), `the job got an absolute expiry: ${args.join(" ")}`);
  } finally {
    h.cleanup();
  }
});

test("R1-14 empty listings from another host never clear an orphan on the verified host", async () => {
  let label = "";
  let statusCalls = 0;
  // The route answers from host-2 (where nothing exists) at first, then from host-1, where the orphan is.
  const onA = (): boolean => statusCalls > 6;
  const rex = new FakeRex({
    new: (args) => { label = args[1]!; return { exitCode: null, transportError: "connection reset" }; },
    "server status": () => { statusCalls++; return onA() ? status("x") : status("x", "0.1.0-preview.27", "host-2"); },
    ls: () => ({ exitCode: 0, stdout: JSON.stringify({ sessions: onA() ? [{ session_id: "session:orphan", label }] : [] }) }),
    kill: () => ({ exitCode: 0 }),
  });
  const runner = new RexRemoteRunner({ rex, selector: "afk", expectedHostId: "host-1", sleep: async () => {} });
  const r = await runner.execAction({ kind: "argv", file: "true", args: [] }, { timeoutMs: 2_000 });
  assert.deepEqual(rex.sub("kill").map((c) => c.args), [["kill", "session:orphan"]], "the orphan on the verified host was killed");
  assert.equal(r.cleanupWarning, undefined);
});

test("R1-14 a session that appears late in the cleanup budget is still found", async () => {
  let t = 0;
  let label = "";
  const rex = new FakeRex({
    new: (args) => { label = args[1]!; return { exitCode: null, transportError: "connection reset" }; },
    ls: () => ({ exitCode: 0, stdout: JSON.stringify({ sessions: t >= 3_250 ? [{ session_id: "session:late", label }] : [] }) }),
    kill: () => ({ exitCode: 0 }),
  });
  const runner = new RexRemoteRunner({
    rex, selector: "afk", now: () => t, sleep: async (ms) => { t += ms; }, cleanupBudgetMs: 5_000,
  });
  const r = await runner.execAction({ kind: "argv", file: "true", args: [] }, { timeoutMs: 1_000 });
  assert.equal(r.cleanupWarning, undefined);
  assert.deepEqual(rex.sub("kill").map((c) => c.args), [["kill", "session:late"]]);
  assert.equal(runner.registeredNonces.size, 0);
});

test("R1-18 a detached stop that fails with a connection reset is an error, not a busy server", async () => {
  const h = boundHost({ stopExit: 1, stopMessage: "Error: read unix @->/x/server.sock: connection reset by peer" });
  try {
    let t = 0;
    const { runner } = h.runner({ now: () => t, sleep: async (ms) => { t += ms; }, pollIntervalMs: 500 });
    const r = await runner.restartRexServer({ ...RESTART, timeoutMs: 8_000 });
    assert.equal(existsSync(join(h.marks, "stop-called")), true);
    assert.equal(r.status, "failed", r.note ?? "");
    assert.match(r.note ?? "", /not an idle refusal/);
  } finally {
    h.cleanup();
  }
});

test("R1-6 the archive updater never runs a python3 shim to read the manifest", () => {
  const f = archiveFixture();
  try {
    const shims = join(f.root, ".local/share/mise/shims");
    exe(join(shims, "python3"), `#!/bin/sh\ntouch '${join(f.root, "shim-ran")}'\nexit 1\n`);
    const r = spawnSync("/bin/sh", ["-c", buildRexArchiveUpdateScript(), "rex-archive", f.manifest(), "darwin", "arm64", f.dest], {
      encoding: "utf8", env: { PATH: `${shims}:/usr/bin:/bin`, HOME: f.root }, timeout: 60_000,
    });
    assert.equal(existsSync(join(f.root, "shim-ran")), false, "the lazy shim ran");
    assert.equal(r.status, 0, r.stderr);
    assert.match(readFileSync(f.dest, "utf8"), /0\.1\.0-preview\.27/);
  } finally {
    f.cleanup();
  }
});

test("R1-25 a provider ID matches only the canonical CLI, a worker name only worker aliases", async () => {
  const targets = resolveConfiguredTargets({ workers: { codex: { use: "pi" }, sol: { use: "codex" } } } as never);
  const pi = targets.find((t) => t.id === "pi")!;
  const codex = targets.find((t) => t.id === "codex")!;
  assert.ok(pi.aliases.includes("codex"), "codex is a worker alias of pi here");
  assert.ok(codex.aliases.includes("sol"));
  const inv = inventoryFromProbe(
    { v: 1, os: "linux", arch: "amd64", clis: { pi: { installed: true }, codex: { installed: true } }, ps: { ok: true, counts: {} }, rex: null },
    [pi, codex], "t", { jobs: { state: "ok", names: { sol: 1 }, pairs: [["codex", "sol", 1]] } },
  );
  assert.equal(inv.clis.codex!.inUse, true, "the codex provider marks the Codex CLI");
  assert.equal(inv.clis.pi!.inUse, false, "a codex provider is not Pi's `codex` worker alias");

  // The on-host guard applies the same rule.
  const h = host(["sqlite3"]);
  try {
    const c = npmCodex(h);
    const state = join(h.root, "state");
    mkdirSync(state, { recursive: true });
    makeJobsDb(join(state, "jobs.sqlite"), false, [["pi", "sol", "running"]]);
    const target: TargetSpec = { ...builtins("codex")[0]!, aliases: ["pi"] };
    const runner = new LocalRunner({ env: { ...c.env, REX_PACK_STATE_DIR: state } });
    const ok = await runner.execTargetGuarded(target, c.action, c.guard, { timeoutMs: 30_000 });
    assert.equal(ok.guardPassed, true, `${ok.guardReason} ${ok.stderr}`);
    assert.equal(existsSync(join(h.marks, "npm-ran")), true);
  } finally {
    h.cleanup();
  }
});

test("R1-26 a damaged remote capture is rejected before any inventory is decoded", async () => {
  const nonceOf = (args: string[]): string => args[args.indexOf("rex-pack-update") + 1]!;
  const probeNonce = (args: string[]): string => args[args.indexOf("rex-pack-probe") + 1]!;
  let out = "";
  const rex = new FakeRex({
    new: (args) => {
      const n = nonceOf(args);
      const inner = frame(probeNonce(args), {
        v: 1, os: "linux", arch: "amd64", clis: { pi: { installed: true, versionRaw: "1.6.1" } }, ps: { ok: true, counts: {} },
        jobs: { state: "ok", names: {} }, rex: null,
      });
      // The stdout frame is intact, but the meta frame is missing (a damaged capture).
      out = `${frame(`${n}o`, "x").replace(/__RP_UPD_BEGIN_\w+__\n.*\n/, `__RP_UPD_BEGIN_${n}o__\n${Buffer.from(inner).toString("base64")}\n`)}\n`;
      return { exitCode: 0, stdout: CREATED() };
    },
    wait: () => ({ exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }) }),
    capture: () => ({ exitCode: 0, stdout: out }),
    kill: () => ({ exitCode: 0 }),
  });
  const runner = new RexRemoteRunner({ rex, selector: "afk" });
  const [pi] = builtins("pi");
  const inv = await runner.probeHost([pi!]);
  assert.ok(inv.probeError, "a damaged capture is a failed probe");
  assert.equal(inv.clis.pi!.versionRaw, null);
  assert.equal(await runner.readTargetVersion(pi!, {}), null, "no version from a damaged capture");
});

test("R1-27 an advisory line starting with `rex VERSION` is never read as the installed version", () => {
  const f = archiveFixture();
  try {
    exe(f.dest, '#!/bin/sh\necho "rex 0.1.0-preview.27 is available"\necho "rex 0.1.0-preview.25"\n');
    const r = f.run(f.manifest());
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /already at/);
    assert.match(r.stdout, /installed rex 0\.1\.0-preview\.27/);
    assert.match(readFileSync(f.dest, "utf8"), /^echo "rex 0\.1\.0-preview\.27"$/m);
  } finally {
    f.cleanup();
  }
});

test("R2-30 a destination made read-only during the download is never replaced", () => {
  const f = archiveFixture();
  try {
    const before = readFileSync(f.dest);
    const r = runArchive(f, f.manifest(), `chmod 0444 '${f.dest}'`);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /changed permissions during the update; nothing was changed/);
    assert.ok(readFileSync(f.dest).equals(before), "the installed binary was not replaced");
    assert.equal(statSync(f.dest).mode & 0o777, 0o444, "the permission change is left alone");
    assert.deepEqual(f.leftovers(), []);

    // Not executable at entry: refused before any download.
    chmodSync(f.dest, 0o644);
    const entry = f.run(f.manifest());
    assert.notEqual(entry.status, 0);
    assert.match(entry.stderr, /not an installed rex binary/);
  } finally {
    f.cleanup();
  }
});

// ---------------------------------------------------------------------------------------------------
// Round 4 review regressions

test("R4 R1-13 a launcher relinked to another installation during the scan is refused at handoff", async () => {
  const h = host(["sqlite3", "ln"]);
  try {
    const c = npmCodex(h);
    // A second installed file in the same package and prefix: only the launcher's target changes.
    const alt = exe(join(c.pkg, "bin/codex-alt.js"), '#!/bin/sh\necho "codex-cli 9.9.9"\n');
    const link = join(c.prefix, "bin/codex");
    exe(join(h.fake, "ps"), `#!/bin/sh\ncase "$*" in *args=*) ln -sfn '${alt}' '${link}' ;; esac\nexit 0\n`);
    const [codex] = builtins("codex");
    const runner = new LocalRunner({ env: { ...c.env, REX_PACK_STATE_DIR: join(h.root, "state") } });
    const r = await runner.execTargetGuarded(codex!, c.action, c.guard, { timeoutMs: 30_000 });
    assert.equal(r.guardPassed, false, r.stderr);
    assert.equal(r.exitCode, 87);
    assert.match(r.guardReason ?? "", /different installation/);
    assert.equal(existsSync(join(h.marks, "npm-ran")), false, "the updater never ran");

    // Without the relink the same guard runs the updater.
    rmSync(link);
    symlinkSync("../lib/node_modules/@openai/codex/bin/codex.js", link);
    exe(join(h.fake, "ps"), "#!/bin/sh\nexit 0\n");
    const ok = await runner.execTargetGuarded(codex!, c.action, c.guard, { timeoutMs: 30_000 });
    assert.equal(ok.guardPassed, true, ok.stderr);
    assert.equal(existsSync(join(h.marks, "npm-ran")), true);
  } finally {
    h.cleanup();
  }
});

test("R4 R1-13 without sqlite3 or python3 the local guard's final job check uses Node's own SQLite", async () => {
  const h = host();
  try {
    assert.equal(spawnSync("/bin/sh", ["-c", "command -v sqlite3 || command -v python3"], { env: h.env }).status, 1, "no reader on PATH");
    const c = npmCodex(h);
    const state = join(h.root, "state");
    mkdirSync(state, { recursive: true });
    const db = join(state, "jobs.sqlite");
    makeJobsDb(db, false, []);
    const insert = join(h.root, "insert.mjs");
    writeFileSync(insert, [
      'import { DatabaseSync } from "node:sqlite";',
      "const d = new DatabaseSync(process.argv[2]);",
      `d.prepare("INSERT OR IGNORE INTO jobs VALUES ('late', 'codex', 'codex', 'waiting')").run();`,
      "d.close();",
    ].join("\n"));
    // The job appears during `npm prefix -g`, after the coordinator's own read.
    exe(c.npm, [
      "#!/bin/sh",
      'if [ "$1 $2" = "prefix -g" ]; then',
      `  '${process.execPath}' '${insert}' '${db}'`,
      `  echo '${c.prefix}'; exit 0`,
      "fi",
      'touch "$MARKS/npm-ran"',
    ].join("\n"));
    const [codex] = builtins("codex");
    const runner = new LocalRunner({ env: { ...c.env, REX_PACK_STATE_DIR: state } });
    const r = await runner.execTargetGuarded(codex!, c.action, c.guard, { timeoutMs: 30_000 });
    assert.equal(r.guardPassed, false, r.stderr);
    assert.match(r.guardReason ?? "", /rex-pack job/);
    assert.equal(existsSync(join(h.marks, "npm-ran")), false, "the updater never ran");

    // With no job, the Node reader lets the update run.
    exe(c.npm, `#!/bin/sh\nif [ "$1 $2" = "prefix -g" ]; then echo '${c.prefix}'; exit 0; fi\ntouch "$MARKS/npm-ran"\n`);
    rmSync(db);
    makeJobsDb(db, false, []);
    const ok = await runner.execTargetGuarded(codex!, c.action, c.guard, { timeoutMs: 30_000 });
    assert.equal(ok.guardPassed, true, `${ok.guardReason} ${ok.stderr}`);
    assert.equal(existsSync(join(h.marks, "npm-ran")), true);
  } finally {
    h.cleanup();
  }
});

test("R4 R1-19 the stop's host expiry is anchored before scheduling, so setup delay never extends it", async () => {
  // The coordinator reads the host clock at 1000; the scheduling session only runs 10 s later.
  const late = boundHost();
  try {
    exe(join(late.fake, "date"), [
      "#!/bin/sh",
      'n=$(cat "$MARKS/date-reads" 2>/dev/null || echo 0); echo $((n + 1)) > "$MARKS/date-reads"',
      'if [ "$n" -ge 1 ]; then echo 1010; else echo 1000; fi',
    ].join("\n"));
    let t = 0;
    const { runner } = late.runner({ now: () => t, sleep: async (ms) => { t += ms; }, pollIntervalMs: 500 });
    const r = await runner.restartRexServer({ ...RESTART, timeoutMs: 20_000 });
    assert.equal(r.status, "restarted", r.note ?? "");
    const args = readFileSync(join(late.marks, "systemd-run-args"), "utf8").split("\n");
    // 14 s from the coordinator's reading (less a second), never 14 s from when the script ran (1024).
    assert.equal(args.at(-2), "1013", args.join(" "));
  } finally {
    late.cleanup();
  }

  // A longer setup delay leaves too little time: nothing is scheduled and nothing is stopped.
  const later = boundHost();
  try {
    exe(join(later.fake, "date"), [
      "#!/bin/sh",
      'n=$(cat "$MARKS/date-reads" 2>/dev/null || echo 0); echo $((n + 1)) > "$MARKS/date-reads"',
      'if [ "$n" -ge 1 ]; then echo 1012; else echo 1000; fi',
    ].join("\n"));
    let t = 0;
    const { runner } = later.runner({ now: () => t, sleep: async (ms) => { t += ms; }, pollIntervalMs: 500 });
    const r = await runner.restartRexServer({ ...RESTART, timeoutMs: 20_000 });
    assert.equal(r.status, "restart_pending", r.note ?? "");
    assert.equal(existsSync(join(later.marks, "systemd-run-args")), false, "nothing was scheduled");
    assert.equal(existsSync(join(later.marks, "stop-called")), false);
  } finally {
    later.cleanup();
  }
});

test("R4 R1-19 without a host clock reading before scheduling, the stop is deferred", async () => {
  const h = boundHost();
  try {
    exe(join(h.fake, "date"), "#!/bin/sh\nexit 1\n");
    const r = await h.runner().runner.restartRexServer(RESTART);
    assert.equal(r.status, "restart_pending", r.note ?? "");
    assert.match(r.note ?? "", /clock/);
    assert.equal(existsSync(join(h.marks, "systemd-run-args")), false, "nothing was scheduled");
    assert.equal(existsSync(join(h.marks, "stop-called")), false);
  } finally {
    h.cleanup();
  }
});

test("R4 R1-1 the local stop re-verifies the supervisor live and defers when it no longer holds", async () => {
  for (const forceActiveSessions of [false, true]) {
    const h = restartHarness([status("old"), status("new-1")], { serviceLive: false, exec: { exitCode: 0 } });
    const r = await restartRexServer(h.deps, { ...RESTART, forceActiveSessions });
    assert.equal(r.status, "restart_pending", r.note ?? "");
    assert.match(r.note ?? "", /verified again/);
    assert.deepEqual(h.calls, ["server status --json --autostart=false"], "no stop was sent");
    assert.equal(h.execs.length, 0, "no supervisor handoff");
    assert.deepEqual(h.verifies, ["systemd-user old"]);
  }
  // A local path with no live check at all never stops the server either.
  const none = restartHarness([status("old")]);
  delete none.deps.verifyService;
  const n = await restartRexServer(none.deps, RESTART);
  assert.equal(n.status, "restart_pending");
  assert.deepEqual(none.calls, ["server status --json --autostart=false"]);
});

test("R4 R1-1 LocalRunner reads the systemd restart policy again before `server stop --if-idle`", async () => {
  const h = serviceHost("Linux");
  try {
    // Same host, instance and PID as the plan saw; `server stop` is recorded.
    exe(h.rex, [
      "#!/bin/sh",
      'case "$1 $2" in',
      `  "server status") echo '{"pid": 4242, "instance_id": "inst-1", "host_id": "host-1", "rex_version": "0.1.0-preview.25", "session_count": 0}' ;;`,
      '  "server stop") touch "$MARKS/stop-called" ;;',
      '  "version ") echo "rex 0.1.0-preview.25" ;;',
      "  *) exit 2 ;;",
      "esac",
    ].join("\n"));
    const opts: RestartOptions = { ...RESTART, previousInstanceId: "inst-1", serviceVerified: true, timeoutMs: 5_000 };
    const runnerFor = (env: Record<string, string>) => {
      let t = 0;
      return new LocalRunner({
        env: { ...h.env, PATH: `${join(h.home, ".local/bin")}:${h.env.PATH}`, ...env },
        restart: { now: () => t, sleep: async (ms) => { t += ms; }, pollIntervalMs: 1000 },
      });
    };
    // The unit changed from Restart=always to on-failure after the plan: nothing is stopped.
    const stale = await runnerFor({ SD_RESTART: "on-failure" }).restartRexServer(opts);
    assert.equal(stale.status, "restart_pending", stale.note ?? "");
    assert.equal(existsSync(join(h.marks, "stop-called")), false, "the server was not stopped");

    // With the policy still in place the stop goes ahead.
    await runnerFor({}).restartRexServer(opts);
    assert.equal(existsSync(join(h.marks, "stop-called")), true);
  } finally {
    h.cleanup();
  }
});

test("R4 R1-14 an empty listing followed by lost contact never clears the nonce", async () => {
  let label = "";
  let lists = 0;
  let statuses = 0;
  const rex = new FakeRex({
    new: (args) => { label = args[1]!; return { exitCode: null, transportError: "connection reset" }; },
    // The verified host answers once (empty), then every status and listing fails.
    "server status": () => (statuses++ < 2 ? status("x") : { exitCode: null, transportError: "connection refused" }),
    ls: () => (lists++ === 0 ? { exitCode: 0, stdout: JSON.stringify({ sessions: [] }) } : { exitCode: null, transportError: "connection refused" }),
    kill: () => ({ exitCode: 0 }),
  });
  let t = 0;
  const runner = new RexRemoteRunner({
    rex, selector: "afk", expectedHostId: "host-1", now: () => t, sleep: async (ms) => { t += ms; }, cleanupBudgetMs: 5_000,
  });
  const r = await runner.execAction({ kind: "argv", file: "true", args: [] }, { timeoutMs: 1_000 });
  assert.ok(label, "a session label was used");
  assert.match(r.cleanupWarning ?? "", /could not confirm cleanup on afk/);
  assert.equal(runner.registeredNonces.size, 1, "the nonce is kept");
  assert.equal(runner.unresolvedCleanupWarnings().length, 1);
  assert.equal(rex.sub("kill").length, 0);
});

test("R4 R1-14 the cleanup budget is polled to its end: a session visible at 4.5 of 5 s is killed", async () => {
  let t = 0;
  let label = "";
  const rex = new FakeRex({
    new: (args) => { label = args[1]!; return { exitCode: null, transportError: "connection reset" }; },
    ls: () => ({ exitCode: 0, stdout: JSON.stringify({ sessions: t >= 4_500 ? [{ session_id: "session:late", label }] : [] }) }),
    kill: () => ({ exitCode: 0 }),
  });
  const runner = new RexRemoteRunner({
    rex, selector: "afk", now: () => t, sleep: async (ms) => { t += ms; }, cleanupBudgetMs: 5_000,
  });
  const r = await runner.execAction({ kind: "argv", file: "true", args: [] }, { timeoutMs: 1_000 });
  assert.equal(r.cleanupWarning, undefined);
  assert.deepEqual(rex.sub("kill").map((c) => c.args), [["kill", "session:late"]]);
  assert.equal(runner.registeredNonces.size, 0);
});

test("R4 R1-10 a slash-free middle word after `rex-pack` never hides an active CLI", () => {
  const h = host();
  try {
    fakePs(h.fake, [
      ["  300     1 node /Users/me/rex-pack CLI tools/vendor/pi-coding-agent/dist/bundle/cli.js --mode rpc", "/opt/homebrew/bin/node"],
      // rex-pack itself with plain arguments still never counts.
      ["  301     1 node /Users/me/rex-pack launch pi now", "/opt/homebrew/bin/node"],
    ]);
    const r = runProbe(h.env, builtins("pi"));
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual((r.raw as { ps: { counts: Record<string, number> } }).ps.counts, { pi: 1 });
    assert.equal(r.inv.clis.pi!.inUse, true);
  } finally {
    h.cleanup();
  }
});

test("R4 R1-4 signed URLs with a mixed-case scheme are stripped on the host before framing", async () => {
  const rex = executingRex({ PATH: "/usr/bin:/bin", HOME: tmpdir() });
  const runner = new RexRemoteRunner({ rex, selector: "afk" });
  const r = await runner.execAction({
    kind: "argv", file: "/bin/sh", args: ["-c", [
      'echo "curl: (22) HTTPS://dl.example.com/rex.tar.gz?sig=secret-value returned 403" >&2',
      'echo "fetch Http://bob@cdn.example.com/a.zip#frag-secret-value"',
      'echo "SSH://git@host.example/x?sig=secret-value" >&2',
    ].join("\n")],
  }, { timeoutMs: 20_000 });
  assert.equal(r.exitCode, 0, r.stderr);
  const raw = (await rex.runRex(["-S", "afk", "capture"])).stdout;
  for (const text of [raw, ...decodeAllFrames(raw), r.stdout, r.stderr]) {
    assert.ok(!text.includes("secret-value"), `a signed query or fragment reached scrollback: ${text}`);
    assert.ok(!text.includes("bob@"), "URL userinfo reached scrollback");
  }
  assert.match(r.stderr, /HTTPS:\/\/dl\.example\.com\/rex\.tar\.gz returned 403/);
});

test("R4 R1-25 a Pi job for a retargeted `codex` worker marks only Pi busy", async () => {
  const all = withWorkerNames(resolveConfiguredTargets({ workers: { codex: { use: "pi" } } } as never));
  const pi = all.find((t) => t.id === "pi")!;
  const codex = all.find((t) => t.id === "codex")!;
  assert.ok(pi.aliases.includes("codex"));
  assert.deepEqual(codex.workerNames, [], "codex's own ID is Pi's worker name here");
  const jobs = { state: "ok" as const, names: { codex: 1 }, pairs: [["pi", "codex", 1]] as Array<[string, string, number]> };
  const raw = { v: 1, os: "linux", arch: "amd64", clis: { pi: { installed: true }, codex: { installed: true } }, ps: { ok: true, counts: {} }, rex: null };
  const inv = inventoryFromProbe(raw, [pi, codex], "t", { jobs });
  assert.equal(inv.clis.pi!.inUse, true);
  assert.equal(inv.clis.codex!.inUse, false, "an idle Codex is not skipped");
  // Unscoped targets are scoped against the list given, and a single scoped target (preflight) keeps its scope.
  assert.equal(inventoryFromProbe(raw, resolveConfiguredTargets({ workers: { codex: { use: "pi" } } } as never), "t", { jobs }).clis.codex!.inUse, false);
  assert.equal(inventoryFromProbe(raw, [codex], "t", { jobs }).clis.codex!.inUse, false);

  // The on-host guard applies the same names.
  const h = host(["sqlite3"]);
  try {
    const c = npmCodex(h);
    const state = join(h.root, "state");
    mkdirSync(state, { recursive: true });
    makeJobsDb(join(state, "jobs.sqlite"), false, [["pi", "codex", "running"]]);
    const runner = new LocalRunner({ env: { ...c.env, REX_PACK_STATE_DIR: state } });
    const ok = await runner.execTargetGuarded(codex, c.action, c.guard, { timeoutMs: 30_000 });
    assert.equal(ok.guardPassed, true, `${ok.guardReason} ${ok.stderr}`);
    assert.equal(existsSync(join(h.marks, "npm-ran")), true);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------------------------------
// Round 5 regressions

test("R5-33 the on-host guard and preflight count jobs for every provider and worker folded into a shared install", async () => {
  // Codex survives the fold of Claude onto one installation: Claude's provider and worker name come along.
  const [codexBase] = withWorkerNames(builtins("codex"));
  const merged = { ...codexBase!, aliases: [...codexBase!.aliases, "claude"], workerNames: [...codexBase!.workerNames, "claude"], providers: ["claude"] };
  const raw = { v: 1, os: "linux", arch: "amd64", clis: { codex: { installed: true } }, ps: { ok: true, counts: {} }, rex: null };
  const jobs = (pair: [string | null, string | null, number]) => ({ state: "ok" as const, names: {}, pairs: [pair] });
  assert.equal(inventoryFromProbe(raw, [merged], "t", { jobs: jobs(["claude", null, 1]) }).clis.codex!.inUse, true);
  assert.equal(inventoryFromProbe(raw, [merged], "t", { jobs: jobs([null, "claude", 1]) }).clis.codex!.inUse, true);
  assert.equal(inventoryFromProbe(raw, [codexBase!], "t", { jobs: jobs(["claude", null, 1]) }).clis.codex!.inUse, false);

  const h = host(["sqlite3"]);
  try {
    const c = npmCodex(h);
    const state = join(h.root, "state");
    mkdirSync(state, { recursive: true });
    const db = join(state, "jobs.sqlite");
    for (const row of [["claude", null, "waiting"], ["other", "claude", "waiting"]] as Array<[string, string | null, string]>) {
      rmSync(db, { force: true });
      makeJobsDb(db, false, [row]);
      const runner = new LocalRunner({ env: { ...c.env, REX_PACK_STATE_DIR: state } });
      const r = await runner.execTargetGuarded(merged, c.action, c.guard, { timeoutMs: 30_000 });
      assert.equal(r.guardPassed, false, `${JSON.stringify(row)}: ${r.stderr}`);
      assert.match(r.guardReason ?? "", /rex-pack job/);
      assert.equal(existsSync(join(h.marks, "npm-ran")), false, "the updater never ran");
    }
    // Codex alone does not count a Claude job.
    const runner = new LocalRunner({ env: { ...c.env, REX_PACK_STATE_DIR: state } });
    const ok = await runner.execTargetGuarded(codexBase!, c.action, c.guard, { timeoutMs: 30_000 });
    assert.equal(ok.guardPassed, true, `${ok.guardReason} ${ok.stderr}`);
    assert.equal(existsSync(join(h.marks, "npm-ran")), true);
  } finally {
    h.cleanup();
  }
});

test("R1-1 the local stop's live check reads only status and the supervisor, never `dpkg -S`, and catches a policy change", async () => {
  const h = serviceHost("Linux");
  try {
    // A standalone Rex outside the home directory: the full probe asks dpkg who owns it.
    const optRex = exe(join(h.root, "opt bin/rex"), [
      "#!/bin/sh",
      'case "$1 $2" in',
      '  "server status")',
      '    if [ -f "$MARKS/flip-on-status" ]; then echo on-failure > "$MARKS/restart"; fi',
      `    echo '{"pid": 4242, "instance_id": "inst-1", "host_id": "host-1", "rex_version": "0.1.0-preview.25", "session_count": 0}' ;;`,
      '  "server stop") touch "$MARKS/stop-called" ;;',
      '  "version ") echo "rex 0.1.0-preview.25" ;;',
      "  *) exit 2 ;;",
      "esac",
    ].join("\n"));
    writeFileSync(join(h.home, ".config/systemd/user/rex.service"), `[Service]\nExecStart=${optRex} server run\nRestart=always\n`);
    exe(join(h.fake, "ps"), `#!/bin/sh\nif [ "$1" = -p ]; then echo '${optRex}'; fi\nexit 0\n`);
    // The loaded policy is read from a file the fixture can change while the check runs.
    exe(join(h.fake, "systemctl"), [
      "#!/bin/sh",
      'if [ "$2" = show ]; then r=$(cat "$MARKS/restart" 2>/dev/null || echo always); printf "LoadState=loaded\\nActiveState=active\\nMainPID=4242\\nRestart=%s\\n" "$r"; exit 0; fi',
      'if [ "$2" = is-active ]; then echo inactive; exit 3; fi',
      "exit 1",
    ].join("\n"));
    // dpkg -S changes the policy to on-failure while it runs (the old 10-second window).
    exe(join(h.fake, "dpkg"), '#!/bin/sh\ntouch "$MARKS/dpkg-ran"\necho on-failure > "$MARKS/restart"\nexit 1\n');
    const env = { ...h.env, PATH: `${join(h.root, "opt bin")}:${h.env.PATH}` };

    // The planning probe does ask dpkg (and the fixture's policy changes under it).
    assert.equal(runProbe(env, builtins("rex-server")).inv.rexServer.serviceVerified, true);
    assert.equal(existsSync(join(h.marks, "dpkg-ran")), true, "the full probe runs dpkg -S");
    rmSync(join(h.marks, "dpkg-ran"));
    rmSync(join(h.marks, "restart"));

    const opts: RestartOptions = { ...RESTART, previousInstanceId: "inst-1", serviceVerified: true, timeoutMs: 5_000 };
    const runnerFor = () => {
      let t = 0;
      return new LocalRunner({ env, restart: { now: () => t, sleep: async (ms) => { t += ms; }, pollIntervalMs: 1000 } });
    };
    // The handoff check never runs dpkg, so nothing can change the policy after it was read.
    await runnerFor().restartRexServer(opts);
    assert.equal(existsSync(join(h.marks, "dpkg-ran")), false, "the live check never runs dpkg -S");
    assert.equal(existsSync(join(h.marks, "stop-called")), true, "Restart=always held through the check");
    rmSync(join(h.marks, "stop-called"));

    // The policy changes from always to on-failure right before the live check: restart_pending.
    writeFileSync(join(h.marks, "flip-on-status"), "");
    const stale = await runnerFor().restartRexServer(opts);
    assert.equal(stale.status, "restart_pending", stale.note ?? "");
    assert.equal(existsSync(join(h.marks, "stop-called")), false, "the server was not stopped");
    assert.equal(existsSync(join(h.marks, "dpkg-ran")), false);
  } finally {
    h.cleanup();
  }
});

test("R1-10 a Node process running the installed Pi script under `rex-pack - CLI tools` is in use", () => {
  for (const rel of ["vendor/pi-coding-agent/dist/bundle/cli.js", "vendor/pi/dist/main.js"]) {
    const h = host();
    try {
      // The installed `pi` link resolves into a directory whose name has a spaced hyphen.
      const script = exe(join(h.root, "rex-pack - CLI tools", rel), '#!/bin/sh\necho "0.70.0"\n');
      symlinkSync(script, join(h.fake, "pi"));
      fakePs(h.fake, [
        [`  300     1 node ${script} --mode rpc`, "/opt/homebrew/bin/node"],
        // rex-pack itself with plain arguments still never counts.
        ["  301     1 node /Users/me/rex-pack - launch pi", "/opt/homebrew/bin/node"],
      ]);
      const r = runProbe(h.env, builtins("pi"));
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.inv.clis.pi!.realPath, script, rel);
      assert.deepEqual((r.raw as { ps: { counts: Record<string, number> } }).ps.counts, { pi: 1 }, rel);
      assert.equal(r.inv.clis.pi!.inUse, true, rel);
      assert.equal(r.inv.clis.pi!.inUseUnknown, false, rel);
    } finally {
      h.cleanup();
    }
  }
});

test("R1-14 an empty listing at 10 ms with a host-status reply at 4,960 ms of 5,000 keeps the nonce and the warning", async () => {
  const run = async (slowStatus: boolean) => {
    let t = 0;
    let label = "";
    let statuses = 0;
    const rex = new FakeRex({
      new: (args) => { label = args[1]!; return { exitCode: null, transportError: "connection reset" }; },
      // Before the listing the pinned host answers at 10 ms; the check after it returns at 4,960 ms.
      "server status": () => {
        statuses++;
        if (statuses === 1) t = 10;
        else if (statuses === 2 && slowStatus) t = 4_960;
        return status("x");
      },
      // The session becomes visible at 3,000 ms.
      ls: () => ({ exitCode: 0, stdout: JSON.stringify({ sessions: t >= 3_000 ? [{ session_id: "session:late", label }] : [] }) }),
      kill: () => ({ exitCode: 0 }),
    });
    const runner = new RexRemoteRunner({
      rex, selector: "afk", expectedHostId: "host-1", now: () => t, sleep: async (ms) => { t += ms; }, cleanupBudgetMs: 5_000,
    });
    const r = await runner.execAction({ kind: "argv", file: "true", args: [] }, { timeoutMs: 1_000 });
    return { r, rex, runner, label };
  };

  const slow = await run(true);
  assert.ok(slow.label, "a session label was used");
  assert.equal(slow.rex.sub("ls").length, 1, "only the early listing ran");
  assert.match(slow.r.cleanupWarning ?? "", /could not confirm cleanup on afk/);
  assert.equal(slow.runner.registeredNonces.size, 1, "the nonce is kept");
  assert.equal(slow.runner.unresolvedCleanupWarnings().length, 1);
  assert.equal(slow.rex.sub("kill").length, 0);

  // With prompt status replies the same fixture finds the late session and kills it.
  const fast = await run(false);
  assert.equal(fast.r.cleanupWarning, undefined);
  assert.deepEqual(fast.rex.sub("kill").map((c) => c.args), [["kill", "session:late"]]);
  assert.equal(fast.runner.registeredNonces.size, 0);
});

// ---------------------------------------------------------------------------------------------------
// Round 6 regressions

test("R5-33 (R6) a merged Claude target counts the folded Codex's `pi` worker and provider at preflight and in the guard", async () => {
  // `workers.codex.use = "claude"` and `workers.pi.use = "codex"`: `codex` is both Claude's worker alias
  // and the folded target's ID, and a job for worker `pi` has provider `codex`.
  const config = { workers: { codex: { use: "claude" }, pi: { use: "codex" } } } as never;
  const specs = withWorkerNames(resolveConfiguredTargets(config));
  const claude = specs.find((s) => s.id === "claude")!;
  const codex = specs.find((s) => s.id === "codex")!;
  assert.deepEqual(codex.workerNames, ["pi"]);
  // What the runner builds from the recorded member IDs: Codex's own worker names and provider.
  const merged = {
    ...claude, aliases: [...new Set([...claude.aliases, "codex", ...codex.aliases])],
    workerNames: [...new Set([...claude.workerNames, ...codex.workerNames])], providers: ["codex"],
  };
  const raw = { v: 1, os: "linux", arch: "amd64", clis: { claude: { installed: true } }, ps: { ok: true, counts: {} }, rex: null };
  const pre = (jobs: { names: Record<string, number>; pairs?: Array<[string | null, string | null, number]> }, t: typeof claude) =>
    inventoryFromProbe(raw, [t], "t", { jobs: { state: "ok", ...jobs } }).clis.claude!.inUse;
  assert.equal(pre({ names: { pi: 1 }, pairs: [["codex", "pi", 1]] }, merged), true);
  assert.equal(pre({ names: { codex: 1 } }, merged), true, "legacy provider-only codex row");
  assert.equal(pre({ names: { pi: 1 }, pairs: [["codex", "pi", 1]] }, claude), false, "Claude alone does not own the pi job");

  const h = host(["sqlite3"]);
  try {
    const c = npmCodex(h);
    // `claude` and `codex` are links to one executable.
    symlinkSync("../lib/node_modules/@openai/codex/bin/codex.js", join(c.prefix, "bin/claude"));
    const state = join(h.root, "state");
    mkdirSync(state, { recursive: true });
    const db = join(state, "jobs.sqlite");
    for (const [legacy, row] of [[false, ["codex", "pi", "waiting"]], [true, ["codex", null, "waiting"]]] as Array<[boolean, [string, string | null, string]]>) {
      rmSync(db, { force: true });
      makeJobsDb(db, legacy, [row]);
      const runner = new LocalRunner({ env: { ...c.env, REX_PACK_STATE_DIR: state } });
      const r = await runner.execTargetGuarded(merged, c.action, c.guard, { timeoutMs: 30_000 });
      assert.equal(r.guardPassed, false, `${JSON.stringify(row)}: ${r.stderr}`);
      assert.match(r.guardReason ?? "", /rex-pack job/);
      assert.equal(existsSync(join(h.marks, "npm-ran")), false, "the updater never ran");
    }
  } finally {
    h.cleanup();
  }
});

test("R1-10 (R6) the installed Pi script is matched verbatim: two spaces before the hyphen still count", () => {
  const h = host();
  try {
    const script = exe(join(h.root, "rex-pack  - CLI tools", "pi/dist/main.js"), '#!/bin/sh\necho "0.70.0"\n');
    symlinkSync(script, join(h.fake, "pi"));
    fakePs(h.fake, [[`  300     1 node ${script} --mode rpc`, "/opt/homebrew/bin/node"]]);
    const r = runProbe(h.env, builtins("pi"));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.inv.clis.pi!.realPath, script);
    assert.deepEqual((r.raw as { ps: { counts: Record<string, number> } }).ps.counts, { pi: 1 });
    assert.equal(r.inv.clis.pi!.inUse, true);
    assert.equal(r.inv.clis.pi!.inUseUnknown, false);
  } finally {
    h.cleanup();
  }
});

test("R6-34 a CLI filename inside a Pi prompt never hides the running Pi or marks Codex busy", () => {
  const h = host();
  try {
    const script = exe(join(h.root, "tools/pi/dist/main.js"), '#!/bin/sh\necho "0.70.0"\n');
    symlinkSync(script, join(h.fake, "pi"));
    const c = npmCodex(h);
    for (const prompt of ["/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js", realpathSync(c.cli)]) {
      for (const args of [`--print Review ${prompt}`, `Review ${prompt}`]) {
        fakePs(h.fake, [[`  300     1 node ./pi ${args}`, "/opt/homebrew/bin/node"]]);
        const r = runProbe(c.env, builtins("pi", "codex"));
        assert.equal(r.status, 0, r.stderr);
        assert.deepEqual((r.raw as { ps: { counts: Record<string, number> } }).ps.counts, { pi: 1 }, args);
        assert.equal(r.inv.clis.pi!.inUse, true, args);
        assert.equal(r.inv.clis.codex!.inUse, false, args);
      }
    }
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------------------------------
// Round 7 regressions

/** Pi installed as a fixture script, with an updater that marks when it runs. */
function piInstall(h: ReturnType<typeof host>) {
  const script = exe(join(h.root, "tools/pi/dist/main.js"), '#!/bin/sh\necho "0.70.0"\n');
  symlinkSync(script, join(h.fake, "pi"));
  const updater = exe(join(h.root, "pi-update"), '#!/bin/sh\ntouch "$MARKS/pi-updated"\n');
  const action: ExecAction = { kind: "argv", file: updater, args: [] };
  return { script, action, guard: { expectedRealPath: script } };
}

const R7_PI_LINES = [
  "node --conditions development --enable-source-maps /opt/tools/bin/pi --mode rpc",
  "node --require /tmp/my preload/hook.js --enable-source-maps /opt/tools/bin/pi --mode rpc",
  "node ./codex tools/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js --mode rpc",
];

test("R1-10 (R7) interpreter options and a spaced relative script path never hide a running Pi at preflight", () => {
  for (const line of R7_PI_LINES) {
    const h = host();
    try {
      piInstall(h);
      fakePs(h.fake, [[`  300     1 ${line}`, "/opt/homebrew/bin/node"]]);
      const r = runProbe(h.env, builtins("pi", "codex"));
      assert.equal(r.status, 0, r.stderr);
      // (R8) "./codex tools/..." may also be ./codex with a prompt, so both plausible targets count.
      const want = line.includes("./codex ") ? { pi: 1, codex: 1 } : { pi: 1 };
      assert.deepEqual((r.raw as { ps: { counts: Record<string, number> } }).ps.counts, want, line);
      assert.equal(r.inv.clis.pi!.inUse, true, line);
      assert.equal(r.inv.clis.pi!.inUseUnknown, false, line);
    } finally {
      h.cleanup();
    }
  }
});

test("R1-10 (R7) the shell guard refuses a Pi update for the same interpreter forms", async () => {
  for (const line of R7_PI_LINES) {
    const h = host(["sqlite3"]);
    try {
      const p = piInstall(h);
      fakePs(h.fake, [[`  300     1 ${line}`, "/opt/homebrew/bin/node"]]);
      const [pi] = builtins("pi");
      const runner = new LocalRunner({ env: { ...h.env, REX_PACK_STATE_DIR: join(h.root, "state") } });
      const r = await runner.execTargetGuarded(pi!, p.action, p.guard, { timeoutMs: 30_000 });
      assert.equal(r.guardPassed, false, `${line}: ${r.stderr}`);
      assert.match(r.guardReason ?? "", /in use by a running process/, line);
      assert.equal(existsSync(join(h.marks, "pi-updated")), false, `${line}: the updater ran`);
    } finally {
      h.cleanup();
    }
  }
  // Control: with nothing running the same guard lets the update through.
  const h = host(["sqlite3"]);
  try {
    const p = piInstall(h);
    const [pi] = builtins("pi");
    const runner = new LocalRunner({ env: { ...h.env, REX_PACK_STATE_DIR: join(h.root, "state") } });
    const ok = await runner.execTargetGuarded(pi!, p.action, p.guard, { timeoutMs: 30_000 });
    assert.equal(ok.guardPassed, true, `${ok.guardReason} ${ok.stderr}`);
    assert.equal(existsSync(join(h.marks, "pi-updated")), true);
  } finally {
    h.cleanup();
  }
});

test("R6-34 (R7) a positively matched script still stops the scan before prompt text", () => {
  const h = host();
  try {
    piInstall(h);
    const c = npmCodex(h);
    for (const line of [
      "node ./pi --print Review /opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js",
      "node ./pi Review /opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js",
      "node --conditions development --enable-source-maps ./pi --print Review /opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js",
    ]) {
      fakePs(h.fake, [[`  300     1 ${line}`, "/opt/homebrew/bin/node"]]);
      const r = runProbe(c.env, builtins("pi", "codex"));
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual((r.raw as { ps: { counts: Record<string, number> } }).ps.counts, { pi: 1 }, line);
      assert.equal(r.inv.clis.codex!.inUse, false, line);
    }
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------------------------------
// Round 8 regressions

/** Muse installed as a fixture launcher, with a marking updater. */
function museInstall(h: ReturnType<typeof host>) {
  const launcher = exe(join(h.root, "path/to/bin/muse"), '#!/bin/sh\n# Muse launcher v4: execs muse-bin-<version>\necho "1.4.25-R9361.1"\n');
  symlinkSync(launcher, join(h.fake, "muse"));
  const updater = exe(join(h.root, "muse-update"), '#!/bin/sh\ntouch "$MARKS/muse-updated"\n');
  const action: ExecAction = { kind: "argv", file: updater, args: [] };
  return { launcher, action, guard: { expectedRealPath: launcher } };
}

type R8Case = { name: string; line: (h: ReturnType<typeof host>) => [string, string]; target: "pi" | "muse"; inUse: string[] };
const R8_CASES: R8Case[] = [
  {
    // One quoted script under "./codex CLI tools/", or ./codex with a prompt: ps args cannot tell.
    name: "R1-10 spaced multiword relative directory",
    line: () => ["node ./codex CLI tools/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js --mode rpc", "/opt/homebrew/bin/node"],
    target: "pi", inUse: ["pi", "codex"],
  },
  {
    // A filename as Pi's positional prompt never replaces the matched Pi script. "./pi src/codex.js"
    // could also be one spaced script path, so Codex is held too.
    name: "R6-34 positional filename prompt",
    line: () => ["node ./pi src/codex.js", "/opt/homebrew/bin/node"],
    target: "pi", inUse: ["pi", "codex"],
  },
  {
    // sh -C is noclobber and takes no value, so the launcher path is the script. (A space-free
    // path: under the spaced fixture root a swallowed first fragment would leave ".../muse" behind.)
    name: "R8-35 sh -C launcher",
    line: () => ["/bin/sh -C /path/to/bin/muse", "/bin/sh"],
    target: "muse", inUse: ["muse"],
  },
];

test("R8 every plausible script target is in use at preflight", () => {
  for (const c of R8_CASES) {
    const h = host();
    try {
      if (c.target === "pi") piInstall(h); else museInstall(h);
      const npm = npmCodex(h);
      fakePs(h.fake, [[`  300     1 ${c.line(h)[0]}`, c.line(h)[1]]]);
      const r = runProbe(npm.env, builtins(c.target, "codex"));
      assert.equal(r.status, 0, r.stderr);
      const want = Object.fromEntries(c.inUse.map((id) => [id, 1]));
      assert.deepEqual((r.raw as { ps: { counts: Record<string, number> } }).ps.counts, want, c.name);
      for (const id of [c.target, "codex"]) {
        assert.equal(r.inv.clis[id]!.inUse, c.inUse.includes(id), `${c.name}: ${id}`);
        assert.equal(r.inv.clis[id]!.inUseUnknown, false, `${c.name}: ${id}`);
      }
    } finally {
      h.cleanup();
    }
  }
});

test("R8 the shell guard refuses the update for every plausible script target", async () => {
  for (const c of R8_CASES) {
    const h = host(["sqlite3"]);
    try {
      const p = c.target === "pi" ? piInstall(h) : museInstall(h);
      fakePs(h.fake, [[`  300     1 ${c.line(h)[0]}`, c.line(h)[1]]]);
      const [spec] = builtins(c.target);
      const runner = new LocalRunner({ env: { ...h.env, REX_PACK_STATE_DIR: join(h.root, "state") } });
      const r = await runner.execTargetGuarded(spec!, p.action, p.guard, { timeoutMs: 30_000 });
      assert.equal(r.guardPassed, false, `${c.name}: ${r.stderr}`);
      assert.match(r.guardReason ?? "", /in use by a running process/, c.name);
      assert.equal(existsSync(join(h.marks, `${c.target}-updated`)), false, `${c.name}: the updater ran`);
    } finally {
      h.cleanup();
    }
  }
  // The Codex guard also refuses for the ambiguous "./codex CLI tools/..." row.
  const h = host(["sqlite3"]);
  try {
    const c = npmCodex(h);
    fakePs(h.fake, [[`  300     1 ${R8_CASES[0]!.line(h)[0]}`, "/opt/homebrew/bin/node"]]);
    const [codex] = builtins("codex");
    const runner = new LocalRunner({ env: { ...c.env, REX_PACK_STATE_DIR: join(h.root, "state") } });
    const r = await runner.execTargetGuarded(codex!, c.action, c.guard, { timeoutMs: 30_000 });
    assert.equal(r.guardPassed, false, r.stderr);
    assert.match(r.guardReason ?? "", /in use by a running process/);
    assert.equal(existsSync(join(h.marks, "npm-ran")), false, "the updater ran");
  } finally {
    h.cleanup();
  }
});

test("R8-35 value-taking and inline-code options are scoped by interpreter", async () => {
  const h = host(["sqlite3"]);
  try {
    const m = museInstall(h);
    for (const [line, comm, want] of [
      // sh -o takes a value; -C and -e do not, and -e is NOT inline code for sh.
      ["/bin/sh -o errexit -C /path/to/bin/muse", "/bin/sh", { muse: 1 }],
      ["/bin/sh -e /path/to/bin/muse", "/bin/sh", { muse: 1 }],
      ["/bin/sh -C -e /path/to/bin/muse", "/bin/sh", { muse: 1 }],
      ["/bin/sh -c /path/to/bin/muse", "/bin/sh", {}],
      ["/bin/sh -lc /path/to/bin/muse", "/bin/sh", {}],
      ["/bin/bash -norc /path/to/bin/muse", "/bin/bash", { muse: 1 }],
      ["/bin/zsh -onoclobber /path/to/bin/muse", "/bin/zsh", { muse: 1 }],
      ["/bin/bash +o posix /path/to/bin/muse", "/bin/bash", { muse: 1 }],
      ["/bin/dash -C /path/to/bin/muse --session x", "/bin/dash", { muse: 1 }],
      // Node's -C (conditions) still takes its value, and -e is inline code.
      ["node -C development /opt/tools/bin/muse", "/opt/homebrew/bin/node", { muse: 1 }],
      ["node -e /opt/tools/bin/muse", "/opt/homebrew/bin/node", {}],
      // Python -X consumes its value, so the launcher path is read as the script.
      ["python3 -X dev /path/to/bin/muse", "/usr/bin/python3", { muse: 1 }],
    ] as Array<[string, string, Record<string, number>]>) {
      fakePs(h.fake, [[`  300     1 ${line}`, comm]]);
      const r = runProbe(h.env, builtins("muse"));
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual((r.raw as { ps: { counts: Record<string, number> } }).ps.counts, want, line);
    }
    // Verify the final shell guard refuses script-mode shell invocations (including -C -e, bash -norc, zsh -onoclobber).
    const [museSpec] = builtins("muse");
    const runner = new LocalRunner({ env: { ...h.env, REX_PACK_STATE_DIR: join(h.root, "state") } });
    for (const [line, comm] of [
      ["/bin/sh -C -e /path/to/bin/muse", "/bin/sh"],
      ["/bin/bash -norc /path/to/bin/muse", "/bin/bash"],
      ["/bin/zsh -onoclobber /path/to/bin/muse", "/bin/zsh"],
    ] as const) {
      fakePs(h.fake, [[`  300     1 ${line}`, comm]]);
      const g = await runner.execTargetGuarded(museSpec!, m.action, m.guard, { timeoutMs: 30_000 });
      assert.equal(g.guardPassed, false, `${line}: ${g.stderr}`);
      assert.match(g.guardReason ?? "", /in use by a running process/, line);
      assert.equal(existsSync(join(h.marks, "muse-updated")), false, `${line}: the updater ran`);
    }
  } finally {
    h.cleanup();
  }
});

test("execTargetGuarded with ignoreInUse runs even when busy, while still enforcing install integrity", async () => {
  const h = host(["sqlite3"]);
  try {
    const m = museInstall(h);
    const [museSpec] = builtins("muse");
    const runner = new LocalRunner({ env: { ...h.env, REX_PACK_STATE_DIR: join(h.root, "state") } });
    fakePs(h.fake, [["  300     1 /bin/sh /path/to/bin/muse", "/bin/sh"]]);

    // Without ignoreInUse: refused.
    const blocked = await runner.execTargetGuarded(museSpec!, m.action, m.guard, { timeoutMs: 30_000 });
    assert.equal(blocked.guardPassed, false);
    assert.equal(existsSync(join(h.marks, "muse-updated")), false);

    // With ignoreInUse (--force): runs despite the active process.
    const forced = await runner.execTargetGuarded(museSpec!, m.action, { ...m.guard, ignoreInUse: true }, { timeoutMs: 30_000 });
    assert.equal(forced.guardPassed, true, forced.stderr);
    assert.equal(forced.exitCode, 0);
    assert.equal(existsSync(join(h.marks, "muse-updated")), true);

    // Install integrity still enforced under ignoreInUse: wrong expectedRealPath is refused.
    rmSync(join(h.marks, "muse-updated"), { force: true });
    const badReal = await runner.execTargetGuarded(
      museSpec!, m.action, { ...m.guard, expectedRealPath: "/nonexistent/muse", ignoreInUse: true }, { timeoutMs: 30_000 },
    );
    assert.equal(badReal.guardPassed, false);
    assert.equal(existsSync(join(h.marks, "muse-updated")), false);
  } finally {
    h.cleanup();
  }
});

test("restart recognizes Rex's real client-connection --if-idle refusal and SIGTERM handoff during forced restart", async () => {
  // Real Rex refusal wording when another Rex client (e.g. Rex.app) is connected with 0 sessions.
  const h = restartHarness([status("old")], {
    stop: { exitCode: 1, stderr: "Error: the server has 0 sessions and 1 other client connection, so it was not stopped\n" },
  });
  const r = await restartRexServer(h.deps, {
    serviceManager: "systemd-user", serviceVerified: true, expectedHostId: "host-1", expectedVersion: "1.0.0-preview.1",
    previousInstanceId: "old", forceActiveSessions: false, timeoutMs: 5_000,
  });
  assert.equal(r.status, "skipped_active_sessions");

  // Forced remote restart whose temporary session exits 143 (SIGTERM) when the server restarts still polls and succeeds.
  const h2 = restartHarness([status("new", "1.0.0-preview.1")]);
  const r2 = await restartRexServer({
    ...h2.deps,
    boundRestart: async (req) => {
      assert.equal(req.mode, "restart");
      return { status: "handed_off", note: null, token: "tok1" };
    },
  }, {
    serviceManager: "launchd", serviceVerified: true, expectedHostId: "host-1", expectedVersion: "1.0.0-preview.1",
    previousInstanceId: "old", forceActiveSessions: true, timeoutMs: 5_000,
  });
  assert.equal(r2.status, "restarted");
  assert.equal(r2.rexVersion, "1.0.0-preview.1");
});
