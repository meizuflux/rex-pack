import { test } from "node:test";
import assert from "node:assert/strict";
import type { Config } from "../src/config.ts";
import { CLAUDE_WORKER } from "../src/workers.ts";
import {
  classifyCliInstall, classifyRexServerInstall, orderTargets, parseOnlyFilter, resolveConfiguredTargets,
} from "../src/update/targets.ts";
import {
  compareUpdateVersions, formatDisplayCommand, logSlug, parseVersion, redactEndpoint, redactHostText, redactSecrets, toPublicHostPlan,
  toPublicTargetPlan, toPublicUpdatePlan, toPublicUpdateReport, UpdateError, UpdatePlanSchema, UpdateReportSchema,
  type CliProbeInfo, type ExecAction, type HostPlan, type RexServerProbeInfo, type TargetSpec, type UpdateReport,
} from "../src/update/types.ts";

// ---------------------------------------------------------------------------------------------------
// Fixtures

const JESSE_CONFIG: Config = {
  workers: {
    inkling: { use: "pi", command: "/Users/jesse/.local/bin/pi-inkling" },
    opus: { use: "claude", model: "claude-opus-5-5", effort: "medium" },
    "opus-xhigh": { use: "claude", model: "claude-opus-5-5", effort: "xhigh" },
    sol: { use: "codex", model: "gpt-6.2-sol", effort: "high" },
    astra: { use: "codex", model: "gpt-6.2-astra", effort: "high" },
    "agy-high": { use: "agy", model: "gemini-4-neon-high" },
  },
};

function spec(id: string, overrides: Partial<TargetSpec> = {}): TargetSpec {
  const target = resolveConfiguredTargets({}).find((t) => t.id === id);
  assert.ok(target, `no target ${id}`);
  return { ...target, ...overrides };
}

function cli(overrides: Partial<CliProbeInfo> = {}): CliProbeInfo {
  return {
    installed: true,
    resolvedPath: "/Users/jesse/.local/bin/tool",
    realPath: "/Users/jesse/.local/bin/tool",
    versionRaw: "1.0.0",
    isMiseShim: false,
    miseTool: null,
    npmPrefix: null,
    currentNpmGlobalPrefix: null,
    npmPackage: null,
    npmPrefixWritable: true,
    brewFormula: null,
    piSelfUpdateOverride: null,
    isMuseLauncher: false,
    inUse: false,
    inUseReason: null,
    inUseUnknown: false,
    ...overrides,
  };
}

function rex(overrides: Partial<RexServerProbeInfo> = {}): RexServerProbeInfo {
  return {
    installed: true,
    runningVersion: "rex 0.1.0-preview.25",
    diskVersion: "rex 0.1.0-preview.25",
    runningBinaryPath: "/home/jesse/.local/bin/rex",
    pathBinaryPath: "/home/jesse/.local/bin/rex",
    instanceId: "inst-1",
    hostId: "host-1",
    channel: "preview",
    os: "linux",
    arch: "amd64",
    isRexAppManaged: false,
    brewFormula: null,
    isSystemPackage: false,
    binaryWritable: true,
    binaryMatchesRunning: true,
    serviceManager: "systemd-user",
    activeSessions: 0,
    sessionStateUnknown: false,
    ...overrides,
  };
}

function argv(action: ExecAction | null): Extract<ExecAction, { kind: "argv" }> {
  assert.ok(action && action.kind === "argv", "expected an argv action");
  return action;
}

// ---------------------------------------------------------------------------------------------------
// Versions

test("parseVersion reads every CLI and rex version format", () => {
  assert.equal(parseVersion("claude", "2.1.334 (Claude Code)"), "2.1.334");
  assert.equal(parseVersion("codex", "codex-cli 0.172.0"), "0.172.0");
  assert.equal(parseVersion("codex", "WARNING: proceeding\ncodex-cli 0.173.0\n"), "0.173.0");
  assert.equal(parseVersion("agy", "1.5.21\n"), "1.5.21");
  assert.equal(parseVersion("pi", "1.6.1"), "1.6.1");
  assert.equal(parseVersion("grok", "grok 1.0.97 (3f2e1ab) [stable]"), "1.0.97");
  assert.equal(parseVersion("muse", "Muse Code 1.4.25 (1.4.25-R9361.1)"), "1.4.25-R9361.1");
  assert.equal(parseVersion("muse", "Muse Code 1.4.26"), "1.4.26");
  assert.equal(parseVersion("rex-server", "rex 0.1.0-preview.25"), "0.1.0-preview.25");
  assert.equal(parseVersion("rex-server", "0.1.0-preview.26"), "0.1.0-preview.26");
  assert.equal(parseVersion("claude", "\x1b[32m2.1.335\x1b[0m (Claude Code)"), "2.1.335");
});

test("parseVersion returns null for missing or unparseable output", () => {
  assert.equal(parseVersion("claude", null), null);
  assert.equal(parseVersion("codex", undefined), null);
  assert.equal(parseVersion("agy", ""), null);
  assert.equal(parseVersion("grok", "command not found"), null);
  assert.equal(parseVersion("pi", "error: something broke"), null);
});

test("parseVersion never takes a version from unrelated diagnostics (Finding 26)", () => {
  assert.equal(parseVersion("pi", "Requires Node >= 22.0.0"), null);
  assert.equal(parseVersion("pi", "error: Requires Node >= 22.0.0 (found v20.11.1)"), null);
  assert.equal(parseVersion("pi", "warning: Node 20.11.1 is deprecated\n1.6.1"), "1.6.1");
  assert.equal(parseVersion("codex", "npm WARN deprecated foo@1.2.3"), null);
  assert.equal(parseVersion("claude", "Update available: 2.1.335 (run claude update)"), null);
  assert.equal(parseVersion("grok", "grok: failed to load config v2.0.0"), null);
  assert.equal(parseVersion("rex-server", "rex 0.1.0-preview.25\ncommit: b070aae645f5cbfac65d65d031a8b712b2ebca36\nbuilt: 2026-11-25T21:59:11Z"), "0.1.0-preview.25");
  assert.equal(parseVersion("rex-server", "error: server 0.1.0-preview.24 is not reachable"), null);
  assert.equal(parseVersion("pi", "v1.6.2"), "1.6.2");
});

