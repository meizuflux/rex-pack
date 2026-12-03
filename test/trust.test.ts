import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitTrustRoots, hasProjectHooks, recordsFolderTrust } from "../src/trust.ts";

/** A repository with one commit, a worktree inside it (.worktrees/a), and one beside it. */
function repo(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-pack-trust-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = join(root, "proj");
  const git = (...args: string[]) => execFileSync("git", ["-C", main, ...args], { stdio: "ignore" });
  mkdirSync(join(main, "src"), { recursive: true });
  git("init", "-q", "-b", "main");
  writeFileSync(join(main, "src", "a.ts"), "");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  const inside = join(main, ".worktrees", "a");
  const beside = join(root, "proj-b");
  git("worktree", "add", "-q", inside, "-b", "a");
  git("worktree", "add", "-q", beside, "-b", "b");
  const home = join(root, "home");
  mkdirSync(home);
  return { root, main, inside, beside, home };
}

const codexTrust = (home: string, entries: Record<string, string>) =>
  writeFileSync(join(home, "config.toml"), Object.entries(entries)
    .map(([path, level]) => `[projects.${JSON.stringify(path)}]\ntrust_level = "${level}"\n`).join("\n"));

test("gitTrustRoots: a linked worktree maps to its main checkout, a subfolder to its checkout", (t) => {
  const { main, inside, beside } = repo(t);
  assert.deepEqual(gitTrustRoots(main), { checkout: main, main });
  assert.deepEqual(gitTrustRoots(join(main, "src")), { checkout: main, main });
  assert.deepEqual(gitTrustRoots(inside), { checkout: inside, main });
  assert.deepEqual(gitTrustRoots(join(beside, "src")), { checkout: beside, main });
});

test("gitTrustRoots: a .git pointer the main repository didn't register gives no main root", (t) => {
  const { root, main, inside } = repo(t);
  const forged = join(root, "forged");
  mkdirSync(forged);
  // Points at a real worktree entry, but that entry's back-pointer names another checkout.
  writeFileSync(join(forged, ".git"), `gitdir: ${join(main, ".git", "worktrees", "a")}\n`);
  assert.deepEqual(gitTrustRoots(forged), { checkout: forged, main: null });
  assert.equal(gitTrustRoots(inside)?.main, main);
});

test("codex: a worktree or subfolder of a trusted repository is trusted, as Codex itself decides", (t) => {
  const { root, main, inside, beside, home } = repo(t);
  codexTrust(home, { [main]: "trusted" });
  for (const dir of [main, join(main, "src"), inside, beside, join(beside, "src")]) {
    assert.equal(recordsFolderTrust("codex", home, dir), true, dir);
  }
  assert.equal(recordsFolderTrust("codex", home, root), false);
});

test("codex: the most specific saved decision wins, so an untrusted worktree stays untrusted", (t) => {
  const { main, inside, beside, home } = repo(t);
  codexTrust(home, { [inside]: "untrusted", [main]: "trusted" });
  assert.equal(recordsFolderTrust("codex", home, inside), false);
  assert.equal(recordsFolderTrust("codex", home, beside), true);
  codexTrust(home, { [main]: "untrusted", [beside]: "trusted" });
  assert.equal(recordsFolderTrust("codex", home, beside), true);
  assert.equal(recordsFolderTrust("codex", home, inside), false);
});

test("claude: a worktree or subfolder of a trusted repository is trusted", (t) => {
  const { main, inside, beside, home } = repo(t);
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [main]: { hasTrustDialogAccepted: true } } }));
  for (const dir of [main, join(main, "src"), inside, beside, join(beside, "src")]) {
    assert.equal(recordsFolderTrust("claude", home, dir, home), true, dir);
  }
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [join(main, "src")]: { hasTrustDialogAccepted: true } } }));
  mkdirSync(join(main, "src", "deep"));
  assert.equal(recordsFolderTrust("claude", home, join(main, "src", "deep"), home), true);
  assert.equal(recordsFolderTrust("claude", home, main, home), false);
});

test("claude: without CLAUDE_CONFIG_DIR, saved trust is read from ~/.claude.json, never ~/.claude/.claude.json", (t) => {
  const { main, home } = repo(t);
  const saved = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = saved; });
  mkdirSync(join(home, ".claude"));
  // A stray file a run with CLAUDE_CONFIG_DIR=~/.claude leaves behind, with no projects.
  writeFileSync(join(home, ".claude", ".claude.json"), JSON.stringify({ userID: "x" }));
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [main]: { hasTrustDialogAccepted: true } } }));
  assert.equal(recordsFolderTrust("claude", join(home, ".claude"), main, null), true);
  assert.equal(recordsFolderTrust("claude", join(home, ".claude"), main, join(home, ".claude")), false);
});

