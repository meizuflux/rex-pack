import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import type { HostSpec } from "./host/protocol.ts";

function optionalFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function jsonFile(path: string): Record<string, unknown> | undefined {
  const data = optionalFile(path);
  return data === undefined ? undefined : z.record(z.string(), z.unknown()).parse(JSON.parse(data));
}

/** A small git metadata file (.git, gitdir, commondir), never one behind a symlink. */
function gitFile(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 64 * 1024) return undefined;
  return readFileSync(path, "utf8").trim();
}

function gitdirPointer(dotGit: string): string | undefined {
  const target = gitFile(dotGit)?.match(/^gitdir:\s*(.+)$/)?.[1]?.trim();
  return target ? resolve(dirname(dotGit), target) : undefined;
}

/**
 * The checkout holding dir, and the main repository's root when that checkout is a linked
 * worktree, found the way Codex and Claude find them for trust. Every link between the worktree
 * and its main repository must point back the other way; anything off gives no main root.
 */
export function gitTrustRoots(dir: string): { checkout: string; main: string | null } | null {
  try {
    let checkout = dir;
    for (;;) {
      const dotGit = lstatSync(join(checkout, ".git"), { throwIfNoEntry: false });
      // A .git folder without HEAD isn't a repository; keep looking above it.
      if (dotGit && (!dotGit.isDirectory() || lstatSync(join(checkout, ".git", "HEAD"), { throwIfNoEntry: false }))) break;
      if (checkout === dirname(checkout)) return null;
      checkout = dirname(checkout);
    }
    const dotGit = join(checkout, ".git");
    if (lstatSync(dotGit).isDirectory()) return { checkout, main: checkout };
    const gitDir = gitdirPointer(dotGit);
    if (!gitDir || !lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory()) return { checkout, main: null };
    const realGitDir = realpathSync(gitDir);
    if (basename(dirname(realGitDir)) !== "worktrees") return { checkout, main: null };
    const commonDir = dirname(dirname(realGitDir));
    const registered = gitFile(join(realGitDir, "gitdir"));
    const common = gitFile(join(realGitDir, "commondir"));
    if (!registered || !common) return { checkout, main: null };
    const registeredDotGit = resolve(realGitDir, registered);
    if (basename(registeredDotGit) !== ".git" || realpathSync(dirname(registeredDotGit)) !== realpathSync(checkout)
      || realpathSync(resolve(realGitDir, common)) !== commonDir) return { checkout, main: null };
    // The main checkout must own that common folder, through its .git folder or a gitdir pointer.
    const main = dirname(dirname(dirname(gitDir)));
    const mainDotGit = join(main, ".git");
    const mainGitDir = lstatSync(mainDotGit, { throwIfNoEntry: false })?.isDirectory() ? mainDotGit : gitdirPointer(mainDotGit);
    return { checkout, main: mainGitDir && realpathSync(mainGitDir) === commonDir ? main : null };
  } catch {
    return null;
  }
}

/** workdir and each folder above it, up to and including root. */
function upTo(workdir: string, root: string): string[] {
  const rel = relative(root, workdir);
  if (rel.startsWith("..") || isAbsolute(rel)) return [workdir];
  const dirs = [workdir];
  for (let dir = workdir; dir !== root; dir = dirname(dir)) dirs.push(dirname(dir));
  return dirs;
}

/**
 * The folders whose saved trust applies to workdir, most specific first, matching each CLI's own
 * lookup (checked against their source or a live probe of the CLI):
 * - codex: the folder, its checkout, then the main repository of a linked worktree.
 * - claude: the folder and each folder above it up to its checkout, then the main repository.
 * - grok: only the main repository's root (the folder itself outside a repository); entries for
 *   a worktree or a subfolder are ignored.
 * - muse: the folder, then its checkout. A worktree doesn't inherit its main repository's trust,
 *   except (rex-pack's own rule) the worktree the parent agent is working in.
 */
function trustKeys(provider: HostSpec["provider"], workdir: string, inParentFolder: boolean): string[] {
  const roots = gitTrustRoots(workdir);
  const keys =
    provider === "grok" ? [roots ? roots.main ?? roots.checkout : workdir]
    // Muse alone doesn't extend a repository's trust to its worktrees. rex-pack does, for the
    // worktree the parent agent is working in, since the user already has an agent working there.
    : provider === "muse" ? [workdir, ...(roots ? [roots.checkout] : []), ...(inParentFolder && roots?.main ? [roots.main] : [])]
    : provider === "claude" ? [...(roots ? upTo(workdir, roots.checkout) : [workdir]), ...(roots?.main ? [roots.main] : [])]
    : [workdir, ...(roots ? [roots.checkout] : []), ...(roots?.main ? [roots.main] : [])];
  return [...new Set(keys)];
}