test("compareUpdateVersions never calls unknown versions already latest", () => {
  assert.equal(compareUpdateVersions("1.0.0", "1.0.1"), "updated");
  assert.equal(compareUpdateVersions("1.0.1", "1.0.1"), "already_latest");
  assert.equal(compareUpdateVersions(null, null), "unverified");
  assert.equal(compareUpdateVersions(null, "1.0.1"), "unverified");
  assert.equal(compareUpdateVersions("1.0.1", null), "unverified");
  assert.equal(compareUpdateVersions(parseVersion("pi", "garbage"), parseVersion("pi", "garbage")), "unverified");
});

// ---------------------------------------------------------------------------------------------------
// Redaction

test("redactSecrets masks headers, token formats, key=value pairs and URL credentials", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJqZXNzZSJ9.c2lnbmF0dXJlLXZhbHVl";
  const cases: Array<[string, string]> = [
    ["Authorization: Bearer abc.def.ghi-123", "abc.def"],
    ["curl -H 'Bearer s3cr3tvalue123'", "s3cr3tvalue123"],
    ["Cookie: session=abcdef123; other=1", "session=abcdef"],
    ["X-API-Key: k3y-v4lue-123", "k3y-v4lue"],
    ["key sk-ant-api03-AbCdEf123456", "sk-ant-api03"],
    ["stripe sk_live_1234567890abcdef", "sk_live_1234567890"],
    ["pub pk-test-1234567890abc", "pk-test-1234567890"],
    ["gh ghp_ABCDEFGHIJKLMNOPQRSTuvwxyz0123", "ghp_ABCDEF"],
    ["gh gho_ABCDEFGHIJKLMNOPQRSTuvwxyz0123", "gho_ABCDEF"],
    ["gh ghs_ABCDEFGHIJKLMNOPQRSTuvwxyz0123", "ghs_ABCDEF"],
    ["gh github_pat_11ABCDEFG0123456789_abcdefghijkl", "github_pat_11ABC"],
    ["gl glpat-ABCDEFGHIJ0123456789", "glpat-ABCDEF"],
    ["slack xoxb-1234567890-abcdefghij", "xoxb-1234567890"],
    ["slack xoxp-1234567890-abcdefghij", "xoxp-1234567890"],
    ["aws AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"],
    [`jwt ${jwt}`, "eyJhbGciOiJIUzI1NiJ9"],
    ["token=abc123def", "abc123def"],
    ["GITHUB_TOKEN=abc123def", "abc123def"],
    ["client_secret: hunter2hunter2", "hunter2"],
    ["password=hunter2", "hunter2"],
    ["passwd=hunter2", "hunter2"],
    ["api_key=zzz999", "zzz999"],
    ["apikey=zzz999", "zzz999"],
    ["access_key=zzz999", "zzz999"],
    ["auth=zzz999", "zzz999"],
    ['{"token": "abc123def"}', "abc123def"],
  ];
  for (const [input, secret] of cases) {
    const out = redactSecrets(input);
    assert.ok(!out.includes(secret), `${JSON.stringify(input)} leaked ${secret}: ${out}`);
    assert.ok(out.includes("***"), `${JSON.stringify(input)} not masked: ${out}`);
  }
  // URL credentials are dropped outright, along with any query and fragment.
  assert.equal(redactSecrets("https://user:pass@host.example/path"), "https://host.example/path");
  assert.equal(redactSecrets("https://jesse:pa55word@rex-afk.example.ts.net/x"), "https://rex-afk.example.ts.net/x");
  // Other schemes keep the generic credential mask.
  assert.equal(redactSecrets("ftp://user:pass@host.example/f"), "ftp://***@host.example/f");
});

test("redactSecrets strips ANSI escapes and leaves ordinary text alone", () => {
  assert.equal(redactSecrets("\x1b[31mred\x1b[0m \x1b]0;title\x07done"), "red done");
  const plain = "codex-cli 0.172.0 updated in /opt/homebrew/lib/node_modules/@openai/codex; author: Jesse; tokens: 5";
  assert.equal(redactSecrets(plain), plain);
  assert.equal(redactSecrets("task-runner disk-usage"), "task-runner disk-usage");
});

test("logSlug is deterministic, filesystem safe and collision resistant", () => {
  assert.equal(logSlug("claude"), "claude");
  assert.equal(logSlug("Clawd Mac Mini"), logSlug("Clawd Mac Mini"));
  assert.match(logSlug("Clawd Mac Mini"), /^clawd-mac-mini-[0-9a-f]{8}$/);
  assert.notEqual(logSlug("a/b"), logSlug("a b"));
  for (const raw of ["..", ".", "../../etc", "", "/", "x".repeat(300)]) {
    const slug = logSlug(raw);
    assert.match(slug, /^[a-z0-9][a-z0-9._-]*$/);
    assert.ok(slug.length <= 60);
    assert.ok(!slug.includes("/"));
  }
});

test("UpdateError carries its exit code", () => {
  const err = new UpdateError("bad flag", 2);
  assert.equal(err.exitCode, 2);
  assert.ok(err instanceof Error);
  assert.equal(new UpdateError("x").exitCode, 2);
});

// ---------------------------------------------------------------------------------------------------
// Configured targets and --only

test("resolveConfiguredTargets folds variants into their CLI, keeps wrappers, and puts rex-server last", () => {
  const targets = resolveConfiguredTargets(JESSE_CONFIG);
  assert.deepEqual(targets.map((t) => t.id), ["claude", "codex", "agy", "pi", "grok", "muse", "inkling", "rex-server"]);
  const byId = new Map(targets.map((t) => [t.id, t]));
  // The shipped claude-worker wrapper is the claude CLI, probed as `claude`.
  assert.equal(byId.get("claude")!.command, "claude");
  assert.equal(byId.get("claude")!.customWrapper, false);
  assert.deepEqual(byId.get("claude")!.aliases, ["opus", "opus-xhigh"]);
  assert.deepEqual(byId.get("codex")!.aliases, ["sol", "astra"]);
  assert.deepEqual(byId.get("agy")!.aliases, ["agy-high"]);
  const inkling = byId.get("inkling")!;
  assert.equal(inkling.kind, "cli");
  assert.equal(inkling.customWrapper, true);
  assert.equal(inkling.cli, "pi");
  assert.equal(inkling.command, "/Users/jesse/.local/bin/pi-inkling");
  assert.equal(targets.at(-1)!.kind, "rex-server");
});