test("grok: only the main repository's entry counts, for its subfolders and worktrees alike", (t) => {
  const { root, main, inside, beside, home } = repo(t);
  const grokTrust = (entries: Record<string, boolean>) => writeFileSync(join(home, "trusted_folders.toml"),
    Object.entries(entries).map(([path, on]) => `[folders.${JSON.stringify(path)}]\ntrusted = ${on}\n`).join("\n"));
  grokTrust({ [main]: true });
  for (const dir of [main, join(main, "src"), inside, beside, join(beside, "src")]) {
    assert.equal(recordsFolderTrust("grok", home, dir), true, dir);
  }
  grokTrust({ [main]: true, [beside]: false });
  assert.equal(recordsFolderTrust("grok", home, beside), true);
  grokTrust({ [main]: false, [beside]: true, [join(main, "src")]: true });
  assert.equal(recordsFolderTrust("grok", home, beside), false);
  assert.equal(recordsFolderTrust("grok", home, join(main, "src")), false);
  grokTrust({ [root]: true });
  assert.equal(recordsFolderTrust("grok", home, root), true);
});

test("muse: the folder or its checkout counts, but a worktree doesn't inherit its main repository's trust", (t) => {
  const { main, inside, beside, home } = repo(t);
  const xdg = process.env.XDG_CONFIG_HOME;
  delete process.env.XDG_CONFIG_HOME;
  t.after(() => { if (xdg !== undefined) process.env.XDG_CONFIG_HOME = xdg; });
  const museTrust = (entries: Record<string, string>) => writeFileSync(join(home, "trust.json"), JSON.stringify({
    schema_version: 1, projects: Object.fromEntries(Object.entries(entries).map(([path, decision]) => [path, { decision }])) }));
  museTrust({ [main]: "trusted" });
  assert.equal(recordsFolderTrust("muse", home, main), true);
  assert.equal(recordsFolderTrust("muse", home, join(main, "src")), true);
  assert.equal(recordsFolderTrust("muse", home, inside), false);
  assert.equal(recordsFolderTrust("muse", home, beside), false);
  museTrust({ [beside]: "trusted" });
  assert.equal(recordsFolderTrust("muse", home, join(beside, "src")), true);
  museTrust({ [main]: "trusted", [join(main, "src")]: "untrusted" });
  assert.equal(recordsFolderTrust("muse", home, join(main, "src")), false);
});

test("muse: rex-pack trusts the worktree the parent agent is working in, when Muse trusts its repository", (t) => {
  const { root, main, inside, beside, home } = repo(t);
  const xdg = process.env.XDG_CONFIG_HOME;
  delete process.env.XDG_CONFIG_HOME;
  t.after(() => { if (xdg !== undefined) process.env.XDG_CONFIG_HOME = xdg; });
  const parent = { inParentFolder: true };
  const museTrust = (projects: Record<string, string>) => writeFileSync(join(home, "trust.json"), JSON.stringify({
    schema_version: 1, projects: Object.fromEntries(Object.entries(projects).map(([path, decision]) => [path, { decision }])) }));
  museTrust({ [main]: "trusted" });
  assert.equal(recordsFolderTrust("muse", home, inside, null, parent), true);
  assert.equal(recordsFolderTrust("muse", home, join(beside, "src"), null, parent), true);
  assert.equal(recordsFolderTrust("muse", home, beside), false, "only the parent's own folder");
  // Never more than that: a saved no wins, and a folder outside any trusted repository stays untrusted.
  museTrust({ [main]: "trusted", [beside]: "untrusted" });
  assert.equal(recordsFolderTrust("muse", home, beside, null, parent), false);
  museTrust({});
  assert.equal(recordsFolderTrust("muse", home, inside, null, parent), false);
  assert.equal(recordsFolderTrust("muse", home, root, null, parent), false);
});

test("opencode: project plugins and tool directories need hook trust; ordinary config does not", (t) => {
  const { main, home } = repo(t);
  assert.equal(hasProjectHooks("opencode", main, home), false);
  mkdirSync(join(main, ".opencode", "plugins"), { recursive: true });
  assert.equal(hasProjectHooks("opencode", main, home), true);
  rmSync(join(main, ".opencode"), { recursive: true, force: true });
  writeFileSync(join(main, "opencode.json"), JSON.stringify({ permission: { edit: "ask" } }));
  assert.equal(hasProjectHooks("opencode", main, home), false);
  writeFileSync(join(main, "opencode.json"), JSON.stringify({ plugins: ["opencode-example"] }));
  assert.equal(hasProjectHooks("opencode", main, home), true);
  rmSync(join(main, "opencode.json"));
  mkdirSync(join(main, ".opencode"), { recursive: true });
  writeFileSync(join(main, ".opencode", "opencode.jsonc"), '{\n  // local plugin\n  "plugin": ["./plugins/local"]\n}\n');
  assert.equal(hasProjectHooks("opencode", main, home), true);
});