/** Saved trust in a CLI's TOML: folder to trusted or not, for entries written by the CLI. */
function tomlTrust(config: string, grok: boolean): Map<string, boolean> {
  const saved = new Map<string, boolean>();
  if (/"{3}|'{3}/.test(config)) return saved;
  let project: string | undefined;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      const section = /^\[\s*(projects|folders)\s*\.\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*\]\s*(?:#.*)?$/.exec(line);
      const key = section?.[1] === (grok ? "folders" : "projects") ? section?.[2] : undefined;
      project = key && (key.startsWith("'") ? key.slice(1, -1) : JSON.parse(key));
      continue;
    }
    if (!project) continue;
    const value = grok
      ? /^trusted\s*=\s*(true|false)\s*(?:#.*)?$/.exec(line)?.[1]
      : /^trust_level\s*=\s*(?:"(\w+)"|'(\w+)')\s*(?:#.*)?$/.exec(line)?.slice(1).find(Boolean);
    if (value !== undefined && !saved.has(project)) saved.set(project, value === "true" || value === "trusted");
  }
  return saved;
}

/** The first saved decision among keys, most specific first: whether it trusts the folder. */
function firstDecision(keys: string[], saved: Map<string, boolean>): boolean {
  const key = keys.find((k) => saved.has(k));
  return key !== undefined && saved.get(key) === true;
}

/**
 * Whether the worker's CLI has saved trust for workdir. configDirEnv is the CLI's config variable
 * as the worker will see it: Claude keeps its state in $CLAUDE_CONFIG_DIR/.claude.json when that
 * is set, and in ~/.claude.json (not ~/.claude/.claude.json) when it isn't.
 */
export function recordsFolderTrust(
  provider: HostSpec["provider"], configHome: string, workdir: string, configDirEnv: string | null = null,
  { inParentFolder = false }: { inParentFolder?: boolean } = {},
): boolean {
  try {
    const keys = trustKeys(provider, workdir, inParentFolder);
    if (provider === "claude") {
      const state = jsonFile(configDirEnv ? join(configDirEnv, ".claude.json") : join(homedir(), ".claude.json"));
      const projects = state?.projects as Record<string, { hasTrustDialogAccepted?: boolean }> | undefined;
      // Claude takes any accepted entry along the way; it has no saved "untrusted".
      return keys.some((key) => projects?.[key]?.hasTrustDialogAccepted === true);
    }
    if (provider === "muse") {
      const directory = process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "muse") : configHome;
      const projects = jsonFile(join(directory, "trust.json"))?.projects as Record<string, { decision?: string }> | undefined;
      const saved = new Map(Object.entries(projects ?? {}).filter(([, p]) => typeof p?.decision === "string")
        .map(([path, p]) => [path, p.decision === "trusted"] as const));
      return firstDecision(keys, saved);
    }

    // Recognize trust entries written by the CLI. Other spellings require explicit trust.
    const grok = provider === "grok";
    const config = optionalFile(join(configHome, grok ? "trusted_folders.toml" : "config.toml"));
    return !!config && firstDecision(keys, tomlTrust(config, grok));
  } catch {
    // Missing or unreadable trust evidence requires explicit consent.
  }
  return false;
}

function hasClaudeHooks(directory: string): boolean {
  return ["settings.json", "settings.local.json"].some((name) => {
    const hooks = jsonFile(join(directory, name))?.hooks;
    return hooks !== undefined && (typeof hooks !== "object" || hooks === null || Object.keys(hooks).length > 0);
  });
}

/** Remove JSONC comments without touching quoted strings, so a comment cannot hide a key. */
function withoutJsoncComments(text: string): string {
  let out = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      out += ch;
      if (ch === "\\") {
        const next = text[++i];
        if (next !== undefined) out += next;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      out += " ";
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Drop JSONC trailing commas outside strings. Only a comma after a value, before `}` or `]`, is
 * removed; a leading, doubled, or otherwise ambiguous comma is left for JSON.parse to reject, so
 * malformed config still fails closed.
 */
function withoutJsoncTrailingCommas(text: string): string {
  let out = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      out += ch;
      if (ch === "\\") {
        const next = text[++i];
        if (next !== undefined) out += next;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let next = i + 1;
      while (next < text.length && /\s/.test(text[next]!)) next++;
      if (text[next] === "}" || text[next] === "]") {
        let previous = out.length - 1;
        while (previous >= 0 && /\s/.test(out[previous]!)) previous--;
        const before = out[previous];
        if (before !== undefined && before !== "{" && before !== "[" && before !== "," && before !== ":") {
          continue;
        }
      }
    }
    out += ch;
  }
  return out;
}

/** Parse OpenCode's JSONC after comments and trailing commas, or undefined when it is not clear. */
function parseJsonc(text: string): unknown {
  try {
    return JSON.parse(withoutJsoncTrailingCommas(withoutJsoncComments(text)));
  } catch {
    return undefined;
  }
}

/** Whether two config paths name the same folder, following a symlinked config home. */
function sameDirectory(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

/** Whether a parsed OpenCode value (or any nested value) configures a plugin. */
function jsonConfiguresPlugins(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(jsonConfiguresPlugins);
  if (value === null || typeof value !== "object") return false;
  for (const [key, entry] of Object.entries(value)) {
    if (key === "plugin" || key === "plugins") {
      // An explicitly empty list configures nothing; anything else may load code.
      const empty = entry === null
        || (Array.isArray(entry) && entry.length === 0)
        || (typeof entry === "object" && !Array.isArray(entry) && Object.keys(entry).length === 0);
      if (!empty) return true;
    }
    if (jsonConfiguresPlugins(entry)) return true;
  }
  return false;
}

/** A config file that loads project plugins: OpenCode's code-bearing project settings. */
function opencodeConfigLoadsPlugins(directory: string, globalConfigHome: string): boolean {
  for (const base of [directory, join(directory, ".opencode")]) {
    // Only the real global config home is out of scope. The same .opencode folder below $HOME is
    // an ancestor project config that OpenCode loads, so it still needs hook trust.
    if (sameDirectory(base, globalConfigHome)) continue;
    for (const name of ["opencode.json", "opencode.jsonc"]) {
      const config = optionalFile(join(base, name));
      if (config === undefined) continue;
      // OpenCode reads JSONC, so parse comments and trailing commas out rather than matching raw
      // source: an escaped key like "plu\u0067in" still counts, and an unparseable or ambiguous
      // config is treated as potentially executable rather than silently trusted.
      const parsed = parseJsonc(config);
      if (parsed === undefined) return true;
      if (jsonConfiguresPlugins(parsed)) return true;
    }
  }
  return false;
}

export function hasProjectHooks(provider: HostSpec["provider"], workdir: string, configHome: string): boolean {
  try {
    if (provider === "claude") return hasClaudeHooks(join(workdir, ".claude"));
    const roots = provider === "codex" ? gitTrustRoots(workdir) : null;
    // Codex can discover a project root above the nearest .git through custom markers.
    // Check every possible project layer before starting the provider.
    for (let layer = workdir; ; layer = dirname(layer)) {
      if (provider === "opencode") {
        // OpenCode loads project plugins that run as code, from .opencode/plugins/ and from the
        // plugin lists in project config files. Its ordinary project config is not a hook.
        const directory = join(layer, ".opencode");
        if (!sameDirectory(directory, configHome) && ["plugins", "plugin", "tool", "tools"].some((name) =>
          lstatSync(join(directory, name), { throwIfNoEntry: false }))) return true;
        if (opencodeConfigLoadsPlugins(layer, configHome)) return true;
        // OpenCode discovers project config in every ancestor up to the filesystem root, including
        // folders below $HOME, so keep walking rather than stopping at the nearest .git or home.
        // The real global config home is excluded above; everything else is project code.
        if (layer === dirname(layer)) return false;
        continue;
      }
      if (provider === "grok" || provider === "muse") {
        const directory = join(layer, provider === "grok" ? ".grok" : ".muse");
        const entries = provider === "grok" ? ["hooks", "plugins"] : ["hooks.json", "hooks", "plugins"];
        if (directory !== configHome && entries.some((name) =>
          lstatSync(join(directory, name), { throwIfNoEntry: false }))) return true;
        if (join(layer, ".claude") !== join(homedir(), ".claude") && hasClaudeHooks(join(layer, ".claude"))) return true;
        if (layer === dirname(layer) || lstatSync(join(layer, ".git"), { throwIfNoEntry: false })) return false;
        continue;
      }
      // In a linked worktree, Codex reads hooks from the main checkout's matching folder.
      const inCheckout = roots?.main && roots.main !== roots.checkout ? relative(roots.checkout, layer) : undefined;
      const mirror = inCheckout !== undefined && !inCheckout.startsWith("..") ? [join(roots!.main!, inCheckout, ".codex")] : [];
      for (const directory of [join(layer, ".codex"), ...mirror]) {
        if (directory === configHome) continue;
        if (lstatSync(join(directory, "hooks.json"), { throwIfNoEntry: false })) return true;
        const config = optionalFile(join(directory, "config.toml")) ?? "";
        if (/^\s*(?:\[\[?\s*(?:hooks|["']hooks["'])(?:\s*\.|\s*\])|(?:hooks|["']hooks["'])\s*[.=])/m
          .test(config)) return true;
      }
      if (layer === dirname(layer)) return false;
    }
  } catch {
    // Unreadable settings cannot establish that the directory has no hooks.
    return true;
  }
}