test("resolveConfiguredTargets treats the shipped claude-worker and bare CLI commands as the built-in", () => {
  const targets = resolveConfiguredTargets({ workers: {
    work: { use: "claude", command: CLAUDE_WORKER },
    codex2: { use: "codex", command: "codex" },
    neonish: { use: "neon" },
    unknown: { use: "nope" },
  } });
  const byId = new Map(targets.map((t) => [t.id, t]));
  assert.deepEqual(byId.get("claude")!.aliases, ["work"]);
  assert.deepEqual(byId.get("codex")!.aliases, ["codex2"]);
  assert.deepEqual(byId.get("agy")!.aliases, ["neonish"]);
  assert.equal(byId.has("unknown"), false);
  assert.equal(targets.filter((t) => t.customWrapper).length, 0);
});

test("an explicit CLI path is its own target, never collapsed to the bare CLI on PATH (Finding 25)", () => {
  const targets = resolveConfiguredTargets({ workers: { team: { use: "codex", command: "/opt/team/bin/codex" } } });
  const byId = new Map(targets.map((t) => [t.id, t]));
  assert.deepEqual(byId.get("codex")!.aliases, []);
  assert.equal(byId.get("codex")!.command, "codex");
  const team = byId.get("team")!;
  assert.equal(team.cli, "codex");
  assert.equal(team.command, "/opt/team/bin/codex");
  assert.equal(team.customWrapper, false);
  assert.deepEqual(parseOnlyFilter(["team"], targets), ["team"]);
});

test("an arbitrary claude-worker script is a custom wrapper, not the shipped one (Finding 25)", () => {
  const targets = resolveConfiguredTargets({ workers: { work: { use: "claude", command: "/opt/rex-pack/libexec/claude-worker" } } });
  const byId = new Map(targets.map((t) => [t.id, t]));
  assert.deepEqual(byId.get("claude")!.aliases, []);
  const work = byId.get("work")!;
  assert.equal(work.customWrapper, true);
  assert.equal(work.command, "/opt/rex-pack/libexec/claude-worker");
  assert.equal(classifyCliInstall(work, cli()).reason, "custom_wrapper");
});

test("a command override on a built-in worker key is honored, not skipped (Finding 25)", () => {
  const targets = resolveConfiguredTargets({ workers: {
    codex: { command: "/opt/team/bin/codex" },
    claude: { command: "/usr/local/bin/my-claude" },
    pi: { command: "pi" },
  } });
  const byId = new Map(targets.map((t) => [t.id, t]));
  // An explicit path to the CLI itself: the built-in target resolves exactly that path on each host.
  assert.equal(byId.get("codex")!.command, "/opt/team/bin/codex");
  assert.equal(byId.get("codex")!.customWrapper, false);
  // A wrapper: the CLI on PATH stays a target, and the wrapper is reported, never run.
  assert.equal(byId.get("claude")!.command, "claude");
  const wrapper = byId.get("claude-command")!;
  assert.equal(wrapper.customWrapper, true);
  assert.equal(wrapper.cli, "claude");
  assert.equal(wrapper.command, "/usr/local/bin/my-claude");
  assert.equal(byId.get("pi")!.command, "pi");
  assert.equal(targets.at(-1)!.id, "rex-server");
});

test("parseOnlyFilter accepts names, aliases, workers and comma lists in target order", () => {
  const targets = resolveConfiguredTargets(JESSE_CONFIG);
  assert.deepEqual(parseOnlyFilter([], targets), targets.map((t) => t.id));
  assert.deepEqual(parseOnlyFilter(["rex,claude"], targets), ["claude", "rex-server"]);
  assert.deepEqual(parseOnlyFilter(["claude-code", "NEON"], targets), ["claude", "agy"]);
  assert.deepEqual(parseOnlyFilter(["gemini,antigravity"], targets), ["agy"]);
  assert.deepEqual(parseOnlyFilter(["Opus", "sol", "agy-high"], targets), ["claude", "codex", "agy"]);
  assert.deepEqual(parseOnlyFilter(["inkling"], targets), ["inkling"]);
  assert.deepEqual(parseOnlyFilter([" codex , rex-server "], targets), ["codex", "rex-server"]);
});

test("parseOnlyFilter prefers a configured worker over a shadowed alias", () => {
  const targets = resolveConfiguredTargets({ workers: { neon: { use: "codex" } } });
  assert.deepEqual(parseOnlyFilter(["neon"], targets), ["codex"]);
  assert.deepEqual(parseOnlyFilter(["gemini"], targets), ["agy"]);
});

test("parseOnlyFilter rejects empty values and unknown targets with exit 2", () => {
  const targets = resolveConfiguredTargets(JESSE_CONFIG);
  for (const bad of [[""], [" "], ["claude,"], [",codex"], ["claude,,codex"]]) {
    assert.throws(() => parseOnlyFilter(bad, targets), (e: unknown) => e instanceof UpdateError && e.exitCode === 2 && /empty/.test(e.message));
  }
  assert.throws(() => parseOnlyFilter(["claude,bogus"], targets),
    (e: unknown) => e instanceof UpdateError && e.exitCode === 2 && /unknown update target "bogus"/.test(e.message));
});

// ---------------------------------------------------------------------------------------------------
// CLI classifier

test("native installs use each CLI's own updater", () => {
  const expected: Array<[string, string[]]> = [
    ["claude", ["update"]],
    ["codex", ["update"]],
    ["agy", ["update"]],
    ["pi", ["update", "--self", "--no-approve"]],
    ["grok", ["update"]],
  ];
  for (const [id, args] of expected) {
    const plan = classifyCliInstall(spec(id), cli({ resolvedPath: `/Users/jesse/.local/bin/${id}`, versionRaw: "2.1.334 (Claude Code)" }));
    assert.equal(plan.status, "planned", id);
    assert.equal(plan.method, "native");
    const action = argv(plan.action);
    assert.equal(action.file, `/Users/jesse/.local/bin/${id}`);
    assert.deepEqual(action.args, args);
    assert.equal(action.env, undefined);
  }
  const claude = classifyCliInstall(spec("claude"), cli({ resolvedPath: "/Users/jesse/.local/bin/claude", versionRaw: "2.1.334 (Claude Code)" }));
  assert.equal(claude.currentVersion, "2.1.334");
  assert.equal(claude.displayCommand, "/Users/jesse/.local/bin/claude update");
});