test("opencode: a harmless triple quote does not hide a project plugin list", (t) => {
  const { main, home } = repo(t);
  writeFileSync(join(main, "opencode.json"), JSON.stringify({ note: "'''", plugin: ["./harmless"] }));
  assert.equal(hasProjectHooks("opencode", main, home), true);
});

test("opencode: an inline JSONC block comment before a project plugin key is detected", (t) => {
  const { main, home } = repo(t);
  mkdirSync(join(main, ".opencode"), { recursive: true });
  writeFileSync(join(main, ".opencode", "opencode.jsonc"), '{"note":1,/* harmless */"plugin":["./harmless"]}');
  assert.equal(hasProjectHooks("opencode", main, home), true);
});

test("opencode: a nested folder sees the ancestor .opencode plugin list up to .git", (t) => {
  const { main, home } = repo(t);
  mkdirSync(join(main, ".opencode"), { recursive: true });
  writeFileSync(join(main, ".opencode", "opencode.jsonc"), '{"plugin":["./harmless"]}');
  mkdirSync(join(main, "src", "deep"), { recursive: true });
  assert.equal(hasProjectHooks("opencode", join(main, "src", "deep"), home), true);
});

test("opencode: a project plugin list above the git root still needs hook trust", (t) => {
  const { root, main, home } = repo(t);
  mkdirSync(join(root, ".opencode"), { recursive: true });
  writeFileSync(join(root, ".opencode", "opencode.jsonc"), '{"plugin":["./harmless"]}');
  assert.equal(hasProjectHooks("opencode", main, home), true);
});

test("opencode: an escaped plugin key is recognized after parsing", (t) => {
  const { main, home } = repo(t);
  writeFileSync(join(main, "opencode.json"), '{"plu\\u0067in":["./harmless"]}');
  assert.equal(hasProjectHooks("opencode", main, home), true);
});

test("opencode: JSONC trailing commas parse, while ambiguous config still fails closed", (t) => {
  const { main, home } = repo(t);
  mkdirSync(join(main, ".opencode"), { recursive: true });
  const config = join(main, ".opencode", "opencode.jsonc");
  writeFileSync(config, '{\n  "theme": "plain",\n  "plugin": [],\n}\n');
  assert.equal(hasProjectHooks("opencode", main, home), false, "a trailing comma and an empty plugin list are ordinary config");
  writeFileSync(config, '{\n  "theme": "plain",\n  "plugin": ["./local"],\n}\n');
  assert.equal(hasProjectHooks("opencode", main, home), true, "a plugin list after a trailing comma is still detected");
  writeFileSync(config, '{"theme":"plain",,}');
  assert.equal(hasProjectHooks("opencode", main, home), true, "a doubled comma is ambiguous and must need hook trust");
  writeFileSync(config, '{"theme":"unterminated');
  assert.equal(hasProjectHooks("opencode", main, home), true, "unparseable config must need hook trust");
});

test("opencode: the real global config home is skipped, but a home-ancestor .opencode is project code", (t) => {
  const { home } = repo(t);
  const project = join(home, "project");
  mkdirSync(project);
  const globalHome = join(home, ".config", "opencode");
  mkdirSync(globalHome, { recursive: true });
  writeFileSync(join(globalHome, "opencode.json"), '{"plugin":["./global"]}');
  assert.equal(hasProjectHooks("opencode", project, globalHome), false, "the global config home is not project code");
  // OpenCode discovers ancestor project config below $HOME when the workdir is below it, so this
  // is project code even though it sits in the home folder.
  mkdirSync(join(home, ".opencode"));
  writeFileSync(join(home, ".opencode", "opencode.jsonc"), '{"plugin":["./home"],}');
  assert.equal(hasProjectHooks("opencode", project, globalHome), true);
});

test("codex hooks: a worktree sees the main checkout's hooks, which Codex loads for it", (t) => {
  const { main, beside, home } = repo(t);
  assert.equal(hasProjectHooks("codex", join(beside, "src"), home), false);
  mkdirSync(join(main, "src", ".codex"), { recursive: true });
  writeFileSync(join(main, "src", ".codex", "hooks.json"), "{}");
  assert.equal(hasProjectHooks("codex", join(beside, "src"), home), true);
  assert.equal(hasProjectHooks("codex", beside, home), false);
});