test("mise tools upgrade through mise with MISE_YES", () => {
  const plan = classifyCliInstall(spec("agy"), cli({
    resolvedPath: "/home/jesse/.local/share/mise/shims/agy",
    realPath: "/home/jesse/.local/share/mise/installs/antigravity-cli/1.5.21/agy",
    isMiseShim: true,
    miseTool: "antigravity-cli",
  }));
  assert.equal(plan.status, "planned");
  assert.equal(plan.method, "mise");
  const action = argv(plan.action);
  assert.equal(action.file, "mise");
  assert.deepEqual(action.args, ["upgrade", "antigravity-cli"]);
  assert.deepEqual(action.env, { MISE_YES: "1" });
  assert.equal(plan.displayCommand, "MISE_YES=1 mise upgrade antigravity-cli");

  const pinned = classifyCliInstall(spec("claude"), cli({ isMiseShim: true, miseTool: "claude", miseCwd: "/home/jesse/my proj" }));
  assert.equal(argv(pinned.action).cwd, "/home/jesse/my proj");
  assert.equal(pinned.displayCommand, "cd '/home/jesse/my proj' && MISE_YES=1 mise upgrade claude");
});

test("an uninstalled lazy mise shim is not installed, never planned", () => {
  const plan = classifyCliInstall(spec("muse"), cli({
    installed: false, resolvedPath: "/home/jesse/.local/share/mise/shims/muse", realPath: null,
    versionRaw: null, isMiseShim: true, miseTool: null,
  }));
  assert.equal(plan.status, "skipped");
  assert.equal(plan.reason, "not_installed");
  assert.equal(plan.action, null);
});

test("an npm global under mise's Node updates like npm, not via mise", () => {
  const plan = classifyCliInstall(spec("pi"), cli({
    resolvedPath: "/Users/jesse/.local/share/mise/shims/pi",
    realPath: "/Users/jesse/.local/share/mise/installs/node/26.13.1/bin/pi",
    isMiseShim: true,
    miseTool: "node",
    npmPrefix: "/Users/jesse/.local/share/mise/installs/node/26.13.1",
    currentNpmGlobalPrefix: "/Users/jesse/.local/share/mise/installs/node/26.13.1",
    npmPackage: "@earendil-works/pi-coding-agent",
  }));
  assert.equal(plan.status, "planned");
  assert.equal(plan.method, "npm");
  assert.deepEqual(argv(plan.action).args, ["update", "--self", "--no-approve"]);
});

test("a Node-installed CLI behind a mise shim updates through the verified backing executable (Finding 6)", () => {
  const shim = "/Users/jesse/.local/share/mise/shims/pi";
  const backing = "/Users/jesse/.local/share/mise/installs/node/26.13.1/bin/pi";
  const base = {
    resolvedPath: shim,
    realPath: "/Users/jesse/.local/share/mise/installs/node/26.13.1/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
    isMiseShim: true,
    miseTool: "node",
    npmPrefix: "/Users/jesse/.local/share/mise/installs/node/26.13.1",
    currentNpmGlobalPrefix: "/Users/jesse/.local/share/mise/installs/node/26.13.1",
    npmPackage: "@earendil-works/pi-coding-agent",
  };
  const plan = classifyCliInstall(spec("pi"), cli({ ...base, resolvedExecutable: backing }));
  assert.equal(plan.status, "planned");
  assert.equal(argv(plan.action).file, backing);
  assert.doesNotMatch(plan.displayCommand ?? "", /shims/);

  // Without a verified executable the shim is still never invoked.
  const fallback = classifyCliInstall(spec("pi"), cli(base));
  assert.notEqual(fallback.action && argv(fallback.action).file, shim);

  // A shim that the probe did not flag is caught by path too.
  const unflagged = classifyCliInstall(spec("claude"), cli({ resolvedPath: "/home/j/.asdf/shims/claude", realPath: null }));
  assert.equal(unflagged.status, "skipped");
  assert.equal(unflagged.action, null);
});

test("an alternate-prefix codex install runs the verified npm when the probe found one (Finding 6)", () => {
  const probe = cli({
    resolvedPath: "/opt/node-old/bin/codex",
    realPath: "/opt/node-old/lib/node_modules/@openai/codex/bin/codex.js",
    npmPrefix: "/opt/node-old",
    currentNpmGlobalPrefix: "/usr/local",
    npmPackage: "@openai/codex",
  });
  assert.equal(argv(classifyCliInstall(spec("codex"), { ...probe, npmBinaryPath: "/opt/node-old/bin/npm" }).action).file, "/opt/node-old/bin/npm");
  // Without a verified npm, never fall back to whatever `npm` is on PATH (it can be a lazy shim).
  const unverified = classifyCliInstall(spec("codex"), probe);
  assert.equal(unverified.status, "skipped");
  assert.equal(unverified.reason, "unknown_install_method");
  assert.equal(unverified.note, "no verified non-shim npm executable found");
  assert.equal(unverified.action, null);
});

test("codex under a different npm prefix installs into that prefix, or skips when unwritable", () => {
  const probe = cli({
    resolvedPath: "/opt/homebrew/bin/codex",
    realPath: "/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js",
    versionRaw: "codex-cli 0.172.0",
    npmPrefix: "/opt/homebrew",
    currentNpmGlobalPrefix: "/Users/jesse/.local/share/mise/installs/node/26.13.1",
    npmPackage: "@openai/codex",
    npmBinaryPath: "/opt/homebrew/bin/npm",
  });
  const plan = classifyCliInstall(spec("codex"), probe);
  assert.equal(plan.status, "planned");
  assert.equal(plan.method, "npm");
  assert.equal(plan.currentVersion, "0.172.0");
  const action = argv(plan.action);
  assert.equal(action.file, "/opt/homebrew/bin/npm");
  assert.deepEqual(action.args, ["--prefix", "/opt/homebrew", "install", "-g", "@openai/codex@latest"]);
  assert.deepEqual(action.env, { NPM_CONFIG_PREFIX: "/opt/homebrew" });

  const locked = classifyCliInstall(spec("codex"), { ...probe, npmPrefixWritable: false });
  assert.equal(locked.status, "skipped");
  assert.equal(locked.reason, "requires_sudo");
  assert.equal(locked.action, null);

  const matching = classifyCliInstall(spec("codex"), { ...probe, currentNpmGlobalPrefix: "/opt/homebrew" });
  assert.deepEqual(argv(matching.action).args, ["update"]);
});

test("Homebrew installs use brew upgrade", () => {
  const plan = classifyCliInstall(spec("codex"), cli({ resolvedPath: "/opt/homebrew/bin/codex", brewFormula: "codex" }));
  assert.equal(plan.method, "homebrew");
  const action = argv(plan.action);
  assert.equal(action.file, "brew");
  assert.deepEqual(action.args, ["upgrade", "codex"]);
});

test("pi with a custom self-update command is skipped", () => {
  const plan = classifyCliInstall(spec("pi"), cli({ piSelfUpdateOverride: "sudo /usr/local/bin/update-pi" }));
  assert.equal(plan.status, "skipped");
  assert.equal(plan.reason, "custom_update_override");
  assert.match(plan.note!, /PI_SELF_UPDATE_COMMAND/);
  assert.match(plan.note!, /selfUpdateCommand/);
  assert.equal(plan.action, null);
});

test("the Muse launcher updates through its own sync-update path with a clean env", () => {
  const plan = classifyCliInstall(spec("muse"), cli({ resolvedPath: "/Users/jesse/.local/bin/muse", isMuseLauncher: true, versionRaw: "Muse Code 1.4.25 (1.4.25-R9361.1)" }));
  assert.equal(plan.status, "planned");
  assert.equal(plan.method, "muse_launcher");
  assert.equal(plan.currentVersion, "1.4.25-R9361.1");
  const action = argv(plan.action);
  assert.equal(action.file, "/Users/jesse/.local/bin/muse");
  assert.deepEqual(action.args, ["--version"]);
  assert.deepEqual(action.env, { MUSE_SYNC_UPDATE: "1", MUSE_LOGIN: "0", MUSE_LAUNCHER_INSTALL: null, MUSE_NO_AUTO_UPDATE: null });
  assert.equal(plan.displayCommand,
    "env -u MUSE_LAUNCHER_INSTALL -u MUSE_NO_AUTO_UPDATE MUSE_SYNC_UPDATE=1 MUSE_LOGIN=0 /Users/jesse/.local/bin/muse --version");

  const other = classifyCliInstall(spec("muse"), cli({ resolvedPath: "/usr/bin/muse" }));
  assert.equal(other.reason, "unknown_install_method");
});

test("busy CLIs are skipped, including when idleness is unknown", () => {
  const busy = classifyCliInstall(spec("claude"), cli({ inUse: true, inUseReason: "2 running processes" }));
  assert.equal(busy.reason, "in_use");
  assert.match(busy.note!, /2 running processes/);
  const unknown = classifyCliInstall(spec("claude"), cli({ inUseUnknown: true }));
  assert.equal(unknown.status, "skipped");
  assert.equal(unknown.reason, "in_use");
  assert.match(unknown.note!, /could not check/);
});

test("probe errors fail clearly and never look like not installed", () => {
  const plan = classifyCliInstall(spec("grok"), cli({ installed: false, probeError: "timed out reading token=abc123" }));
  assert.equal(plan.status, "failed");
  assert.equal(plan.reason, "probe_error");
  assert.match(plan.note!, /timed out/);
  assert.ok(!plan.note!.includes("abc123"));
});

test("custom wrappers are skipped without an action", () => {
  const targets = resolveConfiguredTargets(JESSE_CONFIG);
  const inkling = targets.find((t) => t.id === "inkling")!;
  const plan = classifyCliInstall(inkling, cli({ resolvedPath: "/Users/jesse/.local/bin/pi-inkling" }));
  assert.equal(plan.status, "skipped");
  assert.equal(plan.reason, "custom_wrapper");
  assert.equal(plan.method, "custom_wrapper");
  assert.equal(plan.action, null);
  const flagged = classifyCliInstall(spec("pi"), cli({ customWrapper: true }));
  assert.equal(flagged.reason, "custom_wrapper");
});

test("not installed CLIs are skipped", () => {
  const plan = classifyCliInstall(spec("grok"), cli({ installed: false, resolvedPath: null, realPath: null, versionRaw: null }));
  assert.equal(plan.reason, "not_installed");
});

// ---------------------------------------------------------------------------------------------------
// Rex server classifier

test("Rex.app ownership is checked first, even when brew or PATH info exists", () => {
  const plan = classifyRexServerInstall(rex({
    isRexAppManaged: true, brewFormula: "rex", os: "darwin", arch: "arm64", serviceManager: "rex-app",
    binaryWritable: false, binaryMatchesRunning: false, probeError: "partial",
  }));
  assert.equal(plan.status, "skipped");
  assert.equal(plan.reason, "managed_by_rex_app");
  assert.equal(plan.note, "managed by Rex.app");
  assert.equal(plan.action, null);
});

test("standalone Linux and macOS servers update from the release archive", () => {
  const linux = classifyRexServerInstall(rex());
  assert.equal(linux.status, "planned");
  assert.equal(linux.method, "release_archive");
  assert.equal(linux.currentVersion, "0.1.0-preview.25");
  assert.deepEqual(linux.action, {
    kind: "rex-archive", channel: "preview", os: "linux", arch: "amd64",
    destPath: "/home/jesse/.local/bin/rex", serviceManager: "systemd-user",
  });
  assert.equal(linux.needsRestartConfirm, false);
  assert.match(linux.displayCommand!, /blob\.superlogical\.com\/api\/releases\/rex\/preview/);

  const mac = classifyRexServerInstall(rex({
    os: "darwin", arch: "arm64", serviceManager: "launchd",
    runningBinaryPath: "/Users/jesse/bin/rex", pathBinaryPath: "/Users/jesse/bin/rex",
  }));
  assert.equal(mac.action?.kind, "rex-archive");
  assert.equal(mac.action?.kind === "rex-archive" && mac.action.destPath, "/Users/jesse/bin/rex");

  const freebsd = classifyRexServerInstall(rex({ os: "freebsd" }));
  assert.equal(freebsd.reason, "unknown_install_method");
  const noChannel = classifyRexServerInstall(rex({ channel: null }));
  assert.equal(noChannel.reason, "unknown_install_method");
});

test("Homebrew rex upgrades with brew", () => {
  const plan = classifyRexServerInstall(rex({ brewFormula: "rex", os: "darwin", arch: "arm64", stableLinkPath: "/opt/homebrew/bin/rex" }));
  assert.equal(plan.method, "homebrew");
  assert.deepEqual(argv(plan.action).args, ["upgrade", "rex"]);
});

test("system packages and unwritable binaries need sudo and are skipped", () => {
  const pkg = classifyRexServerInstall(rex({ isSystemPackage: true }));
  assert.equal(pkg.reason, "requires_sudo");
  assert.equal(pkg.method, "system_package");
  const ro = classifyRexServerInstall(rex({ binaryWritable: false }));
  assert.equal(ro.reason, "requires_sudo");
  assert.equal(ro.action, null);
});

test("a PATH rex shadowing a different running binary is never overwritten", () => {
  const plan = classifyRexServerInstall(rex({ binaryMatchesRunning: false, pathBinaryPath: "/usr/local/bin/rex" }));
  assert.equal(plan.status, "skipped");
  assert.equal(plan.reason, "unknown_install_method");
  assert.match(plan.note!, /\/usr\/local\/bin\/rex/);
  assert.match(plan.note!, /not the running server binary/);
});

test("rex probe errors and missing installs are reported", () => {
  assert.equal(classifyRexServerInstall(rex({ probeError: "rex status failed" })).status, "failed");
  assert.equal(classifyRexServerInstall(rex({ installed: false })).reason, "not_installed");
});

test("restart needs confirmation when sessions are active or unknown", () => {
  assert.equal(classifyRexServerInstall(rex({ activeSessions: 2 })).needsRestartConfirm, true);
  assert.equal(classifyRexServerInstall(rex({ activeSessions: null })).needsRestartConfirm, true);
  assert.equal(classifyRexServerInstall(rex({ sessionStateUnknown: true })).needsRestartConfirm, true);
  assert.equal(classifyRexServerInstall(rex({ activeSessions: 0 })).needsRestartConfirm, false);
  assert.equal(classifyRexServerInstall(rex({ brewFormula: "rex", stableLinkPath: "/opt/homebrew/bin/rex", activeSessions: 1 })).needsRestartConfirm, true);
});

// ---------------------------------------------------------------------------------------------------
// Ordering, display and public JSON

test("orderTargets puts rex-server strictly last and keeps CLI order", () => {
  const server = classifyRexServerInstall(rex());
  const a = classifyCliInstall(spec("claude"), cli());
  const b = classifyCliInstall(spec("codex"), cli());
  assert.deepEqual(orderTargets([server, a, b]).map((t) => t.targetId), ["claude", "codex", "rex-server"]);
  assert.deepEqual(orderTargets([a, server, b]).map((t) => t.targetId), ["claude", "codex", "rex-server"]);
});

test("formatDisplayCommand shell-quotes argv and redacts secrets", () => {
  assert.equal(formatDisplayCommand({ kind: "argv", file: "/Users/j/My Tools/it's", args: ["a b", "plain"] }),
    "'/Users/j/My Tools/it'\\''s' 'a b' plain");
  assert.equal(formatDisplayCommand({ kind: "argv", file: "x", args: [], env: { API_TOKEN: "abc", MODE: "1" } }),
    "API_TOKEN=*** MODE=1 x");
  assert.equal(formatDisplayCommand({ kind: "argv", file: "curl", args: ["https://u:p@h.example/"] }),
    "curl https://h.example/");
});

test("public plans and reports drop ExecAction and redact endpoints and text", () => {
  const host: HostPlan = {
    hostLabel: "afk",
    selector: "afk",
    hostId: "host-1",
    endpoint: "https://jesse:hunter2@REX-AFK.example.ts.net/?token=abc#frag",
    isLocal: false,
    status: "ok",
    error: null,
    targets: orderTargets([
      classifyRexServerInstall(rex()),
      classifyCliInstall(spec("codex"), cli({ resolvedPath: "/opt/homebrew/bin/codex", brewFormula: "codex" })),
    ]),
  };
  const pub = toPublicHostPlan(host);
  assert.equal(pub.endpoint, "https://rex-afk.example.ts.net");
  for (const t of pub.targets) assert.equal("action" in t, false);
  const plan = toPublicUpdatePlan({ runId: "r1", createdAt: "2026-12-01T00:00:00Z", dryRun: true, hosts: [host] });
  const json = JSON.stringify(plan);
  assert.ok(!json.includes("hunter2"));
  assert.ok(!json.includes("\"action\""));
  assert.ok(!json.includes("serviceManager"));
  UpdatePlanSchema.parse(JSON.parse(json));

  const report: UpdateReport = {
    runId: "r1",
    startedAt: "2026-12-01T00:00:00Z",
    finishedAt: "2026-12-01T00:01:00Z",
    dryRun: false,
    exitCode: 1,
    hosts: [{
      hostLabel: "afk",
      hostId: "host-1",
      endpoint: "https://jesse:hunter2@rex-afk.example.ts.net/",
      isLocal: false,
      status: "ok",
      error: null,
      results: [{
        targetId: "codex", label: "Codex", status: "failed", reason: null, method: "npm",
        note: "npm ERR! Authorization: Bearer abcdef123456", beforeVersion: "0.172.0", afterVersion: null,
        diskVersion: null, displayCommand: "npm install token=zzz999", exitCode: 1, durationMs: 1234,
        logPath: "/tmp/updates/r1/afk-codex.log",
      }],
      // An internal field that must not leak into public JSON.
      ...({ action: { kind: "argv", file: "npm", args: [] } } as object),
    }],
  };
  const pubReport = toPublicUpdateReport(report);
  const reportJson = JSON.stringify(pubReport);
  assert.ok(!reportJson.includes("hunter2"));
  assert.ok(!reportJson.includes("abcdef123456"));
  assert.ok(!reportJson.includes("zzz999"));
  assert.ok(!reportJson.includes("\"action\""));
  assert.equal(pubReport.hosts[0]!.endpoint, "https://rex-afk.example.ts.net");
  UpdateReportSchema.parse(JSON.parse(reportJson));
});

test("public selectors, labels and errors drop URL credentials, query and fragment (Finding 12)", () => {
  assert.equal(redactEndpoint("ssh://alice:pw@host.example:22/?k=v#f"), "ssh://host.example:22");
  assert.equal(redactEndpoint("alice@host.example?token=1"), "host.example");
  assert.equal(redactHostText("Clawd Mac Mini"), "Clawd Mac Mini");
  assert.equal(redactHostText("https://u:p@h.example/x?sig=abc"), "https://h.example/x");
  const host: HostPlan = {
    hostLabel: "https://jesse:hunter2@rex-box.example/?sig=QUERYSECRET#frag",
    selector: "ssh://bob:pw123@box.example/?sig=QUERYSECRET",
    hostId: "host-1",
    endpoint: null,
    isLocal: false,
    status: "ok",
    error: "dial https://jesse:hunter2@rex-box.example failed",
    targets: [],
    cleanupWarnings: ["session rex-pack-update-1 left open: token=abc999"],
  };
  const pub = toPublicHostPlan(host);
  assert.equal(pub.hostLabel, "https://rex-box.example");
  assert.equal(pub.selector, "ssh://box.example");
  const plan = toPublicUpdatePlan({
    runId: "r1", createdAt: "2026-12-01T00:00:00Z", dryRun: true, hosts: [host],
    discoveryError: "Could not list Rex hosts (https://u:hunter2@x.example)", warnings: ["w token=abc999"], cleanupWarnings: [],
  });
  const json = JSON.stringify(plan);
  for (const secret of ["hunter2", "QUERYSECRET", "pw123", "abc999", "frag"]) assert.ok(!json.includes(secret), secret);
  assert.equal(plan.hosts[0]!.cleanupWarnings!.length, 1);
  assert.match(plan.discoveryError ?? "", /Could not list Rex hosts/);
  UpdatePlanSchema.parse(JSON.parse(json));

  const report = toPublicUpdateReport({
    runId: "r1", startedAt: "s", finishedAt: "f", dryRun: false, exitCode: 1,
    hosts: [{ hostLabel: host.hostLabel, hostId: null, endpoint: null, isLocal: false, status: "ok", error: null, results: [], cleanupWarnings: ["x"] }],
    discoveryError: "rex hosts failed", warnings: [],
  });
  assert.equal(report.hosts[0]!.hostLabel, "https://rex-box.example");
  assert.deepEqual(report.hosts[0]!.cleanupWarnings, ["x"]);
  assert.equal(report.discoveryError, "rex hosts failed");
  UpdateReportSchema.parse(JSON.parse(JSON.stringify(report)));
});

test("optional run fields are omitted when absent, so older callers see the same JSON (Findings 14, 22)", () => {
  const plan = toPublicUpdatePlan({ runId: "r", createdAt: "c", dryRun: true, hosts: [] });
  assert.deepEqual(Object.keys(plan).sort(), ["createdAt", "dryRun", "hosts", "runId"]);
  const report = toPublicUpdateReport({ runId: "r", startedAt: "s", finishedAt: "f", dryRun: true, exitCode: 0, hosts: [] });
  assert.equal("discoveryError" in report, false);
  assert.equal("warnings" in report, false);
});

// ---------------------------------------------------------------------------------------------------
// Round 2 regressions

test("an alternate-prefix codex install never runs a shim or relative npm (R1-6)", () => {
  const probe = cli({
    resolvedPath: "/opt/node-old/bin/codex",
    realPath: "/opt/node-old/lib/node_modules/@openai/codex/bin/codex.js",
    npmPrefix: "/opt/node-old",
    currentNpmGlobalPrefix: "/usr/local",
    npmPackage: "@openai/codex",
  });
  for (const npmBinaryPath of [
    null, "npm", "/Users/j/.local/share/mise/shims/npm", "/home/j/.asdf/shims/npm", "/Users/j/.local/share/mise/command-wrappers/npm",
  ]) {
    const plan = classifyCliInstall(spec("codex"), { ...probe, npmBinaryPath });
    assert.equal(plan.status, "skipped", `${npmBinaryPath} was accepted`);
    assert.equal(plan.reason, "unknown_install_method");
    assert.equal(plan.note, "no verified non-shim npm executable found");
    assert.equal(plan.action, null);
  }
});

test("a conflicting or unknown Rex service manager is rejected before archive replacement (R1-7)", () => {
  const plan = classifyRexServerInstall(rex({ serviceManager: "unknown" }));
  assert.equal(plan.status, "skipped");
  assert.equal(plan.reason, "unknown_install_method");
  assert.equal(plan.note, "conflicting or unknown Rex Server service ownership");
  assert.equal(plan.action, null);
  for (const serviceManager of ["systemd-user", "launchd", "none"] as const) {
    assert.equal(classifyRexServerInstall(rex({ serviceManager })).method, "release_archive", serviceManager);
  }
});

test("redactSecrets drops credentials, signed queries and fragments from embedded URLs (R1-12)", () => {
  assert.equal(redactSecrets("GET https://user:pass@host/path?sig=abc#frag failed"), "GET https://host/path failed");
  assert.equal(redactSecrets("ssh://bob:pw@box.example:2222/x?k=v refused"), "ssh://box.example:2222/x refused");
  assert.equal(redactSecrets("see 'http://h.example/a?X-Amz-Signature=deadbeef'"), "see 'http://h.example/a'");
  assert.equal(redactSecrets("https://rex-afk.example.ts.net"), "https://rex-afk.example.ts.net");
  // Free text that reaches public JSON is redacted too.
  const base = classifyCliInstall(spec("claude"), cli());
  const pub = toPublicTargetPlan({ ...base, note: "rex new failed: https://u:p@blob.example/rex?sig=SIGSECRET#f" });
  assert.equal(pub.note, "rex new failed: https://blob.example/rex");
});

test("a retargeted built-in worker key resolves to the adapter it launches (R1-25)", () => {
  // `codex.use = pi`: the `codex` worker launches Pi, so it protects and updates Pi, not Codex.
  const targets = resolveConfiguredTargets({ workers: { codex: { use: "pi" } } });
  const byId = new Map(targets.map((t) => [t.id, t]));
  assert.deepEqual(byId.get("pi")!.aliases, ["codex"]);
  assert.deepEqual(byId.get("codex")!.aliases, []);
  assert.equal(byId.get("codex")!.command, "codex");
  assert.equal(targets.filter((t) => t.cli === "codex").length, 1);
});

test("a variant folds only onto a target running the exact same command (R1-25)", () => {
  // `team.use = codex` launches the PATH codex even though `codex.command` is overridden.
  const targets = resolveConfiguredTargets({ workers: {
    team: { use: "codex" },
    codex: { command: "/opt/team/bin/codex" },
    sol: { use: "codex", command: "/opt/team/bin/codex" },
  } });
  const byId = new Map(targets.map((t) => [t.id, t]));
  assert.equal(byId.get("codex")!.command, "/opt/team/bin/codex");
  assert.deepEqual(byId.get("codex")!.aliases, ["sol"]);
  const team = byId.get("team")!;
  assert.equal(team.cli, "codex");
  assert.equal(team.command, "codex");
  assert.equal(team.customWrapper, false);
  assert.deepEqual(parseOnlyFilter(["team"], targets), ["team"]);
});

test("worker variants sharing one explicit executable become one target (R1-25, R2-31)", () => {
  const targets = resolveConfiguredTargets({ workers: {
    alpha: { use: "codex", command: "/opt/team/bin/codex" },
    beta: { use: "codex", command: "/opt/team/bin/codex" },
    gamma: { use: "claude", command: "/opt/team/bin/codex" },
  } });
  const explicit = targets.filter((t) => t.command === "/opt/team/bin/codex");
  assert.deepEqual(explicit.map((t) => [t.id, t.cli, t.aliases]), [["alpha", "codex", ["beta"]], ["gamma", "claude", []]]);
  assert.equal(explicit.find((t) => t.id === "gamma")!.customWrapper, true, "a different adapter never folds");
});

test("a pending Homebrew restart is recognized as Homebrew before the path check (R1-28)", () => {
  const plan = classifyRexServerInstall(rex({
    os: "darwin", arch: "arm64", serviceManager: "launchd", brewFormula: "rex",
    runningVersion: "rex 1.0.0", diskVersion: "rex 1.1.0",
    runningBinaryPath: "/opt/homebrew/Cellar/rex/1.0.0/bin/rex", pathBinaryPath: "/opt/homebrew/bin/rex",
    stableLinkPath: "/opt/homebrew/bin/rex", binaryMatchesRunning: false, activeSessions: 1,
  }));
  assert.equal(plan.status, "planned");
  assert.equal(plan.method, "homebrew");
  assert.equal(plan.currentVersion, "1.0.0");
  assert.equal(plan.diskVersion, "1.1.0");
  assert.equal(plan.needsRestartConfirm, true);
  assert.deepEqual(argv(plan.action).args, ["upgrade", "rex"]);

  // With no disk read, the installed version stays unknown (R1-26): the runner refuses to act on it.
  const unread = classifyRexServerInstall(rex({
    brewFormula: "rex", runningVersion: "rex 1.0.0", diskVersion: null, stableLinkPath: "/opt/homebrew/bin/rex",
  }));
  assert.equal(unread.diskVersion, null);
});

// ---------------------------------------------------------------------------------------------------
// Round 3 regressions

test("an unlinked Homebrew keg is never planned as a release archive replacement (R3-32)", () => {
  const unlinked = classifyRexServerInstall(rex({
    os: "darwin", arch: "arm64", serviceManager: "launchd", brewFormula: "rex", stableLinkPath: null,
    runningBinaryPath: "/opt/homebrew/Cellar/rex/1.0.0/bin/rex", pathBinaryPath: "/opt/homebrew/Cellar/rex/1.0.0/bin/rex",
  }));
  assert.equal(unlinked.status, "skipped");
  assert.equal(unlinked.method, "homebrew");
  assert.equal(unlinked.action, null);
  assert.match(unlinked.note ?? "", /not linked/);

  // A keg whose formula could not be verified at all is still never overwritten from an archive.
  const unverified = classifyRexServerInstall(rex({
    os: "darwin", arch: "arm64", serviceManager: "launchd", brewFormula: null,
    runningBinaryPath: "/opt/homebrew/Cellar/rex/1.0.0/bin/rex", pathBinaryPath: "/opt/homebrew/Cellar/rex/1.0.0/bin/rex",
  }));
  assert.equal(unverified.status, "skipped");
  assert.notEqual(unverified.method, "release_archive");
  assert.equal(unverified.action, null);
});

test("an unread Homebrew disk version is never replaced by the running version (R1-26)", () => {
  const plan = classifyRexServerInstall(rex({
    os: "darwin", arch: "arm64", brewFormula: "rex", stableLinkPath: "/opt/homebrew/bin/rex",
    runningVersion: "rex 1.0.0", diskVersion: null,
  }));
  assert.equal(plan.method, "homebrew");
  assert.equal(plan.currentVersion, "1.0.0");
  assert.equal(plan.diskVersion, null);
});

test("a retargeted worker name keeps canonical IDs first and folds as a worker alias only (R1-25)", () => {
  const config = { workers: { codex: { use: "pi" }, sol: { use: "codex" } } } as unknown as Config;
  const targets = resolveConfiguredTargets(config);
  const pi = targets.find((t) => t.id === "pi")!;
  const codex = targets.find((t) => t.id === "codex")!;
  assert.deepEqual(pi.aliases, ["codex"], "the codex worker runs Pi");
  assert.deepEqual(codex.aliases, ["sol"], "sol runs the Codex CLI");
  assert.deepEqual(parseOnlyFilter(["codex"], targets), ["codex"], "--only codex is the Codex CLI, not Pi's worker alias");
  assert.deepEqual(parseOnlyFilter(["sol"], targets), ["codex"]);
});

test("classifyCliInstall with force overrides in_use and inUseUnknown but keeps other safety rails", () => {
  const busy = classifyCliInstall(spec("codex"), cli({
    resolvedPath: "/opt/homebrew/bin/codex", inUse: true, inUseReason: "4 running processes",
  }), { force: true });
  assert.equal(busy.status, "planned");
  assert.match(busy.note ?? "", /in use \(4 running processes\); forced/);

  const unknown = classifyCliInstall(spec("codex"), cli({
    resolvedPath: "/opt/homebrew/bin/codex", inUseUnknown: true,
  }), { force: true });
  assert.equal(unknown.status, "planned");
  assert.match(unknown.note ?? "", /in-use check unavailable; forced/);

  // Other safety rails still hold under --force.
  assert.equal(classifyCliInstall(spec("codex"), cli({ installed: false }), { force: true }).reason, "not_installed");
  assert.equal(classifyCliInstall(spec("pi"), cli({
    resolvedPath: "/usr/local/bin/pi", piSelfUpdateOverride: "PI_SELF_UPDATE_COMMAND",
  }), { force: true }).reason, "custom_update_override");
  assert.equal(classifyCliInstall(spec("codex"), cli({
    resolvedPath: "/opt/homebrew/bin/codex", npmPrefix: "/opt/homebrew", currentNpmGlobalPrefix: "/other",
    npmPackage: "@openai/codex", npmPrefixWritable: false, npmBinaryPath: "/usr/local/bin/npm",
  }), { force: true }).reason, "requires_sudo");
});
