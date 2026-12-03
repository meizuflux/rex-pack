// Host runners for `rex-pack update`: the on-host POSIX probe and release-archive scripts, a local
// runner (supervised children), a Rex remote runner (`rex -S HOST new ... --keep-open`), and the safe
// Rex server restart protocol. Nothing here decides what to update; targets.ts does that from the
// inventory these runners return.
//
// Privacy: the probe classifies `ps` output on the host it runs on and only ever prints per-target
// counts, so raw command lines (which can hold tokens) never reach Rex scrollback, JSON, or logs.

import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stateRoot } from "../jobs.ts";
import { Store } from "../store.ts";
import { spawnSupervised, type SupervisedChild } from "../usage/cli-sources.ts";
import {
  isBuiltinCliTarget, parseVersion, redactSecrets, rexReleaseManifestUrl, REX_SERVER_TARGET,
  type BuiltinCliTarget, type CliProbeInfo, type ExecAction, type ExecResult, type HostInventory,
  type RexExec, type RexServerProbeInfo, type RexServiceManager, type TargetId, type TargetSpec,
} from "./types.ts";

// ---------------------------------------------------------------------------------------------------
// Public contracts

export interface RexStatusInfo {
  /** The server's process ID on its own host, when it reports one. */
  pid?: number | null;
  hostId: string | null;
  instanceId: string | null;
  rexVersion: string | null;
  sessionCount: number | null;
  endpoint: string | null;
}

export interface RexRestartResult {
  /**
   * restarted: a new server instance with the expected version answered on the pinned host.
   * skipped_active_sessions: `server stop --if-idle` refused because something was using the server.
   * restart_pending: the binary on disk is updated but the running server was not restarted.
   * failed: the restart was attempted and could not be verified.
   */
  status: "restarted" | "skipped_active_sessions" | "restart_pending" | "failed";
  note: string | null;
  instanceId: string | null;
  rexVersion: string | null;
}

export interface RestartOptions {
  serviceManager: RexServiceManager;
  expectedHostId: string | null;
  /** Parsed version the restarted server must report, or null to accept any new instance. */
  expectedVersion: string | null;
  /** Must be the running instance's ID: without it a "new" instance cannot be told from the old one. */
  previousInstanceId: string | null;
  forceActiveSessions: boolean;
  /**
   * The probe verified that the loaded service owns the running PID and will start it again
   * (`RexServerProbeInfo.serviceVerified`). Anything but true leaves the server running and reports
   * restart_pending, so an unmanaged server is never stopped.
   */
  serviceVerified?: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface ActiveRexSessions {
  /** Sessions other than the exact excluded IDs (which must belong to this run). */
  count: number | null;
  unknown: boolean;
  sessionIds: string[];
}

export interface HostRunner {
  /** Inspect every target on the host in one probe run. Never throws; failures land in probeError. */
  probeHost(targets: TargetSpec[], signal?: AbortSignal): Promise<HostInventory>;
  /** Lightweight re-check of one target right before mutating it. */
  preflightTarget(target: TargetSpec, signal?: AbortSignal): Promise<CliProbeInfo | RexServerProbeInfo>;
  execAction(action: ExecAction, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<ExecResult>;
  /**
   * Parsed version of a target as installed now. For a mise tool, `mise which` is resolved again
   * first, because `mise upgrade` can remove the versioned path the probe saw.
   */
  readTargetVersion(target: TargetSpec, opts?: ReadVersionOptions): Promise<string | null>;
  /** `timeoutMs` (at most 15 s) lets a caller keep the status check inside its own deadline. */
  queryRexStatus(signal?: AbortSignal, timeoutMs?: number): Promise<RexStatusInfo | null>;
  queryActiveRexSessions(excludeSessionIds: string[], signal?: AbortSignal): Promise<ActiveRexSessions>;
  restartRexServer(opts: RestartOptions): Promise<RexRestartResult>;
  /**
   * Re-check a CLI target (installed, same executable and npm prefix, not in use, no Pi override)
   * and run the update in the same on-host process, so nothing can change between the last check and
   * the mutation. The action does not run when the guard refuses.
   */
  execTargetGuarded?(
    target: TargetSpec, action: ExecAction, guard: TargetGuard, opts: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<GuardedExecResult>;
}

/** What the on-host guard compares against before running an update. Empty fields are not checked. */
export interface TargetGuard {
  /** `CliProbeInfo.realPath` from the plan. */
  expectedRealPath?: string | null;
  /** `CliProbeInfo.resolvedExecutable` from the plan. */
  expectedExecutable?: string | null;
  /** `CliProbeInfo.npmPrefix` from the plan. */
  expectedNpmPrefix?: string | null;
  /** Skip the in-use process and active-job checks (`--force`). */
  ignoreInUse?: boolean;
}

export interface GuardedExecResult extends ExecResult {
  /** true: the guard passed and the action ran. false: refused, nothing ran. null: no verdict came back. */
  guardPassed: boolean | null;
  guardReason: string | null;
  cleanupWarning?: string;
}

export interface ReadVersionOptions {
  miseTool?: string | null;
  binaryPath?: string | null;
  /**
   * Rex server: the stable PATH or prefix link (`RexServerProbeInfo.stableLinkPath`). Preferred over
   * `binaryPath`, which for Homebrew is the old version-specific keg after `brew upgrade`.
   */
  stableLinkPath?: string | null;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** ExecResult from a remote run, plus a warning when the temporary Rex session may still exist. */
export interface RemoteExecResult extends ExecResult {
  cleanupWarning?: string;
}

/** Environment every update child gets, so nothing waits on a prompt or auto-updates itself. */
export const NONINTERACTIVE_ENV: Readonly<Record<string, string>> = {
  CI: "1",
  NONINTERACTIVE: "1",
  HOMEBREW_NO_AUTO_UPDATE: "1",
  GIT_TERMINAL_PROMPT: "0",
  DEBIAN_FRONTEND: "noninteractive",
  MISE_YES: "1",
  MUSE_LOGIN: "0",
};

/** Label prefix of every temporary Rex session `rex-pack update` creates. */
export const UPDATE_SESSION_PREFIX = "rex-pack-update-";

const DEFAULT_PROBE_TIMEOUT_MS = 120_000;
const DEFAULT_VERSION_TIMEOUT_MS = 30_000;
const CLEANUP_BUDGET_MS = 5_000;
/**
 * After an ambiguous create, an empty session listing clears the nonce only when it was requested
 * at most this long before the end of the cleanup budget (the closing observation).
 */
const CLOSING_LIST_FRESH_MS = 1_500;
const OUTPUT_TAIL_BYTES = 256 * 1024;
const ACTIVE_JOB_STATUSES = ["launching", "running", "blocked", "waiting"] as const;

// ---------------------------------------------------------------------------------------------------
// Scripts

/**
 * Template tag for shell scripts: keeps backslashes as written, and turns `$\{` into `${` so
 * parameter expansions can be written without clashing with template interpolation.
 */
function sh(strings: TemplateStringsArray, ...values: Array<string | number>): string {
  let out = strings.raw[0]!;
  for (let i = 0; i < values.length; i++) out += String(values[i]) + strings.raw[i + 1]!;
  return out.replaceAll("$\\{", "${").replace(/^\n/, "");
}

/** awk helper: JSON-escape a string without gsub (replacement-string rules differ between awks). */
const AWK_ESC = sh`function esc(s,   i, c, o) { o = ""; for (i = 1; i <= length(s); i++) { c = substr(s, i, 1); if (c == "\\") o = o "\\\\"; else if (c == "\"") o = o "\\\""; else if (c == "\t") o = o "\\t"; else if (c == "\r") o = o "\\r"; else o = o c } return o }`;

const SH_COMMON = sh`
esc_fn='${AWK_ESC}'
b64() {
  if command -v base64 >/dev/null 2>&1; then base64 <"$1"
  elif command -v openssl >/dev/null 2>&1; then openssl base64 <"$1"
  else echo "rex-pack update: base64 is required" >&2; exit 4
  fi
}
frame() {
  printf '\n__RP_UPD_BEGIN_%s__\n' "$1"
  b64 "$2"
  printf '\n__RP_UPD_END_%s__\n' "$1"
}
# redact: stdin to stdout with common credential shapes masked, on this host, before anything is
# framed into Rex scrollback (bearer and basic auth, Cookie and Set-Cookie headers, sk-/gh*_/JWT
# tokens, URL userinfo, the query and fragment of http, https, and ssh URLs in any letter case
# (signed download links),
# and token=, secret=, password=, api_key= style assignments or flags). Lines
# inside a nested rex-pack frame are base64 of output that was already sanitized on this host, so
# they pass as is.
redact() {
  LC_ALL=C sed -E \
    -e '/^__RP_UPD_BEGIN_[A-Za-z0-9]+__$/,/^__RP_UPD_END_[A-Za-z0-9]+__$/b' \
    -e 's#([Cc][Oo][Oo][Kk][Ii][Ee]["]?[[:space:]]*:[[:space:]]*).*$#\1***#' \
    -e 's#([Aa]uthorization["]?[[:space:]]*[:=][[:space:]]*["]?)(([Bb]earer|[Bb]asic|[Tt]oken)[[:space:]]+)?[^[:space:]"]+#\1\2***#g' \
    -e 's#([Bb]earer[[:space:]]+)[A-Za-z0-9._~+/=-]+#\1***#g' \
    -e 's#sk-[A-Za-z0-9_-]{6,}#sk-***#g' \
    -e 's#(gh[pousr]_)[A-Za-z0-9]{8,}#\1***#g' \
    -e 's#github_pat_[A-Za-z0-9_]{8,}#github_pat_***#g' \
    -e 's#eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{2,}(\.[A-Za-z0-9_-]*)?#eyJ***#g' \
    -e 's#([A-Za-z][A-Za-z0-9+.-]*://)[^/@[:space:]:"]+:[^/@[:space:]"]+@#\1***:***@#g' \
    -e 's#([Hh][Tt][Tt][Pp][Ss]?://)[^/@[:space:]]+@#\1#g' \
    -e 's|([Hh][Tt][Tt][Pp][Ss]?://[^[:space:]'\''"<>?#]*)[?#][^[:space:]'\''"<>]*|\1|g' \
    -e 's|([Ss][Ss][Hh]://[^[:space:]'\''"<>?#]*)[?#][^[:space:]'\''"<>]*|\1|g' \
    -e 's#(--?[A-Za-z0-9-]*([Tt][Oo][Kk][Ee][Nn]|[Ss][Ee][Cc][Rr][Ee][Tt]|[Pp][Aa][Ss][Ss][Ww][Oo]?[Rr]?[Dd]|[Aa][Pp][Ii]-?[Kk][Ee][Yy])[[:space:]]+)[^-[:space:]][^[:space:]]*#\1***#g' \
    -e 's#([A-Za-z0-9_.-]*([Tt][Oo][Kk][Ee][Nn]|[Ss][Ee][Cc][Rr][Ee][Tt]|[Pp][Aa][Ss][Ss][Ww][Oo]?[Rr]?[Dd]|[Aa][Pp][Ii][_-]?[Kk][Ee][Yy])[A-Za-z0-9_.-]*["]?[[:space:]]*[=:][[:space:]]*["]?)[^[:space:]"&,;*][^[:space:]"&,;]*#\1***#g'
}
`;

/**
 * python3 reader for Pi's settings.json: prints `set:KEY` for the first of selfUpdateCommand or
 * npmCommand that is set (either can make Pi run a program of the user's choosing), else unset or
 * unreadable.
 */
const PI_SETTINGS_PY = sh`
import json, sys
try:
    with open(sys.argv[1], encoding="utf-8") as f:
        d = json.load(f)
except Exception:
    print("unreadable")
    sys.exit(0)
if not isinstance(d, dict):
    print("unreadable")
    sys.exit(0)
for k in ("selfUpdateCommand", "npmCommand"):
    v = d.get(k)
    if not (v is None or v == ""):
        print("set:" + k)
        sys.exit(0)
print("unset")
`;

/** node reader for Pi's settings.json (same output as the python3 one). */
const PI_SETTINGS_JS = sh`
let d;
try { d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); } catch { console.log("unreadable"); process.exit(0); }
if (d === null || typeof d !== "object" || Array.isArray(d)) { console.log("unreadable"); process.exit(0); }
let out = "unset";
for (const k of ["selfUpdateCommand", "npmCommand"]) {
  const v = d[k];
  if (!(v === undefined || v === null || v === "")) { out = "set:" + k; break; }
}
console.log(out);
`;

/** Read-only python3 fallback for the jobs database when sqlite3 is missing: PROVIDER<TAB>WORKER rows. */
const JOBS_PY = sh`
import sqlite3, sys
from urllib.request import pathname2url
c = sqlite3.connect("file:" + pathname2url(sys.argv[1]) + "?mode=ro", uri=True, timeout=3)
cols = {r[1] for r in c.execute("PRAGMA table_info(jobs)")}
if "status" not in cols or "provider" not in cols:
    sys.exit(3)
w = "worker_name" if "worker_name" in cols else "NULL"
rows = c.execute("SELECT provider, " + w + " FROM jobs WHERE status IN (?, ?, ?, ?)", ("launching", "running", "blocked", "waiting"))
for p, n in rows:
    print(str(p or "") + "\t" + str(n or ""))
`;

/**
 * Read-only Node fallback for the jobs database (node:sqlite), used only when the coordinator names
 * its own Node (RP_NODE_EXE) and the host has neither sqlite3 nor python3: PROVIDER<TAB>WORKER rows.
 */
const JOBS_JS = sh`
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1], { readOnly: true, timeout: 3000 });
const cols = new Set(db.prepare("PRAGMA table_info(jobs)").all().map((c) => String(c.name)));
if (!cols.has("status") || !cols.has("provider")) process.exit(3);
const w = cols.has("worker_name") ? "worker_name" : "NULL";
const rows = db.prepare("SELECT provider AS p, " + w + " AS n FROM jobs WHERE status IN (?, ?, ?, ?)").all("launching", "running", "blocked", "waiting");
let out = "";
for (const r of rows) out += String(r.p ?? "") + "\t" + String(r.n ?? "") + "\n";
process.stdout.write(out);
db.close();
`;

const PROBE_SCRIPT = SH_COMMON + sh`
# rex-pack update probe. Arguments: NONCE FLAGS, then groups of five: ID KIND CLI COMMAND CUSTOM.
# FLAGS: 0 or 1 (legacy: 1 = check the jobs database), or letters: d = check the jobs database,
# o = check the jobs database only if this host has a reader (the caller already checked it),
# l = this is the coordinator's own machine, s = service-only (the Rex server's status and its
# supervisor, nothing else; no targets), g = guard mode: EXPECT_REAL EXPECT_EXE
# EXPECT_NPM_PREFIX JOB_NAMES UPDATER, one target group, then the update command. Guard mode first
# resolves the target, its npm package, and its settings (the potentially slow lookups), then takes
# the process and job snapshots, then makes only short file, prefix, and executable checks, and
# only if all of it still holds execs the command in this same process, so no slow command runs
# between the last process and job check and the update. RP_JOBS_DB, when set, names the jobs database;
# RP_NODE_EXE, when set, names a Node with node:sqlite to read it when sqlite3 and python3 are missing.
# Read-only otherwise: never runs a mise shim, never runs a custom wrapper, never prints raw ps lines.
nonce=$1
flags=$2
shift 2
case "$nonce" in ''|*[!A-Za-z0-9]*) echo "rex-pack update probe: bad nonce" >&2; exit 2 ;; esac
dbcheck=0; dbopt=0; guard=0; svconly=0; force=0
case "$flags" in
  1) dbcheck=1 ;;
  0) ;;
  *)
    case "$flags" in *d*) dbcheck=1 ;; esac
    case "$flags" in *o*) dbcheck=1; dbopt=1 ;; esac
    case "$flags" in *g*) guard=1 ;; esac
    case "$flags" in *s*) svconly=1 ;; esac
    case "$flags" in *f*) force=1 ;; esac
    ;;
esac
# Every check here must only ever see this machine's own Rex server, local or remote: an inherited
# REX_SERVER could name another machine's server.
unset REX_SERVER
jobs_db_override=$\{RP_JOBS_DB:-}
unset RP_JOBS_DB
node_reader=$\{RP_NODE_EXE:-}
unset RP_NODE_EXE
g_real=""; g_exe=""; g_npm=""; g_names=""; g_wnames=""; g_provs=""; g_cli=""; g_custom=""; g_updater=""
if [ "$guard" = 1 ]; then
  if [ $# -lt 10 ]; then echo "rex-pack update guard: missing arguments" >&2; exit 2; fi
  g_real=$1; g_exe=$2; g_npm=$3; g_names=$4; g_updater=$5
  shift 5
  # Worker names, then "|", then extra providers folded into this target (a shared installation).
  case "$g_names" in *'|'*) g_wnames=$\{g_names%%"|"*}; g_provs=$\{g_names#*"|"} ;; *) g_wnames=$g_names; g_provs="" ;; esac
fi
unset MUSE_LAUNCHER_INSTALL
MUSE_NO_AUTO_UPDATE=1 MUSE_LOGIN=0 MISE_AUTO_INSTALL=0 CI=1 NONINTERACTIVE=1 HOMEBREW_NO_AUTO_UPDATE=1
GIT_TERMINAL_PROMPT=0 DEBIAN_FRONTEND=noninteractive
export MUSE_NO_AUTO_UPDATE MUSE_LOGIN MISE_AUTO_INSTALL CI NONINTERACTIVE HOMEBREW_NO_AUTO_UPDATE GIT_TERMINAL_PROMPT DEBIAN_FRONTEND
self=$$
work=$(mktemp -d 2>/dev/null || mktemp -d -t rpupd 2>/dev/null) || work=""
if [ -z "$work" ] || [ ! -d "$work" ]; then echo "rex-pack update probe: could not create a temp dir" >&2; exit 3; fi
trap 'rm -rf "$work"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
esc_char=$(printf '\033')
pi_py='${PI_SETTINGS_PY}'
pi_js='${PI_SETTINGS_JS}'
jobs_py='${JOBS_PY}'
jobs_js='${JOBS_JS}'

js() {
  if [ -z "$1" ]; then printf 'null'; return 0; fi
  printf '%s' "$1" | LC_ALL=C tr -d '\000-\010\013\014\016-\037\177' | LC_ALL=C awk "$esc_fn"'
    BEGIN { ORS = ""; printf "\"" } { if (NR > 1) printf "\\n"; printf "%s", esc($0) } END { printf "\"" }'
}
jn() { case "$1" in ''|*[!0-9]*) printf 'null' ;; *) printf '%s' "$1" ;; esac; }

# bounded SECS OUT CMD...: stdin from /dev/null, stdout to OUT, stderr to OUT.err, killed after SECS.
bounded() {
  b_secs=$1; b_out=$2; shift 2
  "$@" </dev/null >"$b_out" 2>"$b_out.err" &
  b_pid=$!
  ( sleep "$b_secs"; kill -TERM "$b_pid" 2>/dev/null; sleep 2; kill -KILL "$b_pid" 2>/dev/null ) </dev/null >/dev/null 2>&1 &
  b_dog=$!
  wait "$b_pid"
  b_rc=$?
  kill "$b_dog" 2>/dev/null
  return "$b_rc"
}

# version_of CLI FILE: only the version token from the first stdout line that has CLI's own version
# shape: an optional CLI name, the version, and the CLI's known suffix (so a warning line before the
# version is skipped, and a diagnostic that merely contains digits never passes). Stderr is never used.
version_of() {
  sed "s/$esc_char\[[0-9;?]*[A-Za-z]//g" "$2" 2>/dev/null | LC_ALL=C tr -d '\000-\010\013\014\016-\037\177' \
    | LC_ALL=C awk -v cli="$1" '
      BEGIN {
        core = "v?[0-9]+\\.[0-9]+(\\.[0-9]+)?(-[0-9A-Za-z]+(\\.[0-9A-Za-z]+)*)?(\\+[0-9A-Za-z.-]+)?"
        suf = ""
        if (cli == "claude") { pre = "^(claude([- ]code)?[ \t]+)?"; suf = "([ \t]+\\(claude code\\))?" }
        else if (cli == "codex") pre = "^(codex(-cli)?[ \t]+)?"
        else if (cli == "agy") pre = "^((agy|antigravity(-cli)?)[ \t]+)?"
        else if (cli == "pi") pre = "^(pi(-coding-agent)?[ \t]+)?"
        else if (cli == "grok") { pre = "^(grok(-cli)?[ \t]+)?"; suf = "([ \t]+\\([0-9a-z._-]+\\))?([ \t]+\\[[0-9a-z._-]+\\])?" }
        else if (cli == "muse") pre = "^(muse([ \t]+code)?[ \t]+)?"
        else if (cli == "rex") pre = "^(rex([ \t]+version)?[ \t]+)?"
        else pre = "^"
      }
      {
        line = $0; sub(/^[ \t]+/, "", line); sub(/[ \t\r]+$/, "", line)
        if (line == "") next
        low = tolower(line)
        if (cli == "muse" && low ~ ("^(muse([ \t]+code)?[ \t]+)?v?[0-9]+\\.[0-9]+\\.[0-9]+[ \t]*\\([ \t]*[0-9]+\\.[0-9]+\\.[0-9]+-[0-9a-z.-]+[ \t]*\\)$")) {
          outer = line; sub(/[ \t]*\(.*$/, "", outer); sub(/^.*[ \t]/, "", outer); sub(/^[vV]/, "", outer)
          inner = line; sub(/^[^(]*\([ \t]*/, "", inner); sub(/[ \t]*\)$/, "", inner)
          if (index(inner, outer "-") == 1) { print substr(inner, 1, 100); exit }
        }
        rest = low; sub(pre, "", rest)
        if (rest !~ ("^" core suf "$")) next
        tok = substr(line, length(low) - length(rest) + 1)
        if (!match(tok, ("^" core))) next
        tok = substr(tok, RSTART, RLENGTH); sub(/^[vV]/, "", tok)
        print substr(tok, 1, 100); exit
      }'
}

rp() {
  if command -v realpath >/dev/null 2>&1 && realpath "$1" 2>/dev/null; then return 0; fi
  if readlink -f "$1" 2>/dev/null; then return 0; fi
  printf '%s\n' "$1"
}

# is_shim PATH REALPATH: either path is a version-manager shim (mise, rtx, asdf) or mise itself.
is_shim() {
  for s_p in "$1" "$2"; do
    case "$s_p" in */mise/shims/*|*/mise/command-wrappers/*|*/rtx/shims/*|*/asdf/shims/*|*/.asdf/shims/*) return 0 ;; esac
  done
  case "$2" in */mise|*/rtx) return 0 ;; esac
  return 1
}
# is_mise_shim PATH REALPATH: a shim that mise (or rtx) itself can resolve with which.
is_mise_shim() {
  for s_p in "$1" "$2"; do
    case "$s_p" in */mise/shims/*|*/mise/command-wrappers/*|*/rtx/shims/*) return 0 ;; esac
  done
  case "$2" in */mise|*/rtx) return 0 ;; esac
  return 1
}

# mise_which NAME: the real executable mise would run, without ever running the shim.
mise_which() {
  m_bin=$(command -v mise 2>/dev/null) || return 1
  case "$m_bin" in /*) ;; *) return 1 ;; esac
  bounded 20 "$work/mw" "$m_bin" which "$1" || return 1
  m_path=$(sed -n '1p' "$work/mw")
  case "$m_path" in /*) ;; *) return 1 ;; esac
  m_real=$(rp "$m_path")
  if is_shim "$m_path" "$m_real"; then return 1; fi
  printf '%s\n' "$m_path"
}

# resolve_exe NAME: a runnable path for NAME that is never a version-manager shim.
resolve_exe() {
  r_p=$(command -v "$1" 2>/dev/null) || return 1
  case "$r_p" in /*) ;; *) return 1 ;; esac
  r_r=$(rp "$r_p")
  if is_shim "$r_p" "$r_r"; then mise_which "$\{1##*/}"; return $?; fi
  printf '%s\n' "$r_p"
}

# pi_settings FILE: set, unset, or unreadable, from a structural JSON parse (python3 or node).
pi_settings() {
  if [ ! -r "$1" ]; then echo unreadable; return 0; fi
  if p_exe=$(resolve_exe python3) && bounded 10 "$work/pis" "$p_exe" -I -c "$pi_py" "$1"; then
    p_res=$(sed -n '1p' "$work/pis")
  elif p_exe=$(resolve_exe node) && bounded 10 "$work/pis" "$p_exe" -e "$pi_js" "$1"; then
    p_res=$(sed -n '1p' "$work/pis")
  else
    p_res=unreadable
  fi
  case "$p_res" in set:selfUpdateCommand|set:npmCommand|unset) echo "$p_res" ;; *) echo unreadable ;; esac
}

case "$(uname -s 2>/dev/null)" in Darwin) os=darwin ;; Linux) os=linux ;; FreeBSD) os=freebsd ;; *) os=unknown ;; esac
case "$(uname -m 2>/dev/null)" in arm64|aarch64) arch=arm64 ;; x86_64|amd64) arch=amd64 ;; *) arch=unknown ;; esac

cli_sep=""
probe_cli() {
  c_id=$1; c_cli=$2; c_cmd=$3; c_custom=$4
  c_installed=false; c_resolved=""; c_real=""; c_ver=""; c_shim=false; c_misetool=""; c_npmprefix=""
  c_npmpkg=""; c_npmw=false; c_curnpm=""; c_brew=""; c_piov=""; c_muse=false; c_exe=""; c_npmbin=""
  c_resolved=$(command -v "$c_cmd" 2>/dev/null) || c_resolved=""
  case "$c_resolved" in /*) ;; *) c_resolved="" ;; esac
  if [ -n "$c_resolved" ]; then
    c_real=$(rp "$c_resolved")
    c_exe=$c_resolved
    if is_shim "$c_resolved" "$c_real"; then
      c_shim=true
      if c_exe=$(mise_which "$\{c_cmd##*/}"); then
        c_installed=true; c_real=$(rp "$c_exe")
      elif is_mise_shim "$c_resolved" "$c_real"; then
        # mise says it is not installed: the shim would only install it.
        c_exe=""; c_real=""
      else
        # An asdf-style shim: installed, but its backing executable is not verified.
        c_installed=true; c_exe=""
      fi
    else
      c_installed=true
    fi
  fi
  if [ "$c_installed" = true ]; then
    c_misetool=$(printf '%s\n' "$c_real" | sed -n 's|.*/mise/installs/\([^/]*\)/.*|\1|p' | sed -n '1p')
    case "$c_real" in
      */lib/node_modules/*)
        c_npmprefix=$(printf '%s\n' "$c_real" | sed 's|/lib/node_modules/.*||')
        c_rest=$\{c_real#"$c_npmprefix/lib/node_modules/"}
        case "$c_rest" in
          @*) c_npmpkg=$(printf '%s\n' "$c_rest" | cut -d/ -f1-2) ;;
          *) c_npmpkg=$(printf '%s\n' "$c_rest" | cut -d/ -f1) ;;
        esac
        if [ -w "$c_npmprefix/lib/node_modules" ]; then c_npmw=true; fi
        if n_exe=$(resolve_exe npm); then
          c_npmbin=$n_exe
          if bounded 30 "$work/np" "$n_exe" prefix -g; then c_curnpm=$(sed -n '1p' "$work/np"); fi
        fi
        ;;
    esac
    case "$c_real" in
      */Cellar/*) c_brew=$(printf '%s\n' "$c_real" | sed -n 's|.*/Cellar/\([^/]*\)/.*|\1|p' | sed -n '1p') ;;
      */Caskroom/*) c_brew=$(printf '%s\n' "$c_real" | sed -n 's|.*/Caskroom/\([^/]*\)/.*|\1|p' | sed -n '1p') ;;
    esac
    # Guard mode needs no version, and must not run the target again right before updating it.
    if [ "$c_custom" != 1 ] && [ -n "$c_exe" ] && [ "$guard" != 1 ]; then
      if bounded 20 "$work/ver" "$c_exe" --version; then c_ver=$(version_of "$c_cli" "$work/ver"); fi
    fi
    if [ "$c_cli" = muse ] && [ -f "$c_real" ]; then
      if [ "$(head -c 2 "$c_real" 2>/dev/null)" = '#!' ] && grep -q 'muse-bin' "$c_real" 2>/dev/null; then c_muse=true; fi
    fi
    if [ "$c_cli" = pi ]; then
      if [ -n "$\{PI_SELF_UPDATE_COMMAND:-}" ]; then
        c_piov="PI_SELF_UPDATE_COMMAND"
      else
        # Pi expands a leading ~ in PI_CODING_AGENT_DIR to the home directory; so does this check.
        p_dir=$\{PI_CODING_AGENT_DIR:-}
        case "$p_dir" in
          "~") p_dir=$HOME ;;
          "~/"*) p_dir="$HOME/$\{p_dir#"~/"}" ;;
        esac
        for p_file in "$HOME/.pi/agent/settings.json" "$\{p_dir:+$p_dir/settings.json}"; do
          [ -n "$p_file" ] || continue
          [ -e "$p_file" ] || continue
          p_set=$(pi_settings "$p_file")
          case "$p_set" in
            set:selfUpdateCommand|set:npmCommand)
              if [ "$p_file" = "$HOME/.pi/agent/settings.json" ]; then c_piov="$\{p_set#set:} in ~/.pi/agent/settings.json"
              else c_piov="$\{p_set#set:} in \$PI_CODING_AGENT_DIR/settings.json"; fi
              break
              ;;
            unset) ;;
            *) c_piov=unreadable ;;
          esac
        done
      fi
    fi
  fi
  {
    printf '%s%s:{"installed":%s,"resolvedPath":%s,"realPath":%s,"resolvedExecutable":%s,"versionRaw":%s,"isMiseShim":%s,' \
      "$cli_sep" "$(js "$c_id")" "$c_installed" "$(js "$c_resolved")" "$(js "$c_real")" "$(js "$c_exe")" "$(js "$c_ver")" "$c_shim"
    printf '"miseTool":%s,"npmPrefix":%s,"currentNpmGlobalPrefix":%s,"npmPackage":%s,"npmPrefixWritable":%s,"npmBinaryPath":%s,' \
      "$(js "$c_misetool")" "$(js "$c_npmprefix")" "$(js "$c_curnpm")" "$(js "$c_npmpkg")" "$c_npmw" "$(js "$c_npmbin")"
    printf '"brewFormula":%s,"piSelfUpdateOverride":%s,"isMuseLauncher":%s,"customWrapper":%s}' \
      "$(js "$c_brew")" "$(js "$c_piov")" "$c_muse" "$([ "$c_custom" = 1 ] && echo true || echo false)"
  } >>"$work/clis"
  cli_sep=","
}

jkey() {
  tr ',{}[' '\n\n\n\n' <"$2" | sed -n 's/^[[:space:]]*"'"$1"'"[[:space:]]*:[[:space:]]*"\{0,1\}\([^",]*\)"\{0,1\}[[:space:]]*$/\1/p' | sed -n '1p'
}

# service_check: sets r_svcok=true only when the loaded service owns the running PID and something
# will start the server again after a clean stop.
service_check() {
  r_svcok=false
  [ -n "$r_pid" ] || return 0
  if [ "$r_svc" = systemd-user ]; then
    s_ctl=$(resolve_exe systemctl) || return 0
    bounded 10 "$work/sd" "$s_ctl" --user show rex.service -p LoadState -p ActiveState -p MainPID -p Restart || return 0
    s_load=$(sed -n 's/^LoadState=//p' "$work/sd" | sed -n '1p')
    s_act=$(sed -n 's/^ActiveState=//p' "$work/sd" | sed -n '1p')
    s_pid=$(sed -n 's/^MainPID=//p' "$work/sd" | sed -n '1p')
    s_rst=$(sed -n 's/^Restart=//p' "$work/sd" | sed -n '1p')
    # The unit must own the observed server, socket or not.
    [ "$s_load" = loaded ] && [ "$s_act" = active ] && [ "$s_pid" = "$r_pid" ] || return 0
    # Restart=always starts it again after a clean exit; on-failure and the like do not. An active
    # rex.socket that triggers rex.service starts it on the next connection.
    if [ "$s_rst" = always ]; then r_svcok=true; return 0; fi
    if bounded 10 "$work/ss" "$s_ctl" --user is-active rex.socket && [ "$(sed -n '1p' "$work/ss")" = active ] \
      && bounded 10 "$work/st" "$s_ctl" --user show rex.socket -p Triggers \
      && sed -n 's/^Triggers=//p' "$work/st" | tr ' ' '\n' | grep -qx 'rex.service'; then
      r_svcok=true
    fi
  elif [ "$r_svc" = launchd ]; then
    s_ctl=$(resolve_exe launchctl) || return 0
    s_uid=$(id -u 2>/dev/null) || return 0
    case "$s_uid" in ''|*[!0-9]*) return 0 ;; esac
    bounded 10 "$work/ld" "$s_ctl" print "gui/$s_uid/com.superlogical.rex.server" || return 0
    s_pid=$(sed -n 's/^[[:space:]]*pid = \([0-9][0-9]*\).*$/\1/p' "$work/ld" | sed -n '1p')
    s_keep=false
    if grep -q '^[[:space:]]*properties = .*keepalive' "$work/ld" 2>/dev/null; then s_keep=true; fi
    if [ "$s_pid" = "$r_pid" ] && [ "$s_keep" = true ]; then r_svcok=true; fi
  fi
  return 0
}

# rex_status: this machine's Rex server status (pid, instance, host) and the running binary.
rex_status() {
  r_cmd=$(resolve_exe rex) || r_cmd=""
  r_pathreal=""; [ -n "$r_cmd" ] && r_pathreal=$(rp "$r_cmd")
  r_pid=""; r_inst=""; r_host=""; r_rver=""; r_sess=""; r_status=false; r_running=""; r_runreal=""
  if [ -n "$r_cmd" ] && bounded 15 "$work/rs" "$r_cmd" server status --json --autostart=false; then
    r_status=true
    r_pid=$(jkey pid "$work/rs"); r_inst=$(jkey instance_id "$work/rs"); r_host=$(jkey host_id "$work/rs")
    r_rver=$(jkey rex_version "$work/rs"); r_sess=$(jkey session_count "$work/rs")
  fi
  case "$r_pid" in ''|*[!0-9]*) r_pid="" ;; esac
  if [ -n "$r_pid" ]; then
    if [ -e "/proc/$r_pid/exe" ]; then r_running=$(readlink "/proc/$r_pid/exe" 2>/dev/null | sed 's/ (deleted)$//'); fi
    if [ -z "$r_running" ]; then r_running=$(ps -p "$r_pid" -o comm= 2>/dev/null | sed -n '1p'); fi
    case "$r_running" in /*) r_runreal=$(rp "$r_running") ;; *) r_running="" ;; esac
  fi
}

# rex_service: the supervisor that owns the running server (from its unit or agent file), then
# service_check. Only short file reads and one systemctl or launchctl query.
rex_service() {
  r_app=false
  case "$r_runreal|$r_running" in *"/Rex Server.app/"*|*"/Rex.app/"*) r_app=true ;; esac
  r_svc=none; r_unit=""
  if [ "$r_app" = true ]; then r_svc=rex-app
  elif [ "$os" = darwin ] && [ -f "$HOME/Library/LaunchAgents/com.superlogical.rex.server.plist" ]; then
    r_svc=launchd; r_unit="$HOME/Library/LaunchAgents/com.superlogical.rex.server.plist"
  elif [ "$os" = linux ] && [ -f "$HOME/.config/systemd/user/rex.service" ]; then
    r_svc=systemd-user; r_unit="$HOME/.config/systemd/user/rex.service"
  fi
  if [ -n "$r_unit" ] && [ -n "$r_runreal" ]; then
    r_hrel="%h$\{r_runreal#"$HOME"}"
    if ! grep -qF "$r_runreal" "$r_unit" 2>/dev/null && ! grep -qF "$r_running" "$r_unit" 2>/dev/null \
      && ! grep -qF "$r_hrel" "$r_unit" 2>/dev/null; then r_svc=unknown; fi
  fi
  service_check
}

# probe_rex_service: the live handoff check only (status, then the supervisor), with no package,
# Homebrew, version, process, or job lookups, so nothing slow runs after the service is read.
probe_rex_service() {
  rex_status
  rex_service
  printf '{"statusOk":%s,"hostId":%s,"instanceId":%s,"pid":%s,"serviceManager":"%s","serviceVerified":%s}' \
    "$r_status" "$(js "$r_host")" "$(js "$r_inst")" "$(jn "$r_pid")" "$r_svc" "$r_svcok"
}

probe_rex() {
  rex_status
  # Homebrew owns the running keg when it is in this prefix's Cellar/rex and the formula is installed;
  # that ownership holds whether or not the formula is linked. The stable link is the prefix's
  # bin/rex (never a versioned Cellar bin directory that happens to be on PATH), and only when it
  # names the same formula; an unlinked keg has no stable link (null), and is never treated as a
  # plain binary to replace. The installed version is read through the stable link.
  r_brew=""; r_stable=$r_cmd
  case "$r_runreal" in
    */Cellar/rex/*)
      if b_exe=$(resolve_exe brew) && bounded 30 "$work/bp" "$b_exe" --prefix; then
        b_pre=$(sed -n '1p' "$work/bp")
        case "$b_pre" in /*)
          b_pre_real=$(rp "$b_pre")
          b_link="$b_pre/bin/rex"
          b_link_real=""; [ -e "$b_link" ] && b_link_real=$(rp "$b_link")
          case "$r_runreal" in
            "$b_pre/Cellar/rex/"*|"$b_pre_real/Cellar/rex/"*)
              if bounded 30 "$work/bl" "$b_exe" list --versions rex; then
                r_brew=rex; r_stable=""
                case "$b_link_real" in
                  "$b_pre/Cellar/rex/"*|"$b_pre_real/Cellar/rex/"*) r_stable=$b_link ;;
                esac
              fi
              ;;
          esac
          ;;
        esac
      fi
      ;;
  esac
  r_bin=$r_runreal
  if [ -n "$r_brew" ] && [ -n "$r_stable" ]; then r_bin=$r_stable
  elif [ -z "$r_bin" ] || [ ! -x "$r_bin" ]; then r_bin=$r_cmd
  fi
  r_dver=""
  if [ -n "$r_bin" ] && bounded 15 "$work/rv" "$r_bin" version; then r_dver=$(version_of rex "$work/rv"); fi
  r_v=$r_rver; [ -n "$r_v" ] || r_v=$r_dver
  case "$r_v" in *-preview*) r_chan=preview ;; *-snapshot*) r_chan=snapshot ;; '') r_chan="" ;; *) r_chan=stable ;; esac
  rex_service
  r_sys=false
  if [ -n "$r_runreal" ]; then
    case "$r_runreal" in
      "$HOME"/*) ;;
      *)
        if command -v dpkg >/dev/null 2>&1 && bounded 10 "$work/pk" dpkg -S "$r_runreal"; then r_sys=true
        elif command -v rpm >/dev/null 2>&1 && bounded 10 "$work/pk" rpm -qf "$r_runreal"; then r_sys=true
        elif command -v pacman >/dev/null 2>&1 && bounded 10 "$work/pk" pacman -Qo "$r_runreal"; then r_sys=true
        elif command -v apk >/dev/null 2>&1 && bounded 10 "$work/pk" apk info --who-owns "$r_runreal"; then r_sys=true
        fi
        ;;
    esac
  fi
  # Writability is checked on what an update replaces: for a linked Homebrew formula the installed
  # formula's file (through the stable link; the running keg may already be gone after an upgrade),
  # otherwise the running binary.
  r_wpath=$r_runreal
  if [ -n "$r_brew" ] && [ -n "$r_stable" ]; then r_wpath=$(rp "$r_stable"); fi
  r_w=false
  if [ -n "$r_wpath" ] && [ -w "$r_wpath" ] && [ -w "$(dirname "$r_wpath")" ]; then r_w=true; fi
  r_match=false
  if [ -n "$r_runreal" ] && [ "$r_runreal" = "$r_pathreal" ]; then r_match=true; fi
  r_inst_ok=false
  if [ -n "$r_cmd" ] || [ "$r_status" = true ]; then r_inst_ok=true; fi
  printf '{"installed":%s,"statusOk":%s,"hostId":%s,"instanceId":%s,"runningVersion":%s,"diskVersion":%s,' \
    "$r_inst_ok" "$r_status" "$(js "$r_host")" "$(js "$r_inst")" "$(js "$r_rver")" "$(js "$r_dver")"
  printf '"runningBinaryPath":%s,"pathBinaryPath":%s,"stableLinkPath":%s,"channel":%s,"isRexAppManaged":%s,' \
    "$(js "$r_runreal")" "$(js "$r_pathreal")" "$(js "$r_stable")" "$(js "$r_chan")" "$r_app"
  printf '"serviceManager":"%s","serviceVerified":%s,' "$r_svc" "$r_svcok"
  printf '"brewFormula":%s,"isSystemPackage":%s,"binaryWritable":%s,"binaryMatchesRunning":%s,"sessionCount":%s}' \
    "$(js "$r_brew")" "$r_sys" "$r_w" "$r_match" "$(jn "$r_sess")"
}

# Service-only mode: the live check right before a local stop. It reads nothing else and returns
# right after the supervisor check.
if [ "$svconly" = 1 ]; then
  probe_rex_service >"$work/rex.json"
  {
    printf '{"v":1,"os":"%s","arch":"%s","clis":{},"ps":{"ok":false,"counts":{}},"jobs":{"state":"skipped","names":{},"pairs":[]},"rex":' "$os" "$arch"
    cat "$work/rex.json"
    printf '}'
  } >"$work/result.json"
  frame "$nonce" "$work/result.json"
  exit 0
fi

want_rex=false
: >"$work/clis"
: >"$work/targets"
while [ $# -ge 5 ]; do
  if [ "$2" = rex-server ]; then
    want_rex=true
  else
    # Guard mode resolves its one target (with any slow lookups: npm prefix -g, mise which, Pi's
    # settings) first, so the process and job snapshots below are the last thing before exec.
    if [ "$guard" = 1 ]; then g_id=$1; g_cmd=$4; fi
    probe_cli "$1" "$3" "$4" "$5"
    # The resolved script or executable (realPath, resolvedExecutable) lets the process scan match
    # an installed script by its exact path before reading options.
    printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$3" "$\{4##*/}" "$5" "$c_real" "$c_exe" >>"$work/targets"
    g_cli=$3; g_custom=$5
  fi
  shift 5
  # Guard mode checks exactly one target; what follows is the update command.
  if [ "$guard" = 1 ]; then break; fi
done

# In-use processes, classified here so raw command lines never leave this host. The executable is
# found first (ps comm is the full path on macOS and the short name on Linux, so paths with spaces
# survive), then an interpreter's script argument; helper exclusions only look at those two.
ps_ok=false
if ps -axo pid=,ppid=,args= >"$work/ps" 2>/dev/null; then ps_ok=true
elif ps -eo pid=,ppid=,args= >"$work/ps" 2>/dev/null; then ps_ok=true
fi
ps_counts='{}'
if [ "$ps_ok" = true ]; then
  ps -axo pid=,comm= >"$work/pscomm" 2>/dev/null || ps -eo pid=,comm= >"$work/pscomm" 2>/dev/null || : >"$work/pscomm"
  ps_counts=$(LC_ALL=C awk -v self="$self" "$esc_fn"'
    function base(p,   n) { n = p; sub(/.*\//, "", n); return n }
    function interp(b) { return b ~ /^(node|nodejs|bun|deno|python[0-9.]*|sh|bash|zsh|dash|ksh|env)$/ }
    function shellb(b) { return b ~ /^(sh|bash|zsh|dash|ksh)$/ }
    # takes_opt_val(b, t): option t of interpreter b consumes the next word as its value. Each
    # interpreter has its own list: "-C" is a Node value option but noclobber (no value) in sh.
    function takes_opt_val(b, t) {
      if (shellb(b)) return t ~ /^[-+]o$/
      if (b ~ /^python[0-9.]*$/) return t ~ /^-[mWXQ]$/
      if (b ~ /^(node|nodejs|bun|deno)$/) return t ~ /^(-r|--require|--preload|--import|--loader|--experimental-loader|--conditions|-C|--env-file|--env-file-if-exists|--title|--redirect-warnings|--diagnostic-dir|--cpu-prof-dir|--cpu-prof-name|--heap-prof-dir|--heap-prof-name|--max-old-space-size|--max-semi-space-size|--stack-size|--input-type|--inspect-port|--debug-port|--openssl-config|--icu-data-dir|--report-dir|--report-directory|--report-filename|--report-signal|--heapsnapshot-signal|--trace-event-categories|--trace-event-file-pattern|--unhandled-rejections|--disable-warning|--dns-result-order|--watch-path|--secure-heap|--secure-heap-min|--experimental-config-file|--localstorage-file|--tsconfig-override|--cwd|--config)$/
      return 0
    }
    function is_inline_opt(b, t) {
      if (shellb(b)) return t ~ /^-[eluxif]*c[eluxif]*$/
      if (b ~ /^python[0-9.]*$/) return t == "-c"
      if (b ~ /^(node|nodejs|bun|deno)$/) return t ~ /^(-e|--eval|-p|--print)$/
      return t ~ /^(-e|--eval|-p|--print|-c)$/
    }
    function helper(p) { return p != "" && (p ~ /\.app\/Contents\// || p ~ /Crashpad|ShipIt|ChatGPT for Chrome|Grok Bot/) }
    function samecmd(acc, cm,   ba, bc) {
      if (acc == cm) return 1
      ba = base(acc); bc = base(cm)
      return ba == bc || (length(bc) >= 15 && index(ba, bc) == 1)
    }
    function cls(exe, script,   b, s) {
      b = base(exe); s = base(script)
      if (b == "claude" || s == "claude" || exe ~ /\/claude\/versions\// || script ~ /@anthropic-ai\/claude-code\//) return "claude"
      if (b == "codex" || s == "codex" || b ~ /^codex-(x86_64|aarch64)/ || s == "codex.js" || script ~ /@openai\/codex\//) return "codex"
      if (b == "agy" || s == "agy" || b ~ /^antigravity(-cli)?$/) return "agy"
      if (b == "pi" || s == "pi" || script ~ /\/dist\/bundle\/cli\.js$/ || script ~ /pi-coding-agent\//) return "pi"
      if (b == "grok" || s == "grok" || b ~ /^grok-[0-9]/) return "grok"
      if (b == "muse" || s == "muse" || b ~ /^muse-bin/ || s ~ /^muse-bin-/) return "muse"
      return ""
    }
    # rex-pack itself (its launcher or its built CLI script), never merely a path that mentions it.
    function selfcli(p) { return p ~ /(^|\/)rex-pack$/ || p ~ /\/rex-pack\/dist\/cli\.js$/ }
    function customhit(p,   i) { for (i = 0; i < nt; i++) if (tcustom[i] == "1" && base(p) == tbase[i]) return 1; return 0 }
    BEGIN { nt = 0 }
    # pathstart(s, p): s (the verbatim script-argument tail) starts with the whole path p.
    function pathstart(s, p,   a) {
      if (p == "" || p !~ /^\//) return 0
      if (substr(s, 1, length(p)) != p) return 0
      a = substr(s, length(p) + 1, 1)
      return a == "" || a == " " || a == "\t"
    }
    FILENAME == ARGV[1] {
      split($0, f, "\t"); tid[nt] = f[1]; tcli[nt] = f[2]; tbase[nt] = f[3]; tcustom[nt] = f[4]; treal[nt] = f[5]; texe[nt] = f[6]; nt++; next
    }
    FILENAME == ARGV[2] {
      l = $0; sub(/^[ \t]+/, "", l); p = l; sub(/[ \t].*$/, "", p); c = l; sub(/^[0-9]+[ \t]+/, "", c); sub(/[ \t]+$/, "", c)
      comm[p] = c; next
    }
    {
      if ($1 == self || $2 == self) next
      pid = $1
      line = $0; sub(/^[ \t]*[0-9]+[ \t]+[0-9]+[ \t]+/, "", line); sub(/[ \t]+$/, "", line)
      n = split(line, tok, /[ \t]+/)
      if (n == 0) next
      # Where each token sits in the original line, so a run of tokens is read back verbatim
      # (repeated spaces inside a path survive) rather than rejoined with single spaces.
      pos = 1; ll = length(line)
      for (m = 1; m <= n; m++) {
        while (pos <= ll && (substr(line, pos, 1) == " " || substr(line, pos, 1) == "\t")) pos++
        ts[m] = pos; pos += length(tok[m]); te[m] = pos - 1
      }
      exe = tok[1]; k = 1
      cm = comm[pid]
      if (cm != "") {
        acc = ""; found = 0
        for (j = 1; j <= n && j <= 16; j++) {
          acc = substr(line, 1, te[j])
          if (acc == cm) { exe = acc; k = j; found = 1; break }
        }
        if (!found) {
          acc = ""
          for (j = 1; j <= n && j <= 16; j++) {
            acc = substr(line, 1, te[j])
            if (samecmd(acc, cm)) { exe = acc; k = j; break }
          }
        }
      }
      b0 = base(exe); script = ""; j = k + 1; realhit = -1; nsc = 0; selfonly = 0
      split("", sc); split("", seen); split("", hit)
      if (b0 == "env") {
        while (j <= n && (tok[j] ~ /^-/ || tok[j] ~ /^[A-Za-z_][A-Za-z0-9_]*=/)) { if (tok[j] == "-u" || tok[j] == "-C") j++; j++ }
        if (j <= n) { exe = tok[j]; b0 = base(exe); j++ }
      }
      if (interp(b0) && b0 != "env") {
        # The script argument is read from the original text of the line, so repeated spaces in its
        # path survive. Options before it are skipped, with the value of each option that takes one
        # for this interpreter (takes_opt_val). At each candidate start an installed script is
        # matched by its exact path at the start of the argument tail, before any option or hyphen
        # in it is read: "node /x/rex-pack - CLI tools/.../cli.js" still names it.
        # Otherwise the script path can contain spaces, and ps args cannot show where it ends:
        # "./codex CLI tools/.../pi-coding-agent/dist/bundle/cli.js" may be one quoted script or
        # ./codex with a prompt. So the path is extended token by token (up to 12) until a flag or
        # an absolute path ("/..." or "~...", which never continues a path after a space), and
        # EVERY prefix that names a known CLI, ends in an installed-script suffix of one, or names
        # a custom wrapper is recorded. Each plausible target is counted once for the process;
        # an earlier match is never replaced by a later one. A rex-pack match drops the process
        # only where its path certainly ends (the end of the line or a flag) or when no longer
        # reading names a CLI. When nothing matches before the next flag or absolute path (an
        # unknown option value, or a preload path with a space), scanning resumes there.
        inline = 0; first = ""; selfacc = ""
        while (j <= n) {
          while (j <= n && (tok[j] ~ /^-/ || (shellb(b0) && tok[j] ~ /^\+/))) {
            if (is_inline_opt(b0, tok[j])) { inline = 1; break }
            if (takes_opt_val(b0, tok[j])) j++
            j++
          }
          if (inline || j > n) break
          if (first == "") first = tok[j]
          rawtail = substr(line, ts[j])
          for (i = 0; i < nt && realhit < 0; i++) {
            if (tcustom[i] == "1") continue
            if (pathstart(rawtail, treal[i])) { realhit = i; script = treal[i] }
            else if (pathstart(rawtail, texe[i])) { realhit = i; script = texe[i] }
          }
          if (script != "") { sc[++nsc] = script; break }
          next_j = 0; stop = ""
          for (m = j; m <= n && m < j + 12; m++) {
            if (m > j && tok[m] ~ /^-./) { next_j = m; stop = "flag"; break }
            if (m > j && tok[m] ~ /^[\/~]/) { next_j = m; stop = "abs"; break }
            acc = substr(line, ts[j], te[m] - ts[j] + 1)
            if (cls("", acc) != "" || customhit(acc) || acc ~ /(pi-coding-agent\/dist\/bundle\/cli\.js|@openai\/codex\/bin\/codex\.js|@anthropic-ai\/claude-code\/cli\.js|\/muse-bin-[^ \t\/]*)$/) {
              if (!(acc in seen)) { seen[acc] = 1; sc[++nsc] = acc }
              continue
            }
            if (nsc == 0 && selfcli(acc)) {
              if (m == n || tok[m + 1] ~ /^-./) { selfonly = 1; break }
              if (selfacc == "") selfacc = acc
            }
          }
          if (selfonly || nsc > 0) break
          if (selfacc != "" && stop != "abs") break
          if (next_j == 0) break
          j = next_j
        }
        if (nsc == 0 && selfacc != "") selfonly = 1
        if (nsc == 0 && !selfonly) sc[++nsc] = first
      }
      if (selfonly || selfcli(exe)) next
      if (line ~ /(^|[ \t])--chrome-native-host([ \t=]|$)/) next
      if (helper(exe)) next
      if (nsc == 0) sc[++nsc] = ""
      for (q = 1; q <= nsc; q++) {
        sv = sc[q]
        if (selfcli(sv) || helper(sv)) continue
        c = cls(exe, sv)
        for (i = 0; i < nt; i++) {
          if (tcustom[i] == "1") { if (b0 == tbase[i] || base(sv) == tbase[i]) hit[i] = 1 }
          else if (i == realhit || (c != "" && tcli[i] == c)) hit[i] = 1
        }
      }
      for (i = 0; i < nt; i++) if (hit[i]) count[i]++
    }
    END { ORS = ""; printf "{"; sep = ""; for (i = 0; i < nt; i++) if (count[i] > 0) { printf "%s\"%s\":%d", sep, esc(tid[i]), count[i]; sep = "," } printf "}" }
  ' "$work/targets" "$work/pscomm" "$work/ps") || { ps_ok=false; ps_counts='{}'; }
fi
rm -f "$work/ps" "$work/pscomm"

# Active rex-pack jobs, read-only, as PROVIDER<TAB>WORKER rows so a job always counts against its
# built-in provider as well as any worker name. Older schemas have only provider.
jobs_state=skipped
jobs_names='{}'
jobs_pairs='[]'
: >"$work/jobs"
if [ "$dbcheck" = 1 ]; then
  jobs_db=$\{jobs_db_override:-"$\{REX_PACK_STATE_DIR:-$\{XDG_STATE_HOME:-$HOME/.local/state}/rex-pack}/jobs.sqlite"}
  jobs_where="WHERE status IN ('launching','running','blocked','waiting')"
  if [ ! -e "$jobs_db" ]; then jobs_state=absent
  else
    jobs_state=no_sqlite
    if s_exe=$(resolve_exe sqlite3); then
      if bounded 15 "$work/jobs" "$s_exe" -readonly -cmd ".timeout 3000" "$jobs_db" "SELECT provider || char(9) || COALESCE(worker_name, '') FROM jobs $jobs_where;"; then jobs_state=ok
      elif bounded 15 "$work/jobs" "$s_exe" -readonly -cmd ".timeout 3000" "$jobs_db" "SELECT provider || char(9) FROM jobs $jobs_where;"; then jobs_state=ok
      else jobs_state=unreadable
      fi
    fi
    if [ "$jobs_state" = no_sqlite ] && p_exe=$(resolve_exe python3); then
      if bounded 15 "$work/jobs" "$p_exe" -I -c "$jobs_py" "$jobs_db"; then jobs_state=ok; else jobs_state=unreadable; fi
    fi
    # The coordinator's own Node (local runs only): its built-in node:sqlite reads the database.
    if [ "$jobs_state" = no_sqlite ] && [ -n "$node_reader" ]; then
      case "$node_reader" in
        /*) if [ -f "$node_reader" ] && [ -x "$node_reader" ]; then
              if bounded 15 "$work/jobs" "$node_reader" --no-warnings -e "$jobs_js" "$jobs_db"; then jobs_state=ok; else jobs_state=unreadable; fi
            fi ;;
      esac
    fi
    # Optional check (the caller read the database itself just before): no reader here is not a failure.
    if [ "$jobs_state" = no_sqlite ] && [ "$dbopt" = 1 ]; then jobs_state=skipped; fi
  fi
  if [ "$jobs_state" = ok ]; then
    jobs_names=$(LC_ALL=C awk -F '\t' "$esc_fn"'
      $1 != "" || $2 != "" { k = ($2 != "") ? $2 : $1; n[k]++ }
      END { ORS = ""; printf "{"; sep = ""; for (k in n) { printf "%s\"%s\":%d", sep, esc(k), n[k]; sep = "," } printf "}" }
    ' "$work/jobs") || jobs_state=unreadable
    jobs_pairs=$(LC_ALL=C awk -F '\t' "$esc_fn"'
      $1 != "" || $2 != "" { k = $1 "\t" $2; n[k]++; p[k] = $1; w[k] = $2 }
      END { ORS = ""; printf "["; sep = ""; for (k in n) { printf "%s[\"%s\",\"%s\",%d]", sep, esc(p[k]), esc(w[k]), n[k]; sep = "," } printf "]" }
    ' "$work/jobs") || jobs_state=unreadable
    if [ "$jobs_state" != ok ]; then jobs_names='{}'; jobs_pairs='[]'; fi
  fi
fi

if [ "$guard" = 1 ]; then
  # job_match: an active job's provider is the guarded target's own CLI adapter, or its worker name
  # is one of the target's worker names. A provider is never compared with worker names.
  job_match() {
    LC_ALL=C awk -F '\t' -v names=",$g_wnames," -v provs=",$g_provs," -v cli="$g_cli" -v custom="$g_custom" '
      { p = tolower($1); w = tolower($2)
        if ((custom != "1" && p != "" && p == cli) || (p != "" && index(provs, "," p ",") > 0) ||
            (w != "" && index(names, "," w ",") > 0)) found = 1 }
      END { exit found ? 0 : 1 }' "$work/jobs"
  }
  # updater_ok: the update command's executable still exists and is not a version-manager shim
  # (checked on both its path and its resolved path). A bare name is looked up on PATH, as exec will.
  updater_ok() {
    case "$g_updater" in
      /*) u_p=$g_updater ;;
      '') return 1 ;;
      *) u_p=$(command -v "$g_updater" 2>/dev/null) || return 1 ;;
    esac
    case "$u_p" in /*) ;; *) return 1 ;; esac
    [ -f "$u_p" ] && [ -x "$u_p" ] || return 1
    u_r=$(rp "$u_p")
    for u_x in "$u_p" "$u_r"; do
      case "$u_x" in */mise/shims/*|*/mise/command-wrappers/*|*/rtx/shims/*|*/asdf/shims/*|*/.asdf/shims/*) return 1 ;; esac
    done
    return 0
  }
  # The target was resolved (with its slow lookups) before the process and job snapshots; only
  # short file, prefix, and executable checks run between those snapshots and exec.
  g_reason=""
  if [ -z "$g_cli" ]; then g_reason="guarded updates only cover CLI targets"
  elif [ "$c_installed" != true ]; then g_reason="it is no longer installed"
  elif [ -n "$g_real" ] && [ "$c_real" != "$g_real" ]; then g_reason="it now resolves to a different installation"
  elif [ -n "$g_exe" ] && [ "$c_exe" != "$g_exe" ]; then g_reason="it now resolves to a different executable"
  elif [ -n "$g_npm" ] && [ "$c_npmprefix" != "$g_npm" ]; then g_reason="its npm prefix changed"
  elif [ -n "$c_piov" ]; then g_reason="Pi has a custom update command (or its settings could not be read)"
  elif [ "$force" != 1 ] && [ "$ps_ok" != true ]; then g_reason="could not check whether it is in use"
  elif [ "$force" != 1 ] && [ "$ps_counts" != '{}' ]; then g_reason="it is in use by a running process"
  elif [ "$force" != 1 ] && [ "$dbcheck" = 1 ] && [ "$jobs_state" != ok ] && [ "$jobs_state" != absent ] && [ "$jobs_state" != skipped ]; then
    g_reason="could not read the rex-pack jobs database"
  elif [ "$force" != 1 ] && [ "$dbcheck" = 1 ] && [ "$jobs_state" = ok ] && job_match; then g_reason="it is in use by an active rex-pack job"
  # Short checks only from here to exec: the install is still where it was resolved.
  elif [ -n "$c_real" ] && [ ! -e "$c_real" ]; then g_reason="it is no longer installed"
  elif [ -n "$c_npmprefix" ] && [ ! -d "$c_npmprefix/lib/node_modules" ]; then g_reason="its npm prefix changed"
  elif [ -n "$c_npmpkg" ] && [ ! -d "$c_npmprefix/lib/node_modules/$c_npmpkg" ]; then g_reason="it is no longer installed (its npm package is gone)"
  elif [ -n "$c_exe" ] && { [ ! -f "$c_exe" ] || [ ! -x "$c_exe" ]; }; then g_reason="it is no longer installed"
  elif [ "$(command -v "$g_cmd" 2>/dev/null)" != "$c_resolved" ]; then g_reason="it now resolves to a different executable"
  # The same launcher name can be relinked to another installation during the scan: resolve it again.
  elif [ -n "$c_exe" ] && [ -n "$c_real" ] && [ "$(rp "$c_exe")" != "$c_real" ]; then g_reason="it now resolves to a different installation"
  elif [ -n "$g_real" ] && [ -n "$c_exe" ] && [ "$(rp "$c_exe")" != "$g_real" ]; then g_reason="it now resolves to a different installation"
  elif ! updater_ok; then g_reason="its update command is no longer available"
  fi
  g_file=$\{RP_GUARD_FILE:-}
  unset RP_GUARD_FILE
  if [ -n "$g_reason" ]; then
    if [ -n "$g_file" ]; then printf '{"passed":false,"reason":%s}' "$(js "$g_reason")" >"$g_file"; fi
    echo "rex-pack update: not updated: $g_reason" >&2
    exit 87
  fi
  if [ $# -eq 0 ]; then echo "rex-pack update guard: no update command" >&2; exit 2; fi
  if [ -n "$g_file" ]; then printf '{"passed":true,"reason":null}' >"$g_file"; fi
  rm -rf "$work"
  trap - EXIT INT TERM
  exec "$@"
fi

if [ "$want_rex" = true ]; then probe_rex >"$work/rex.json"; else printf 'null' >"$work/rex.json"; fi

{
  printf '{"v":1,"os":"%s","arch":"%s","clis":{' "$os" "$arch"
  cat "$work/clis"
  printf '},"ps":{"ok":%s,"counts":%s},"jobs":{"state":"%s","names":%s,"pairs":%s},"rex":' "$ps_ok" "$ps_counts" "$jobs_state" "$jobs_names" "$jobs_pairs"
  cat "$work/rex.json"
  printf '}'
} >"$work/result.json"
frame "$nonce" "$work/result.json"
`;

/**
 * The on-host probe: a fixed POSIX `/bin/sh` script. Run it as
 * `/bin/sh -c SCRIPT NAME NONCE DBCHECK [ID KIND CLI COMMAND CUSTOM]...`, so target names only ever
 * arrive as positional arguments. It prints one sentinel-framed base64 JSON document; read it back
 * with `extractFramedJson(output, NONCE)`. Needs no jq or python.
 */
export function buildProbeScript(): string {
  return PROBE_SCRIPT;
}

const ARCHIVE_SCRIPT = sh`
# rex-pack update: install the official Rex release archive. Arguments: MANIFEST_URL OS ARCH DEST.
# The destination is replaced only after the download and SHA-256 check both succeed.
url=$1; os=$2; arch=$3; dest=$4
fail() { printf 'rex update: %s\n' "$1" >&2; exit 1; }
if [ -z "$url" ] || [ -z "$os" ] || [ -z "$arch" ] || [ -z "$dest" ]; then fail "missing arguments"; fi
case "$dest" in /*) ;; *) fail "destination must be an absolute path" ;; esac
command -v curl >/dev/null 2>&1 || fail "curl is required"
# This only ever replaces an existing installation: a missing destination is never recreated, and
# it must be a writable, executable regular file (not a link).
if [ ! -f "$dest" ] || [ -L "$dest" ] || [ ! -x "$dest" ]; then fail "$dest is not an installed rex binary; nothing was changed"; fi
if [ ! -w "$dest" ]; then fail "cannot write to $dest"; fi
dir=$(dirname "$dest")
if [ ! -d "$dir" ] || [ ! -w "$dir" ]; then fail "cannot write to $dir"; fi
# identity FILE: inode, mode, size, and modification time, so a replaced, rewritten, or re-moded
# file is noticed.
identity() { ls -ilnd "$1" 2>/dev/null | awk '{ print $1, $2, $6, $7, $8, $9 }'; }
dest_id=$(identity "$dest")
[ -n "$dest_id" ] || fail "could not read the identity of $dest"
# rex_version FILE: the version from a complete "rex VERSION" line of FILE (nothing after the
# version, so an advisory such as "rex 1.2.3 is available" never counts), and nothing else.
rex_version() { tr -d '\r' <"$1" | sed -e 's/[[:space:]]*$//' | sed -n 's/^rex \([0-9][^[:space:]]*\)$/\1/p' | sed -n '1p'; }
rp() {
  if command -v realpath >/dev/null 2>&1 && realpath "$1" 2>/dev/null; then return 0; fi
  if readlink -f "$1" 2>/dev/null; then return 0; fi
  printf '%s\n' "$1"
}
# find_verified_bin NAME: the first NAME on PATH that is an executable file and neither it nor its
# resolved path is a version-manager shim (a lazy shim could install or run something else).
find_verified_bin() {
  f_ifs=$IFS; IFS=:
  set -f
  for f_d in $PATH; do
    case "$f_d" in /*) ;; *) continue ;; esac
    f_p="$f_d/$1"
    [ -f "$f_p" ] && [ -x "$f_p" ] || continue
    f_r=$(rp "$f_p")
    f_bad=false
    for f_x in "$f_p" "$f_r"; do
      case "$f_x" in */mise/shims/*|*/mise/command-wrappers/*|*/rtx/shims/*|*/asdf/shims/*|*/.asdf/shims/*) f_bad=true ;; esac
    done
    case "$f_r" in */mise|*/rtx) f_bad=true ;; esac
    [ "$f_bad" = false ] || continue
    set +f; IFS=$f_ifs
    printf '%s\n' "$f_p"
    return 0
  done
  set +f; IFS=$f_ifs
  return 1
}
work=$(mktemp -d "$dir/.rex-update.XXXXXX" 2>/dev/null) || fail "could not create a temp dir beside $dest"
trap 'rm -rf "$work"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
curl -fsSL --connect-timeout 20 --retry 2 -o "$work/manifest.json" "$url" || fail "could not download the release manifest"
exts=""
if command -v tar >/dev/null 2>&1; then exts="tar.gz"; fi
if command -v unzip >/dev/null 2>&1; then exts="$exts zip"; fi
[ -n "$exts" ] || fail "tar or unzip is required"
if py=$(find_verified_bin python3); then
  "$py" -I -c '
import json, sys
m = json.load(open(sys.argv[1]))
os_, arch, exts = sys.argv[2], sys.argv[3], sys.argv[4:]
arts = [a for a in (m.get("artifacts") or []) if a.get("os") == os_ and a.get("arch") == arch]
for ext in exts:
    for a in arts:
        if str(a.get("filename") or a.get("downloadUrl") or "").endswith("." + ext):
            print(m.get("version") or ""); print(a.get("sha256") or ""); print(a.get("downloadUrl") or "")
            sys.exit(0)
sys.exit(1)
' "$work/manifest.json" "$os" "$arch" $exts >"$work/pick" || fail "no $os-$arch archive in the release manifest"
elif nd=$(find_verified_bin node); then
  "$nd" -e '
const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const [os, arch, ...exts] = process.argv.slice(2);
const arts = (m.artifacts || []).filter((a) => a.os === os && a.arch === arch);
for (const ext of exts) for (const a of arts) {
  if (String(a.filename || a.downloadUrl || "").endsWith("." + ext)) {
    console.log(m.version || ""); console.log(a.sha256 || ""); console.log(a.downloadUrl || ""); process.exit(0);
  }
}
process.exit(1);
' "$work/manifest.json" "$os" "$arch" $exts >"$work/pick" || fail "no $os-$arch archive in the release manifest"
elif jqx=$(find_verified_bin jq); then
  "$jqx" -r --arg os "$os" --arg arch "$arch" --arg exts "$exts" '
    . as $m | [ ($exts | split(" ") | map(select(. != "")))[] as $e | ($m.artifacts // [])[]
      | select(.os == $os and .arch == $arch and (((.filename // .downloadUrl) // "") | endswith("." + $e))) ]
    | if length == 0 then error("none") else .[0] as $a | ($m.version // ""), ($a.sha256 // ""), ($a.downloadUrl // "") end
  ' "$work/manifest.json" >"$work/pick" 2>/dev/null || fail "no $os-$arch archive in the release manifest"
else
  fail "a verified (non-shim) python3, node, or jq is required to read the release manifest"
fi
version=$(sed -n '1p' "$work/pick")
sha=$(sed -n '2p' "$work/pick" | tr 'ABCDEF' 'abcdef')
dl=$(sed -n '3p' "$work/pick")
[ -n "$version" ] || fail "the release manifest has no version"
case "$sha" in ''|*[!0-9a-f]*) fail "the release manifest has no valid SHA-256" ;; esac
[ "$(printf '%s' "$sha" | wc -c | tr -d ' ')" = 64 ] || fail "the release manifest has no valid SHA-256"
case "$dl" in *.tar.gz) kind=tar ;; *.zip) kind=zip ;; *) fail "unknown archive type" ;; esac
current=""
if [ -x "$dest" ] && "$dest" version </dev/null >"$work/current-version" 2>/dev/null; then current=$(rex_version "$work/current-version"); fi
if [ -n "$current" ] && [ "$current" = "$version" ]; then printf 'rex is already at %s\n' "$version"; printf 'version=%s\n' "$version"; exit 0; fi
curl -fsSL --connect-timeout 20 --retry 2 -o "$work/archive" "$dl" || fail "download failed; $dest was not changed"
if command -v shasum >/dev/null 2>&1; then got=$(shasum -a 256 "$work/archive" | awk '{ print $1 }')
elif command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$work/archive" | awk '{ print $1 }')
elif command -v openssl >/dev/null 2>&1; then got=$(openssl dgst -sha256 "$work/archive" | sed 's/.*= *//')
else fail "no SHA-256 tool (shasum, sha256sum, or openssl); $dest was not changed"
fi
[ "$got" = "$sha" ] || fail "SHA-256 mismatch for the downloaded archive; $dest was not changed"
mkdir "$work/x" || fail "could not create an extraction dir"
if [ "$kind" = tar ]; then tar -xzf "$work/archive" -C "$work/x" || fail "could not extract the archive; $dest was not changed"
else unzip -q "$work/archive" -d "$work/x" || fail "could not extract the archive; $dest was not changed"
fi
new=$(find "$work/x" -type f -name rex | sed -n '1p')
[ -n "$new" ] || fail "the archive has no rex binary; $dest was not changed"
chmod 755 "$new" || fail "could not mark the new binary executable"
"$new" version </dev/null >"$work/staged-version" 2>/dev/null || fail "the downloaded rex does not run; $dest was not changed"
# The staged binary must be the release the manifest names, or a stale archive could pass as new.
staged=$(rex_version "$work/staged-version" | cut -c 1-200)
if [ "$staged" != "$version" ]; then
  fail "the downloaded rex reports '$\{staged:-no version}', not $version from the release manifest; $dest was not changed"
fi
# The destination must still be the file this run started with, still a writable executable: never
# recreate a removed rex, overwrite one that something else replaced, or undo a permission change.
if [ ! -f "$dest" ] || [ -L "$dest" ] || [ ! -w "$dest" ] || [ ! -x "$dest" ] || [ "$(identity "$dest")" != "$dest_id" ]; then
  fail "$dest was removed, replaced, or changed permissions during the update; nothing was changed"
fi
mv -f "$new" "$dest" || fail "could not replace $dest"
printf 'installed rex %s at %s\n' "$version" "$dest"
printf 'version=%s\n' "$version"
`;

/**
 * Fixed POSIX script that installs a Rex release archive. Positional arguments:
 * `$1` manifest URL, `$2` os, `$3` arch, `$4` destination path. Downloads beside the destination so
 * the final `mv` is an atomic rename, and leaves the destination untouched on any failure.
 */
export function buildRexArchiveUpdateScript(): string {
  return ARCHIVE_SCRIPT;
}

const REMOTE_WRAPPER = SH_COMMON + sh`
# rex-pack update remote wrapper. Arguments: NONCE TIMEOUT_SECS CWD EXPECT_HOST_ID COMMAND [ARG]...
# Runs COMMAND off the pane's terminal in its own process group with a host-side watchdog, so the
# child (and every process in its group) dies on time, or on cancellation, even if the Rex connection
# that started it is gone. Nothing runs unless that private group can be set up. With EXPECT_HOST_ID,
# the command only runs after this host's own Rex server reports that exact host ID. Prints framed,
# redacted, size-bounded stdout and stderr, the guard verdict (if any), and the exit status.
nonce=$1; secs=$2; cwd=$3; expect_host=$4
shift 4
case "$nonce" in ''|*[!A-Za-z0-9]*) echo "rex-pack update: bad nonce" >&2; exit 2 ;; esac
case "$secs" in ''|*[!0-9]*) secs=180 ;; esac
# Everything here concerns this machine's own Rex server, never one an inherited REX_SERVER names.
unset REX_SERVER
work=$(mktemp -d 2>/dev/null || mktemp -d -t rpupd 2>/dev/null) || work=""
if [ -z "$work" ] || [ ! -d "$work" ]; then echo "rex-pack update: could not create a temp dir" >&2; exit 3; fi
rc=0; to=false; host_check=ok; cancelled=false; pid=""
: >"$work/out"; : >"$work/err"

rp() {
  if command -v realpath >/dev/null 2>&1 && realpath "$1" 2>/dev/null; then return 0; fi
  if readlink -f "$1" 2>/dev/null; then return 0; fi
  printf '%s\n' "$1"
}
# verified_tool NAME: the absolute path of NAME on PATH, unless it or its resolved path is a
# version-manager shim (or mise itself).
verified_tool() {
  v_p=$(command -v "$1" 2>/dev/null) || return 1
  case "$v_p" in /*) ;; *) return 1 ;; esac
  v_r=$(rp "$v_p")
  for v_x in "$v_p" "$v_r"; do
    case "$v_x" in */mise/shims/*|*/mise/command-wrappers/*|*/rtx/shims/*|*/asdf/shims/*|*/.asdf/shims/*) return 1 ;; esac
  done
  case "$v_r" in */mise|*/rtx) return 1 ;; esac
  printf '%s\n' "$v_p"
}
sig_tree() { [ -n "$pid" ] && kill -"$1" -"$pid" 2>/dev/null; return 0; }
alive() { [ -n "$pid" ] && kill -0 -"$pid" 2>/dev/null; }
# on_cancel: HUP, INT, or TERM. TERM goes to the whole group at once, and the grace timer starts at
# the same moment, so the group is KILLed 5 seconds later even if the direct child ignores TERM.
grace=""
on_cancel() {
  cancelled=true
  sig_tree TERM
  if [ -z "$grace" ] && [ -n "$pid" ]; then
    ( sleep 5; kill -KILL -"$pid" 2>/dev/null ) </dev/null >/dev/null 2>&1 &
    grace=$!
  fi
}

if [ -n "$expect_host" ]; then
  host_check=missing
  hc_rex=$(verified_tool rex) || hc_rex=""
  if [ -n "$hc_rex" ]; then
    "$hc_rex" server status --json --autostart=false </dev/null >"$work/hs" 2>/dev/null &
    hc_pid=$!
    ( sleep 15; kill -KILL "$hc_pid" 2>/dev/null ) </dev/null >/dev/null 2>&1 &
    hc_dog=$!
    if wait "$hc_pid"; then
      hc_id=$(tr ',{}[' '\n\n\n\n' <"$work/hs" | sed -n 's/^[[:space:]]*"host_id"[[:space:]]*:[[:space:]]*"\([^"]*\)"[[:space:]]*$/\1/p' | sed -n '1p')
      if [ -z "$hc_id" ]; then host_check=missing
      elif [ "$hc_id" = "$expect_host" ]; then host_check=ok
      else host_check=mismatch
      fi
    fi
    kill "$hc_dog" 2>/dev/null
  fi
fi

# start_in_group METHOD OUT ERR CMD...: start CMD in the background as the leader of a new process
# group (shell job control, setsid, perl, or python3), with stdin closed. Sets pid.
start_in_group() {
  s_m=$1; s_o=$2; s_e=$3; shift 3
  case "$s_m" in
    setm) set -m 2>/dev/null; "$@" </dev/null >"$s_o" 2>"$s_e" & pid=$!; set +m 2>/dev/null ;;
    setsid) "$sg_tool" "$@" </dev/null >"$s_o" 2>"$s_e" & pid=$! ;;
    perl) "$sg_tool" -e 'setpgrp(0, 0) or exit 97; exec { $ARGV[0] } @ARGV or exit 127' -- "$@" </dev/null >"$s_o" 2>"$s_e" & pid=$! ;;
    python3) "$sg_tool" -I -c 'import os, sys
os.setpgid(0, 0)
os.execvp(sys.argv[1], sys.argv[1:])' "$@" </dev/null >"$s_o" 2>"$s_e" & pid=$! ;;
  esac
}
# leads_group METHOD: the started process leads its own group. Job control makes the group before
# the child runs; setsid, perl, and python3 make it a moment later, so they get one more look.
leads_group() {
  if kill -0 -"$pid" 2>/dev/null; then return 0; fi
  [ "$1" != setm ] && kill -0 "$pid" 2>/dev/null || return 1
  sleep 1
  kill -0 -"$pid" 2>/dev/null
}
# Find a way to give the command a private process group, tried on a harmless sleep first.
grp_method=""; sg_tool=""
for m in setm setsid perl python3; do
  case "$m" in
    setm) sg_tool="" ;;
    *) sg_tool=$(verified_tool "$m") || continue ;;
  esac
  start_in_group "$m" /dev/null /dev/null sleep 5
  if leads_group "$m"; then grp_method=$m; fi
  kill -KILL -"$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null
  wait "$pid" 2>/dev/null
  pid=""
  if [ -n "$grp_method" ]; then break; fi
done

if [ "$host_check" != ok ]; then
  rc=125
  echo "rex-pack update: this host's Rex server did not confirm the expected host ID; nothing was run" >"$work/err"
elif [ -z "$grp_method" ]; then
  rc=125
  echo "rex-pack update: could not run the command in its own process group, so it could not be supervised; nothing was run" >"$work/err"
elif [ -n "$cwd" ] && ! cd "$cwd" 2>"$work/err"; then
  rc=126
else
  # Output is bounded while it is collected: each stream keeps only its last bytes.
  o_sink="$work/out"; e_sink="$work/err"; r_out=""; r_err=""
  if mkfifo "$work/o.fifo" "$work/e.fifo" 2>/dev/null; then
    tail -c ${OUTPUT_TAIL_BYTES} <"$work/o.fifo" >"$work/out" 2>/dev/null &
    r_out=$!
    tail -c ${OUTPUT_TAIL_BYTES} <"$work/e.fifo" >"$work/err" 2>/dev/null &
    r_err=$!
    o_sink="$work/o.fifo"; e_sink="$work/e.fifo"
  fi
  RP_GUARD_FILE="$work/guard"
  export RP_GUARD_FILE
  trap 'on_cancel' HUP INT TERM
  start_in_group "$grp_method" "$o_sink" "$e_sink" "$@"
  unset RP_GUARD_FILE
  if ! leads_group "$grp_method" && kill -0 "$pid" 2>/dev/null; then
    # Running, but not in a group of its own: it cannot be supervised, so stop it now.
    kill -TERM "$pid" 2>/dev/null; sleep 1; kill -KILL "$pid" 2>/dev/null
    echo "rex-pack update: the command did not get its own process group; it was stopped" >>"$work/sup"
  fi
  set -m 2>/dev/null
  ( sleep "$secs"; : >"$work/timedout"; sig_tree TERM; sleep 5; sig_tree KILL ) </dev/null >/dev/null 2>&1 &
  dog=$!
  set +m 2>/dev/null
  wait "$pid"; rc=$?
  while kill -0 "$pid" 2>/dev/null; do wait "$pid"; rc=$?; done
  if [ -f "$work/timedout" ]; then
    # The watchdog fired: let it finish the KILL escalation even though the direct child is gone
    # (a descendant may ignore TERM), then make sure nothing in the group survives.
    wait "$dog" 2>/dev/null
    n=0
    while alive && [ "$n" -lt 10 ]; do sig_tree KILL; sleep 1; n=$((n + 1)); done
    to=true; rc=124
  else
    kill -TERM -"$dog" 2>/dev/null || kill -TERM "$dog" 2>/dev/null
    if [ "$cancelled" = true ]; then
      # Cancelled (HUP, INT, or TERM): TERM and the grace timer went out from the trap, so the
      # direct child is already gone; give any descendants the rest of the grace period, then KILL
      # whatever is left and stop the timer.
      sig_tree TERM
      n=0
      while alive && [ "$n" -lt 5 ]; do sleep 1; n=$((n + 1)); done
      n=0
      while alive && [ "$n" -lt 10 ]; do sig_tree KILL; sleep 1; n=$((n + 1)); done
      if [ -n "$grace" ]; then kill "$grace" 2>/dev/null; wait "$grace" 2>/dev/null; fi
      if [ "$rc" = 0 ]; then rc=143; fi
    fi
  fi
  trap - HUP INT TERM
  # The readers end when the last writer closes; never wait on them for long.
  if [ -n "$r_out" ]; then
    ( sleep 5; kill "$r_out" "$r_err" 2>/dev/null ) </dev/null >/dev/null 2>&1 &
    r_dog=$!
    wait "$r_out" 2>/dev/null; wait "$r_err" 2>/dev/null
    kill "$r_dog" 2>/dev/null
  fi
  if [ -s "$work/sup" ]; then cat "$work/sup" >>"$work/err"; rc=125; fi
fi
# Bound and redact on this host, before anything reaches Rex scrollback.
tail -c ${OUTPUT_TAIL_BYTES} "$work/out" | redact >"$work/out.tail"
tail -c ${OUTPUT_TAIL_BYTES} "$work/err" | redact >"$work/err.tail"
printf '{"exitCode":%s,"timedOut":%s,"hostCheck":"%s"}' "$rc" "$to" "$host_check" >"$work/meta"
frame "$nonce"o "$work/out.tail"
frame "$nonce"e "$work/err.tail"
if [ -s "$work/guard" ]; then frame "$nonce"g "$work/guard"; fi
frame "$nonce"x "$work/meta"
rm -rf "$work"
exit "$rc"
`;

/** The fixed wrapper `RexRemoteRunner` runs in each temporary Rex session. */
export function buildRemoteWrapperScript(): string {
  return REMOTE_WRAPPER;
}

// ---------------------------------------------------------------------------------------------------
// Frames

const frameMarkers = (nonce: string): [string, string] => [`__RP_UPD_BEGIN_${nonce}__`, `__RP_UPD_END_${nonce}__`];

/**
 * Decode the last complete frame for `nonce` in captured output. Shell banners and other noise around
 * the frame are ignored, and every whitespace character inside it (hard-wrapped base64, terminal
 * soft wraps, CRs) is dropped before decoding. Returns null for a missing or damaged frame.
 */
export function extractFramedText(output: string, nonce: string): string | null {
  const [begin, end] = frameMarkers(nonce);
  const endIdx = output.lastIndexOf(end);
  if (endIdx < 0) return null;
  const beginIdx = output.lastIndexOf(begin, endIdx);
  if (beginIdx < 0) return null;
  const body = output.slice(beginIdx + begin.length, endIdx).replace(/\s+/g, "");
  if (body.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(body)) return null;
  const bytes = Buffer.from(body, "base64");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Parse the JSON document in the last complete frame for `nonce`, or null when absent or damaged. */
export function extractFramedJson(output: string, nonce: string): unknown {
  const text = extractFramedText(output, nonce);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function newNonce(): string {
  return randomBytes(8).toString("hex");
}

// ---------------------------------------------------------------------------------------------------
// Probe output -> inventory

type Raw = Record<string, unknown>;

const isObj = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const bool = (v: unknown): boolean => v === true;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** One active-job group: its stored provider, its worker name (null when none), and how many. */
export type JobPair = [provider: string | null, worker: string | null, count: number];

export interface JobCheck {
  state: "ok" | "absent" | "no_sqlite" | "unreadable" | "skipped";
  /** Legacy shape: count per worker name (or provider when there is none). */
  names: Record<string, number>;
  /** Count per (provider, worker) pair. Preferred: a job always counts against its built-in provider. */
  pairs?: JobPair[];
}

function emptyCli(probeError?: string): CliProbeInfo {
  return {
    ...(probeError === undefined ? {} : { probeError }),
    installed: false, resolvedPath: null, realPath: null, resolvedExecutable: null, npmBinaryPath: null,
    versionRaw: null, isMiseShim: false, miseTool: null,
    npmPrefix: null, currentNpmGlobalPrefix: null, npmPackage: null, npmPrefixWritable: false, brewFormula: null,
    piSelfUpdateOverride: null, isMuseLauncher: false, inUse: false, inUseReason: null, inUseUnknown: false,
  };
}

function emptyRex(os: RexServerProbeInfo["os"], arch: RexServerProbeInfo["arch"], probeError?: string): RexServerProbeInfo {
  return {
    ...(probeError === undefined ? {} : { probeError }),
    installed: false, runningVersion: null, diskVersion: null, runningBinaryPath: null, pathBinaryPath: null,
    stableLinkPath: null, instanceId: null, hostId: null, channel: null, os, arch, isRexAppManaged: false,
    brewFormula: null, isSystemPackage: false, binaryWritable: false, binaryMatchesRunning: false,
    serviceManager: "unknown", serviceVerified: false, activeSessions: null, sessionStateUnknown: true,
  };
}

const OS_VALUES = ["darwin", "linux", "freebsd", "unknown"] as const;
const ARCH_VALUES = ["arm64", "amd64", "unknown"] as const;
const SERVICE_VALUES: readonly RexServiceManager[] = ["launchd", "systemd-user", "rex-app", "none", "unknown"];

function pick<T extends string>(values: readonly T[], v: unknown, fallback: T): T {
  return typeof v === "string" && (values as readonly string[]).includes(v) ? (v as T) : fallback;
}

/** A job's stored provider (its adapter) counts only against the target running that canonical CLI. */
function providerMatchesTarget(provider: string, target: TargetSpec): boolean {
  return providersOf(target).includes(provider.toLowerCase());
}

/**
 * Lowercase providers (canonical CLI adapters) whose jobs count against a target: its own CLI, plus
 * every other CLI folded into it because they share one installation.
 */
function providersOf(target: TargetSpec): string[] {
  const own = !target.customWrapper && target.cli !== null ? [target.cli] : [];
  const merged = (target as ScopedTargetSpec).providers ?? [];
  return [...new Set([...own, ...merged].map((p) => p.toLowerCase()).filter(Boolean))];
}

/**
 * A target with the worker names whose jobs count against it, fixed against the full target list.
 * A target's own ID is one of its worker names unless another target claims that name as a worker
 * alias (`workers.codex.use = "pi"`: a job for worker `codex` runs Pi, so it marks only Pi busy).
 */
export type ScopedTargetSpec = TargetSpec & {
  workerNames?: readonly string[];
  /** Extra providers that count against this target (CLIs folded into it on a shared installation). */
  providers?: readonly string[];
};

/**
 * Attach `workerNames` to every target, using the whole list to find retargeted IDs. Targets that
 * already carry worker names (scoped against a fuller list) keep them.
 */
export function withWorkerNames<T extends TargetSpec>(targets: T[]): Array<T & { workerNames: readonly string[] }> {
  const claimed = new Map<string, string>();
  for (const t of targets) for (const a of t.aliases) claimed.set(a.toLowerCase(), t.id);
  return targets.map((t) => {
    const existing = (t as ScopedTargetSpec).workerNames;
    if (existing) return { ...t, workerNames: [...existing] };
    const owner = claimed.get(t.id.toLowerCase());
    const own = owner === undefined || owner === t.id ? [t.id] : [];
    return { ...t, workerNames: [...own, ...t.aliases] };
  });
}

/** Lowercase worker names that count against a target. */
function workerNamesOf(target: TargetSpec): string[] {
  const scoped = (target as ScopedTargetSpec).workerNames;
  return (scoped ?? [target.id, ...target.aliases]).map((n) => n.toLowerCase());
}

/** A job's worker name counts only against the target's own worker names. */
function workerMatchesTarget(worker: string, target: TargetSpec): boolean {
  return workerNamesOf(target).includes(worker.toLowerCase());
}

/** Legacy rows carry one name that can be either a worker name or a provider. */
function jobMatchesTarget(name: string, target: TargetSpec): boolean {
  return workerMatchesTarget(name, target) || providerMatchesTarget(name, target);
}

/**
 * Active jobs that count against a target: a provider only against the canonical CLI adapter, a
 * worker name only against the target's worker names (a retargeted worker name such as `codex` with
 * `use = "pi"` is never read as the Codex provider, nor a `codex` provider as Pi's worker alias).
 */
function jobCountForTarget(jobs: JobCheck, target: TargetSpec): number {
  let count = 0;
  if (jobs.pairs) {
    for (const [provider, worker, n] of jobs.pairs) {
      if ((provider && providerMatchesTarget(provider, target)) || (worker && workerMatchesTarget(worker, target))) count += n;
    }
    return count;
  }
  for (const [name, n] of Object.entries(jobs.names)) if (jobMatchesTarget(name, target)) count += n;
  return count;
}

function parsePairs(v: unknown): JobPair[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: JobPair[] = [];
  for (const p of v) {
    if (!Array.isArray(p) || typeof p[2] !== "number") continue;
    out.push([str(p[0]), str(p[1]), p[2]]);
  }
  return out;
}

/** Add one active job to a JobCheck under construction. */
function addJob(names: Record<string, number>, pairs: Map<string, JobPair>, provider: string | null, worker: string | null): void {
  const name = worker || provider;
  if (name) names[name] = (names[name] ?? 0) + 1;
  if (!provider && !worker) return;
  const key = `${provider ?? ""}\t${worker ?? ""}`;
  const pair = pairs.get(key);
  if (pair) pair[2]++;
  else pairs.set(key, [provider || null, worker || null, 1]);
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "es"}`;
}

/** Turn the probe's raw JSON into inventory. `jobs` overrides the probe's own job check (local hosts). */
export function inventoryFromProbe(
  raw: unknown, targets: TargetSpec[], hostLabel: string, opts: { jobs?: JobCheck; ownSessions?: number } = {},
): HostInventory {
  if (!isObj(raw) || raw.v !== 1 || !isObj(raw.clis)) {
    return failedInventory(targets, hostLabel, "the host probe returned no readable result");
  }
  const os = pick(OS_VALUES, raw.os, "unknown");
  const arch = pick(ARCH_VALUES, raw.arch, "unknown");
  const ps = isObj(raw.ps) ? raw.ps : {};
  const psOk = ps.ok === true;
  const counts = isObj(ps.counts) ? ps.counts : {};
  let jobs: JobCheck;
  if (opts.jobs) jobs = opts.jobs;
  else {
    const rj = isObj(raw.jobs) ? raw.jobs : {};
    const state = pick(["ok", "absent", "no_sqlite", "unreadable", "skipped"] as const, rj.state, "unreadable");
    const names: Record<string, number> = {};
    if (isObj(rj.names)) for (const [k, v] of Object.entries(rj.names)) if (typeof v === "number") names[k] = v;
    const pairs = parsePairs(rj.pairs);
    jobs = pairs ? { state, names, pairs } : { state, names };
  }

  const clis: Record<string, CliProbeInfo> = {};
  for (const target of withWorkerNames(targets)) {
    if (target.kind !== "cli") continue;
    const c = raw.clis[target.id];
    if (!isObj(c)) {
      clis[target.id] = emptyCli("the probe did not report this target");
      continue;
    }
    const processes = num(counts[target.id]) ?? 0;
    const jobCount = jobCountForTarget(jobs, target);
    const reasons: string[] = [];
    if (processes > 0) reasons.push(`${plural(processes, "running process")}`);
    if (jobCount > 0) reasons.push(`${jobCount} active rex-pack job${jobCount === 1 ? "" : "s"}`);
    clis[target.id] = {
      installed: bool(c.installed),
      resolvedPath: str(c.resolvedPath),
      realPath: str(c.realPath),
      resolvedExecutable: str(c.resolvedExecutable),
      npmBinaryPath: str(c.npmBinaryPath),
      versionRaw: c.versionRaw === null || c.versionRaw === undefined ? null : redactSecrets(String(c.versionRaw)),
      isMiseShim: bool(c.isMiseShim),
      miseTool: str(c.miseTool),
      npmPrefix: str(c.npmPrefix),
      currentNpmGlobalPrefix: str(c.currentNpmGlobalPrefix),
      npmPackage: str(c.npmPackage),
      npmPrefixWritable: bool(c.npmPrefixWritable),
      brewFormula: str(c.brewFormula),
      piSelfUpdateOverride: str(c.piSelfUpdateOverride),
      isMuseLauncher: bool(c.isMuseLauncher),
      inUse: reasons.length > 0,
      inUseReason: reasons.length > 0 ? reasons.join(", ") : null,
      // An existing jobs database nobody could read may hold a waiting job with no process yet.
      inUseUnknown: !psOk || jobs.state === "unreadable" || jobs.state === "no_sqlite",
      ...(bool(c.customWrapper) ? { customWrapper: true } : {}),
    };
  }

  let rexServer = emptyRex(os, arch, "not probed");
  let hostId: string | null = null;
  if (isObj(raw.rex)) {
    const r = raw.rex;
    hostId = str(r.hostId);
    const sessions = num(r.sessionCount);
    const statusOk = r.statusOk === true;
    rexServer = {
      installed: bool(r.installed),
      runningVersion: str(r.runningVersion),
      diskVersion: str(r.diskVersion),
      runningBinaryPath: str(r.runningBinaryPath),
      pathBinaryPath: str(r.pathBinaryPath),
      stableLinkPath: str(r.stableLinkPath),
      instanceId: str(r.instanceId),
      hostId,
      channel: str(r.channel),
      os,
      arch,
      isRexAppManaged: bool(r.isRexAppManaged),
      brewFormula: str(r.brewFormula),
      isSystemPackage: bool(r.isSystemPackage),
      binaryWritable: bool(r.binaryWritable),
      binaryMatchesRunning: bool(r.binaryMatchesRunning),
      serviceManager: pick(SERVICE_VALUES, r.serviceManager, "unknown"),
      serviceVerified: r.serviceVerified === true,
      activeSessions: sessions === null ? null : Math.max(0, sessions - (opts.ownSessions ?? 0)),
      sessionStateUnknown: !statusOk || sessions === null,
    };
  }
  return { hostId, hostLabel, os, arch, clis, rexServer };
}

function failedInventory(targets: TargetSpec[], hostLabel: string, error: string): HostInventory {
  const clis: Record<string, CliProbeInfo> = {};
  for (const t of targets) if (t.kind === "cli") clis[t.id] = emptyCli(error);
  return {
    hostId: null, hostLabel, os: "unknown", arch: "unknown", clis,
    rexServer: emptyRex("unknown", "unknown", error), probeError: error,
  };
}

/** FLAGS: d = check the jobs database on the host, l = the coordinator's own machine. */
function probeArgs(nonce: string, flags: string, targets: TargetSpec[]): string[] {
  const args = [nonce, flags || "0"];
  for (const t of targets) {
    args.push(t.id, t.kind, t.cli ?? "-", t.command, t.customWrapper ? "1" : "0");
  }
  return args;
}

/**
 * Read the local jobs database without writing to it. Every active job counts under its stored
 * provider and its worker name; legacy schemas only have `provider`.
 */
export function localActiveJobs(dbPath = join(stateRoot(), "jobs.sqlite")): JobCheck {
  if (!existsSync(dbPath)) return { state: "absent", names: {}, pairs: [] };
  const done = (names: Record<string, number>, pairs: Map<string, JobPair>): JobCheck =>
    ({ state: "ok", names, pairs: [...pairs.values()] });
  try {
    const store = Store.readOnly(dbPath);
    try {
      const names: Record<string, number> = {};
      const pairs = new Map<string, JobPair>();
      for (const job of store.list()) {
        if ((ACTIVE_JOB_STATUSES as readonly string[]).includes(job.status)) addJob(names, pairs, job.provider ?? null, job.worker_name ?? null);
      }
      return done(names, pairs);
    } finally {
      store.close();
    }
  } catch { /* fall through to a raw read for older or partly unreadable rows */ }
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 3000 });
    try {
      const cols = new Set(db.prepare("PRAGMA table_info(jobs)").all().map((c) => String(c.name)));
      if (!cols.has("status") || !cols.has("provider")) return { state: "unreadable", names: {} };
      const workerExpr = cols.has("worker_name") ? "worker_name" : "NULL";
      const placeholders = ACTIVE_JOB_STATUSES.map(() => "?").join(", ");
      const rows = db.prepare(`SELECT provider, ${workerExpr} AS worker FROM jobs WHERE status IN (${placeholders})`)
        .all(...ACTIVE_JOB_STATUSES);
      const names: Record<string, number> = {};
      const pairs = new Map<string, JobPair>();
      for (const row of rows) {
        addJob(names, pairs, typeof row.provider === "string" ? row.provider : null, typeof row.worker === "string" ? row.worker : null);
      }
      return done(names, pairs);
    } finally {
      db.close();
    }
  } catch {
    return { state: "unreadable", names: {} };
  }
}

/** Whether any active job in a JobCheck counts against the target. */
export function jobsUseTarget(jobs: JobCheck, target: TargetSpec): boolean {
  return jobCountForTarget(jobs, target) > 0;
}

// ---------------------------------------------------------------------------------------------------
// Local children

const EMPTY_RESULT = (started: number, extra: Partial<ExecResult> = {}): ExecResult => ({
  exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: false, durationMs: Date.now() - started, ...extra,
});

class TailBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  private readonly cap: number;
  constructor(cap: number) {
    this.cap = cap;
  }
  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > this.cap && this.chunks.length > 1) this.size -= this.chunks.shift()!.length;
  }
  text(): string {
    const all = Buffer.concat(this.chunks);
    return all.subarray(Math.max(0, all.length - this.cap)).toString("utf8");
  }
}

/**
 * Run one command as a supervised process group: stdin closed, output kept (last 256 KiB per stream),
 * and the whole group killed on timeout or abort.
 */
export function runSupervisedCommand(
  file: string, args: string[], opts: { env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number; signal?: AbortSignal },
): Promise<ExecResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    if (opts.signal?.aborted) return resolve(EMPTY_RESULT(started, { aborted: true }));
    let sup: SupervisedChild;
    try {
      sup = spawnSupervised(file, args, { cwd: opts.cwd, env: opts.env, pipeStdin: false });
    } catch (error) {
      return resolve(EMPTY_RESULT(started, { stderr: String(error) }));
    }
    const out = new TailBuffer(OUTPUT_TAIL_BYTES);
    const err = new TailBuffer(OUTPUT_TAIL_BYTES);
    let finished = false;
    let timedOut = false;
    let aborted = false;
    let code: number | null = null;
    let spawnError: string | undefined;
    let drain: NodeJS.Timeout | undefined;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (drain) clearTimeout(drain);
      opts.signal?.removeEventListener("abort", onAbort);
      sup.stdout.removeAllListeners("data");
      sup.stderr.removeAllListeners("data");
      sup.stdout.resume();
      sup.stderr.resume();
      void sup.reap().catch(() => {}).finally(() => {
        sup.stdout.destroy();
        sup.stderr.destroy();
        resolve({
          exitCode: timedOut || aborted ? null : code,
          stdout: out.text(),
          stderr: spawnError ? `${err.text()}${spawnError}` : err.text(),
          timedOut,
          aborted,
          durationMs: Date.now() - started,
        });
      });
    };
    const onAbort = (): void => {
      aborted = true;
      finish();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      finish();
    }, Math.max(1, opts.timeoutMs));
    sup.child.on("error", (e) => { spawnError = String(e); });
    sup.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    sup.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    sup.stdout.on("error", () => {});
    sup.stderr.on("error", () => {});
    let ended = 0;
    let commandDone = false;
    const streamEnded = (): void => {
      ended++;
      if (ended === 2 && commandDone) finish();
    };
    sup.stdout.on("end", streamEnded);
    sup.stderr.on("end", streamEnded);
    void sup.ended.then((status) => {
      code = status;
      commandDone = true;
      if (ended === 2) finish();
      else drain = setTimeout(finish, 150);
    });
  });
}

function childEnv(base: NodeJS.ProcessEnv, changes: Record<string, string | null> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!k.startsWith("REX_PACK_") && v !== undefined) env[k] = v;
  for (const [k, v] of Object.entries({ ...NONINTERACTIVE_ENV, ...changes })) {
    if (v === null) delete env[k];
    else env[k] = v;
  }
  return env;
}

/** A RexExec that runs the local `rex` CLI as a supervised child. */
export function localRexExec(opts: { rexPath?: string; env?: NodeJS.ProcessEnv } = {}): RexExec {
  return {
    runRex(args, o = {}) {
      return runSupervisedCommand(opts.rexPath ?? "rex", args, {
        env: childEnv(opts.env ?? process.env, o.env ?? {}), cwd: homedir(), timeoutMs: o.timeoutMs ?? 30_000,
        ...(o.signal ? { signal: o.signal } : {}),
      });
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// Rex server restart

export interface RestartDeps {
  /** Run `rex` against the target host (already scoped with `-S` for a remote host). */
  rex(args: string[], opts: { timeoutMs: number; signal?: AbortSignal }): Promise<ExecResult>;
  /** Run a command on the target host (for the supervisor handoff). */
  exec(action: ExecAction, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<ExecResult>;
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
  now?(): number;
  pollIntervalMs?: number;
  /**
   * Remote hosts: stop or restart the server from the host itself, bound to the verified server. On
   * the host, with REX_SERVER unset, the host ID and the previous instance ID are checked, and only
   * then is the restart handed to the supervisor or the idle stop scheduled through it (so it runs
   * after the temporary session that scheduled it is gone). A route that changes between hosts can
   * therefore never carry the stop to another server. Without it, `rex` is used directly, which is
   * only safe where `rex` reaches the machine-local server (the local runner).
   */
  boundRestart?(req: BoundRestartRequest): Promise<BoundRestartStart>;
  /** Read (and remove) the outcome a scheduled idle stop left on the host, or null when there is none. */
  readBoundStopResult?(token: string, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<BoundStopOutcome | null>;
  /** Wait this long after scheduling an idle stop before polling, so status polls do not race it. */
  boundStopQuietMs?: number;
  /**
   * Local path: check again, live and right before stopping, that the loaded service still owns the
   * running instance and will start it again after a clean stop (the plan's `serviceVerified` was
   * read before the update and can be stale). Anything but true leaves the server running. Without
   * it the local path never stops the server.
   */
  verifyService?(req: ServiceVerifyRequest): Promise<boolean>;
}

export interface ServiceVerifyRequest {
  previousInstanceId: string;
  serviceManager: RexServiceManager;
  /** The host the server must still report, when known. */
  expectedHostId?: string | null;
  /** The PID the server reported just before this check, when known: the supervisor must own it. */
  pid?: number | null;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface BoundRestartRequest {
  /** idle-stop: `server stop --if-idle` once no session is open. restart: supervisor restart now. */
  mode: "idle-stop" | "restart";
  expectedHostId: string | null;
  previousInstanceId: string;
  serviceManager: RexServiceManager;
  timeoutMs: number;
  /**
   * idle-stop: the scheduled stop must run within this long, or not at all (it gets an expiry on the
   * host), so it never acts after the target's deadline.
   */
  stopWithinMs?: number;
  /**
   * idle-stop: the same limit as an absolute time on the restart's own clock (`RestartDeps.now`).
   * The runner anchors it to a reading of the host's clock taken before anything is scheduled, so
   * time spent setting up the scheduling session can never move the host's expiry later.
   */
  stopByMs?: number;
  signal?: AbortSignal;
}

export interface BoundRestartStart {
  /**
   * scheduled: the idle stop was scheduled on the verified server. handed_off: the supervisor restart
   * was started (or the connection dropped as it was). busy: another session is open. mismatch: the
   * host or instance is not the verified one. unsupported: no verified supervisor tool on the host.
   * too_late: too little time is left before the target's deadline to schedule the stop.
   * clock_unknown: the host's clock could not be read before scheduling, so no safe expiry exists.
   */
  status: "scheduled" | "handed_off" | "busy" | "mismatch" | "unsupported" | "too_late" | "clock_unknown" | "failed" | "aborted";
  note: string | null;
  /** Identifies a scheduled idle stop's outcome on the host. */
  token: string | null;
}

/**
 * refused: Rex's own idle refusal. error: the stop failed for any other reason (for example a lost
 * connection). expired: the job reached its expiry before it could stop the server.
 */
export type BoundStopOutcome = "stopped" | "refused" | "mismatch" | "too_old" | "failed" | "error" | "expired";
const BOUND_STOP_OUTCOMES: readonly BoundStopOutcome[] = ["stopped", "refused", "mismatch", "too_old", "failed", "error", "expired"];

const LAUNCHD_LABEL = "com.superlogical.rex.server";

/** Supervisor command that restarts the server from outside its own process tree. */
function supervisorHandoff(manager: RexServiceManager): ExecAction | null {
  if (manager === "launchd") {
    return { kind: "argv", file: "/bin/sh", args: ["-c", `exec launchctl kickstart -k "gui/$(id -u)/${LAUNCHD_LABEL}"`] };
  }
  if (manager === "systemd-user") {
    return {
      kind: "argv",
      file: "systemd-run",
      args: ["--user", "--collect", "--quiet", "systemctl", "--user", "restart", "rex.service"],
    };
  }
  return null;
}

function parseStatus(stdout: string): RexStatusInfo | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isObj(raw)) return null;
  return {
    ...(num(raw.pid) !== null ? { pid: num(raw.pid) } : {}),
    hostId: str(raw.host_id),
    instanceId: str(raw.instance_id),
    rexVersion: str(raw.rex_version),
    sessionCount: num(raw.session_count),
    endpoint: str(raw.endpoint),
  };
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  return redactSecrets(line.replace(/^Error:\s*/i, "")).slice(0, 300);
}

/**
 * A positive refusal from `server stop --if-idle` because something is using the server. Only Rex's
 * own refusal wording counts; a bare word such as "busy" can be part of a hostname in a transport error.
 */
const IDLE_REFUSAL = /\bnot idle\b|\bserver is in use\b|\bactive sessions?\b|\bsessions? (?:are |is )?(?:running|open|active|attached)\b|\brefus(?:ed|ing) to stop\b|\bthe server has \d+ (?:sessions?|other client connections?)\b|\bother client connections?\b.*not stopped/i;
/** A lost connection, which says nothing about whether the server stopped. */
const TRANSPORT_ERROR = /connection (?:reset|refused|closed|lost|aborted)|broken pipe|\bEOF\b|unexpected end|transport|disconnect|socket (?:closed|hang up)|ECONNRESET|EPIPE|timed? ?out/i;

/** Shortest window in which a detached idle stop is still scheduled (its delay plus a status check). */
const MIN_STOP_WINDOW_MS = 5_000;

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(() => { signal?.removeEventListener("abort", done); resolve(); }, ms);
    const done = (): void => { clearTimeout(t); resolve(); };
    signal?.addEventListener("abort", done, { once: true });
  });

/**
 * Restart a Rex server safely.
 *
 * Unforced: `server stop --if-idle` is the atomic idle guard; a refusal means a session or client is
 * using the server, so nothing is interrupted. Forced: hand off to a supervisor that survives the
 * stop (launchd kickstart, or systemctl through systemd-run so it runs outside the server's tree).
 * With `deps.boundRestart` (remote hosts) both happen on the host itself, only after the host and
 * the previous instance are confirmed there. Either way, success means the pinned host answers with
 * a new instance ID and the expected version. Without a surviving supervisor the server is left
 * running and the restart is reported pending. Every call shares one deadline (`opts.timeoutMs`).
 */
export async function restartRexServer(deps: RestartDeps, opts: RestartOptions): Promise<RexRestartResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const pollMs = deps.pollIntervalMs ?? 1000;
  const deadline = now() + opts.timeoutMs;
  const remaining = (): number => Math.max(0, deadline - now());
  const budget = (cap: number): number => Math.max(1, Math.min(remaining(), cap));
  const sig = opts.signal ? { signal: opts.signal } : {};
  const result = (status: RexRestartResult["status"], note: string | null, s?: RexStatusInfo | null): RexRestartResult => ({
    status, note, instanceId: s?.instanceId ?? null, rexVersion: s?.rexVersion ?? null,
  });
  const handoff = supervisorHandoff(opts.serviceManager);
  if (handoff === null) {
    return result("restart_pending",
      "no supervisor (launchd or systemd) would start the server again, so it was left running; restart it to finish");
  }
  if (opts.serviceVerified !== true) {
    return result("restart_pending",
      "the loaded service was not verified to own the running server and restart it, so it was left running; restart it to finish");
  }
  if (!opts.previousInstanceId) {
    return result("failed", "the running server's instance ID is unknown, so a restart could not be verified; nothing was stopped");
  }
  if (remaining() <= 0) return result("failed", "timed out before the restart; nothing was stopped");

  // A scheduled idle stop leaves its outcome on the host; keep time at the end to read it back. The
  // stop itself must happen before that reserve (less a margin for the last status poll), or not at
  // all: the job on the host gets that expiry.
  const stopReserve = deps.boundRestart && deps.readBoundStopResult && !opts.forceActiveSessions
    ? Math.min(15_000, Math.floor(remaining() / 4)) : 0;
  let boundToken: string | null = null;
  const bound = async (mode: BoundRestartRequest["mode"]): Promise<RexRestartResult | null> => {
    const stopWithinMs = mode === "idle-stop" ? Math.max(0, remaining() - stopReserve - 1000) : undefined;
    if (stopWithinMs !== undefined && stopWithinMs < MIN_STOP_WINDOW_MS) {
      return result("restart_pending",
        "insufficient time remaining before target timeout to schedule stop, so the server was left running; restart it to finish");
    }
    const b = await deps.boundRestart!({
      mode, expectedHostId: opts.expectedHostId, previousInstanceId: opts.previousInstanceId!,
      serviceManager: opts.serviceManager, timeoutMs: budget(60_000),
      ...(stopWithinMs !== undefined ? { stopWithinMs, stopByMs: now() + stopWithinMs } : {}), ...sig,
    });
    const why = b.note ? `: ${firstLine(b.note)}` : "";
    switch (b.status) {
      case "aborted": return result("failed", "cancelled before the server stopped");
      case "busy": return result("skipped_active_sessions", `server is in use, so it was not stopped${why}`);
      case "mismatch": return result("failed", `the Rex server on the host is not the one that was checked; nothing was stopped${why}`);
      case "unsupported":
        return result("restart_pending", `no verified supervisor tool on the host could run the restart, so the server was left running; restart it to finish${why}`);
      case "too_late":
        return result("restart_pending",
          "insufficient time remaining before target timeout to schedule stop, so the server was left running; restart it to finish");
      case "clock_unknown":
        return result("restart_pending",
          `could not read the host's clock to give the scheduled stop a safe deadline, so the server was left running; restart it to finish${why}`);
      case "failed": return result("failed", `the restart could not be started on the host${why}`);
      default:
        boundToken = b.token;
        return null;
    }
  };

  // Local path (no bound restart): `rex` reaches this machine's own server, so confirm right before
  // acting that it is still the verified host and the exact instance the plan saw. A replacement that
  // started in the meantime is never stopped or restarted.
  if (!deps.boundRestart) {
    const res = await deps.rex(["server", "status", "--json", "--autostart=false"], { timeoutMs: budget(10_000), ...sig });
    if (res.aborted || opts.signal?.aborted) return result("failed", "cancelled before the server stopped");
    const live = res.exitCode === 0 && !res.transportError ? parseStatus(res.stdout) : null;
    if (live === null || live.instanceId === null) {
      return result("restart_pending",
        "could not confirm the local server instance before stopping it, so it was left running; restart it to finish");
    }
    if (opts.expectedHostId !== null && live.hostId !== opts.expectedHostId) {
      return result("failed", "local server host changed before stop; nothing was stopped", live);
    }
    if (live.instanceId !== opts.previousInstanceId) {
      return result("failed", "local server instance changed before stop; nothing was stopped", live);
    }
    if (remaining() <= 0) return result("failed", "timed out before the restart; nothing was stopped");
    // The supervisor evidence must be live too: a unit or agent changed since the plan (for example
    // Restart=always to on-failure) would leave the server down after a clean stop.
    let serviceOk = false;
    if (deps.verifyService) {
      try {
        serviceOk = await deps.verifyService({
          previousInstanceId: opts.previousInstanceId, serviceManager: opts.serviceManager,
          expectedHostId: opts.expectedHostId, pid: live.pid ?? null, timeoutMs: budget(30_000), ...sig,
        });
      } catch {
        serviceOk = false;
      }
    }
    if (opts.signal?.aborted) return result("failed", "cancelled before the server stopped");
    if (!serviceOk) {
      return result("restart_pending",
        "the loaded service could not be verified again, right before stopping, to own the running server and restart it, so it was left running; restart it to finish", live);
    }
    if (remaining() <= 0) return result("failed", "timed out before the restart; nothing was stopped");
  }

  if (!opts.forceActiveSessions) {
    if (deps.boundRestart) {
      const early = await bound("idle-stop");
      if (early) return early;
      // Let the scheduled stop find the server idle before anything here connects to it again.
      const quiet = Math.min(deps.boundStopQuietMs ?? 4000, remaining());
      if (quiet > 0) await sleep(quiet, opts.signal);
    } else {
      const stop = await deps.rex(["server", "stop", "--if-idle"], { timeoutMs: budget(30_000), ...sig });
      if (stop.aborted) return result("failed", "cancelled before the server stopped");
      const text = `${stop.stderr}\n${stop.stdout}`;
      // A lost connection says nothing about whether the server stopped, whatever words it contains.
      const ambiguous = stop.exitCode === null || stop.transportError !== undefined || TRANSPORT_ERROR.test(text) || !text.trim();
      if (stop.exitCode !== 0 && !ambiguous && IDLE_REFUSAL.test(text)) {
        return result("skipped_active_sessions",
          `server is in use, so it was not stopped${firstLine(stop.stderr || stop.stdout) ? `: ${firstLine(stop.stderr || stop.stdout)}` : ""}`);
      }
      if (stop.exitCode === 4 && stop.transportError === undefined && !TRANSPORT_ERROR.test(text)) {
        return result("restart_pending", "this server is too old for `server stop --if-idle`; restart it to finish");
      }
      if (stop.exitCode !== 0 && !ambiguous) {
        return result("failed", `server stop failed (exit ${stop.exitCode}): ${firstLine(stop.stderr || stop.stdout)}`);
      }
      // Exit 0, or an ambiguous disconnect (the connection can drop as the server stops): poll.
    }
  } else if (deps.boundRestart) {
    const early = await bound("restart");
    if (early) return early;
  } else {
    const ran = await deps.exec(handoff, { timeoutMs: budget(30_000), ...sig });
    if (ran.aborted) return result("failed", "cancelled during the restart handoff");
    if (ran.exitCode !== null && ran.exitCode !== 0 && !ran.transportError) {
      return result("failed", `supervisor restart failed (exit ${ran.exitCode}): ${firstLine(ran.stderr || ran.stdout)}`);
    }
    // A transport error is expected here: the server (and any session running the handoff) restarts.
  }

  const reserve = boundToken !== null && deps.readBoundStopResult ? stopReserve : 0;
  let sawOld = false;
  let sawWrongHost = false;
  let last: RexStatusInfo | null = null;
  while (true) {
    if (opts.signal?.aborted) return result("failed", "cancelled while waiting for the server to come back", last);
    const left = remaining() - reserve;
    if (left <= 0) break;
    const res = await deps.rex(["server", "status", "--json", "--autostart=false"], { timeoutMs: Math.max(1, Math.min(left, 10_000)), ...sig });
    const status = res.exitCode === 0 && !res.transportError ? parseStatus(res.stdout) : null;
    if (status) {
      last = status;
      if (opts.expectedHostId !== null && status.hostId !== opts.expectedHostId) {
        sawWrongHost = status.hostId !== null;
      } else if (status.instanceId !== null && status.instanceId !== opts.previousInstanceId) {
        const version = parseVersion(REX_SERVER_TARGET, status.rexVersion);
        if (opts.expectedVersion === null || version === opts.expectedVersion) {
          return result("restarted", null, status);
        }
        return result("failed",
          `server restarted but reports ${version ?? "an unknown version"}, expected ${opts.expectedVersion}`, status);
      } else {
        sawOld = true;
      }
    }
    if (remaining() - reserve <= 0) break;
    await sleep(Math.min(pollMs, remaining() - reserve), opts.signal);
  }
  if (boundToken !== null && deps.readBoundStopResult && !opts.signal?.aborted && remaining() > 0) {
    const outcome = await deps.readBoundStopResult(boundToken, { timeoutMs: budget(15_000), ...sig });
    if (outcome === "refused") return result("skipped_active_sessions", "server is in use, so it was not stopped", last);
    if (outcome === "mismatch") {
      return result("failed", "the Rex server on the host changed before the scheduled stop; nothing was stopped", last);
    }
    if (outcome === "too_old") {
      return result("restart_pending", "this server is too old for `server stop --if-idle`; restart it to finish", last);
    }
    if (outcome === "expired") {
      return result("restart_pending",
        "the scheduled stop reached the target's deadline before the server was idle, so it was left running; restart it to finish", last);
    }
    if (outcome === "error") {
      return result("failed", "the scheduled stop failed on the host (not an idle refusal); the old server instance is still running", last);
    }
    if (outcome === null && sawOld && last?.instanceId === opts.previousInstanceId) {
      return result("failed", "the stop scheduled on the host had not run before the restart timeout", last);
    }
  }
  if (sawWrongHost) return result("failed", "a different Rex host answered after the restart (host ID changed)", last);
  if (sawOld && last?.instanceId === opts.previousInstanceId) {
    return result("failed", "the old server instance is still running after the restart timeout", last);
  }
  return result("failed", "the server did not come back before the restart timeout", last);
}

// ---------------------------------------------------------------------------------------------------
// Shared runner behavior

const SHIM_PATH = /\/(?:mise|rtx|asdf)\/shims\/|\/\.asdf\/shims\/|\/mise\/command-wrappers\/|\/mise$/;
/** A Homebrew keg path, which `brew upgrade` replaces; read versions through the stable link instead. */
const KEG_PATH = /\/Cellar\/[^/]+\/[^/]+\//;
/** Exit code the on-host guard uses when it refuses to run the update. */
const GUARD_REFUSED_EXIT = 87;

/** Exit code of the on-host version reader when the executable is (or resolves to) a shim. */
const SHIM_REFUSED_EXIT = 97;

/** Shell helpers shared by the small on-host scripts below. */
const SH_TOOLS = sh`
rp() {
  if command -v realpath >/dev/null 2>&1 && realpath "$1" 2>/dev/null; then return 0; fi
  if readlink -f "$1" 2>/dev/null; then return 0; fi
  printf '%s\n' "$1"
}
# not_shim PATH: neither PATH nor its resolved path is a version-manager shim (or mise itself).
not_shim() {
  n_r=$(rp "$1")
  for n_x in "$1" "$n_r"; do
    case "$n_x" in */mise/shims/*|*/mise/command-wrappers/*|*/rtx/shims/*|*/asdf/shims/*|*/.asdf/shims/*) return 1 ;; esac
  done
  case "$n_r" in */mise|*/rtx) return 1 ;; esac
  return 0
}
# verified_tool NAME: the absolute, non-shim path of NAME on PATH.
verified_tool() {
  v_p=$(command -v "$1" 2>/dev/null) || return 1
  case "$v_p" in /*) ;; *) return 1 ;; esac
  not_shim "$v_p" || return 1
  printf '%s\n' "$v_p"
}
# jget KEY FILE: a top-level string or number from small JSON, without jq.
jget() {
  tr ',{}[' '\n\n\n\n' <"$2" | sed -n 's/^[[:space:]]*"'"$1"'"[[:space:]]*:[[:space:]]*"\{0,1\}\([^",]*\)"\{0,1\}[[:space:]]*$/\1/p' | sed -n '1p'
}
`;

const VERSION_READ_SCRIPT = SH_TOOLS + sh`
# rex-pack update: run EXE ARG... to read a version, but only if EXE (looked up on PATH when it has no
# slash) and its resolved path are both verified, non-shim executables. Never asks another machine.
unset REX_SERVER
p=$1; name=$1; shift
case "$p" in /*) ;; *) p=$(command -v "$p" 2>/dev/null) || { echo "rex-pack update: $name was not found" >&2; exit ${SHIM_REFUSED_EXIT}; } ;; esac
case "$p" in /*) ;; *) exit ${SHIM_REFUSED_EXIT} ;; esac
if ! not_shim "$p"; then echo "rex-pack update: $p is a version-manager shim, so it was not run" >&2; exit ${SHIM_REFUSED_EXIT}; fi
[ -f "$p" ] && [ -x "$p" ] || { echo "rex-pack update: $p is not an executable" >&2; exit ${SHIM_REFUSED_EXIT}; }
exec "$p" "$@"
`;

/**
 * Detached idle stop, run by the host's own supervisor after the session that scheduled it is gone.
 * Arguments: REX EXPECT_HOST PREV_INSTANCE RESULT_FILE DELAY_SECS EXPIRY_EPOCH [LAUNCHCTL LABEL]. It
 * stops the server only while the same host and instance are running with no session open, through
 * the machine-local socket (REX_SERVER unset), and only before EXPIRY_EPOCH (host clock, seconds), so
 * it never acts after the coordinator has given up on the target. It records stopped, refused (only
 * for Rex's own idle refusal), mismatch, too_old, expired, error (any other stop failure), or failed.
 */
const IDLE_STOP_JOB = SH_TOOLS + sh`
rex_bin=$1; expect_host=$2; prev=$3; result=$4; delay=$5; expiry=$6; lc=$\{7:-}; label=$\{8:-}
unset REX_SERVER
case "$delay" in ''|*[!0-9]*) delay=2 ;; esac
finish() {
  printf '%s\n' "$1" >"$result.tmp" 2>/dev/null && mv -f "$result.tmp" "$result"
  rm -f "$result.status" "$result.out"
  if [ -n "$lc" ]; then "$lc" remove "$label" >/dev/null 2>&1; fi
  exit 0
}
# expired: past EXPIRY_EPOCH, or no usable clock or expiry (fails closed).
expired() {
  case "$expiry" in ''|*[!0-9]*) return 0 ;; esac
  e_now=$(date +%s 2>/dev/null)
  case "$e_now" in ''|*[!0-9]*) return 0 ;; esac
  [ "$e_now" -ge "$expiry" ]
}
# launchd starts a submitted job again when it exits; a second run only removes it.
if [ -e "$result" ]; then
  if [ -n "$lc" ]; then "$lc" remove "$label" >/dev/null 2>&1; fi
  exit 0
fi
expired && finish expired
sleep "$delay"
n=0
while :; do
  expired && finish expired
  "$rex_bin" server status --json --autostart=false </dev/null >"$result.status" 2>/dev/null || finish failed
  host=$(jget host_id "$result.status"); inst=$(jget instance_id "$result.status"); sess=$(jget session_count "$result.status")
  if [ -n "$expect_host" ] && [ "$host" != "$expect_host" ]; then finish mismatch; fi
  [ "$inst" = "$prev" ] || finish mismatch
  [ "$sess" = 0 ] && break
  n=$((n + 1))
  [ "$n" -lt 30 ] || finish refused
  sleep 1
done
rm -f "$result.status"
# The last check before acting: never stop after the coordinator's deadline.
expired && finish expired
"$rex_bin" server stop --if-idle </dev/null >"$result.out" 2>&1
s_rc=$?
case $s_rc in 0) finish stopped ;; 4) finish too_old ;; esac
# Only Rex's own idle refusal is a refusal; a lost connection or any other failure is an error.
if grep -Eiq 'not idle|server is in use|active sessions?|sessions? (are |is )?(running|open|active|attached)|refus(ed|ing) to stop|the server has [0-9]+ (sessions?|other client connections?)|other client connections?.*not stopped' "$result.out" 2>/dev/null; then
  finish refused
fi
finish error
`;

/**
 * Restart this host's Rex server, bound to the server that was verified. Arguments: MODE
 * EXPECT_HOST PREV_INSTANCE MANAGER TOKEN DELAY_SECS JOB_SCRIPT EXPIRY_EPOCH. The scheduled job
 * gets EXPIRY_EPOCH as its absolute expiry (this host's clock, seconds), which the coordinator
 * derived from a reading of this host's clock taken before this script was dispatched, so the time
 * this script took to start never extends it. With REX_SERVER unset, it checks the
 * host ID and the instance ID of the machine-local server, then either execs the supervisor restart
 * (MODE restart) or, when only this session is open, schedules JOB_SCRIPT through the supervisor
 * (MODE idle-stop). Exits 81 host mismatch, 82 instance mismatch, 83 busy, 84 no verified
 * supervisor tool, 85 status unreadable, 86 too little time left to schedule the stop.
 */
const BOUND_RESTART_SCRIPT = SH_TOOLS + sh`
mode=$1; expect_host=$2; prev=$3; manager=$4; token=$5; delay=$6; job=$7; expiry=$\{8:-}
unset REX_SERVER
case "$token" in ''|*[!A-Za-z0-9]*) echo "rex-pack update: bad token" >&2; exit 2 ;; esac
case "$mode" in idle-stop|restart) ;; *) echo "rex-pack update: bad mode" >&2; exit 2 ;; esac
[ -n "$prev" ] || { echo "rex-pack update: no instance ID to check" >&2; exit 82; }
rex_bin=$(verified_tool rex) || { echo "rex-pack update: no verified rex executable on this host" >&2; exit 85; }
work=$(mktemp -d 2>/dev/null || mktemp -d -t rprst 2>/dev/null) || { echo "rex-pack update: could not create a temp dir" >&2; exit 85; }
trap 'rm -rf "$work"' EXIT
"$rex_bin" server status --json --autostart=false </dev/null >"$work/s" 2>/dev/null \
  || { echo "rex-pack update: could not read this host's Rex server status" >&2; exit 85; }
host=$(jget host_id "$work/s"); inst=$(jget instance_id "$work/s"); sess=$(jget session_count "$work/s")
if [ -n "$expect_host" ] && [ "$host" != "$expect_host" ]; then
  echo "rex-pack update: this machine's Rex server reports a different host ID" >&2; exit 81
fi
if [ "$inst" != "$prev" ]; then echo "rex-pack update: the Rex server is no longer the instance that was checked" >&2; exit 82; fi
case "$manager" in
  systemd-user) sup=$(verified_tool systemd-run) || { echo "rex-pack update: systemd-run is not available" >&2; exit 84; } ;;
  launchd) sup=$(verified_tool launchctl) || { echo "rex-pack update: launchctl is not available" >&2; exit 84; } ;;
  *) echo "rex-pack update: no supervisor" >&2; exit 84 ;;
esac
if [ "$mode" = restart ]; then
  rm -rf "$work"; trap - EXIT
  if [ "$manager" = systemd-user ]; then
    sc=$(verified_tool systemctl) || { echo "rex-pack update: systemctl is not available" >&2; exit 84; }
    exec "$sup" --user --collect --quiet "$sc" --user restart rex.service
  fi
  uid=$(id -u 2>/dev/null)
  case "$uid" in ''|*[!0-9]*) echo "rex-pack update: could not read the user ID" >&2; exit 84 ;; esac
  exec "$sup" kickstart -k "gui/$uid/${LAUNCHD_LABEL}"
fi
# idle-stop: this session must be the only one open.
case "$sess" in ''|*[!0-9]*) echo "rex-pack update: could not read the session count" >&2; exit 85 ;; esac
if [ "$sess" -gt 1 ]; then echo "rex-pack update: $((sess - 1)) other Rex session(s) open" >&2; exit 83; fi
case "$expiry" in ''|*[!0-9]*) echo "rex-pack update: no stop deadline" >&2; exit 2 ;; esac
case "$delay" in ''|*[!0-9]*) delay=2 ;; esac
now_s=$(date +%s 2>/dev/null)
case "$now_s" in ''|*[!0-9]*) echo "rex-pack update: could not read this host's clock" >&2; exit 85 ;; esac
if [ $((now_s + delay + 3)) -gt "$expiry" ]; then
  echo "rex-pack update: insufficient time remaining before target timeout to schedule stop" >&2; exit 86
fi
state="$\{XDG_STATE_HOME:-$HOME/.local/state}/rex-pack"
mkdir -p "$state" 2>/dev/null || { echo "rex-pack update: could not create $state" >&2; exit 85; }
result="$state/idle-stop-$token"
rm -f "$result"
rm -rf "$work"; trap - EXIT
if [ "$manager" = systemd-user ]; then
  exec "$sup" --user --collect --quiet --unit="rex-pack-idle-stop-$token" \
    /bin/sh -c "$job" rex-pack-idle-stop "$rex_bin" "$expect_host" "$prev" "$result" "$delay" "$expiry"
fi
label="com.superlogical.rex-pack.idle-stop.$token"
exec "$sup" submit -l "$label" -- /bin/sh -c "$job" rex-pack-idle-stop "$rex_bin" "$expect_host" "$prev" "$result" "$delay" "$expiry" "$sup" "$label"
`;

/** Print (and remove) the outcome a scheduled idle stop recorded. Argument: TOKEN. */
const READ_STOP_RESULT_SCRIPT = sh`
token=$1
case "$token" in ''|*[!A-Za-z0-9]*) exit 2 ;; esac
f="$\{XDG_STATE_HOME:-$HOME/.local/state}/rex-pack/idle-stop-$token"
if [ -f "$f" ]; then sed -n '1p' "$f"; rm -f "$f"; else echo none; fi
`;

/** Exit codes of BOUND_RESTART_SCRIPT. */
const BOUND_EXIT = { hostMismatch: 81, instanceMismatch: 82, busy: 83, unsupported: 84, statusUnreadable: 85, tooLate: 86 } as const;

/** `env -u K... K=V... /bin/sh -c 'exec "$0" "$@"' FILE ARGS...`, applying env changes right before FILE. */
function envArgv(env: Record<string, string | null>, file: string, args: string[]): string[] {
  const unset = Object.entries(env).filter(([, v]) => v === null).flatMap(([k]) => ["-u", k]);
  const set = Object.entries(env).filter((e): e is [string, string] => e[1] !== null).map(([k, v]) => `${k}=${v}`);
  // `exec "$0"` keeps a file path containing `=` from being read as another assignment by env.
  return ["env", ...unset, ...set, "/bin/sh", "-c", 'exec "$0" "$@"', file, ...args];
}

/**
 * Lowercase job names that count against a target, for the on-host guard: worker names, then `|`,
 * then extra providers (CLIs folded into this target on a shared installation).
 */
function guardNames(target: TargetSpec): string {
  const clean = (list: string[]): string => list.map((n) => n.toLowerCase().replace(/[,|\t\n]/g, "")).filter(Boolean).join(",");
  return `${clean(workerNamesOf(target))}|${clean(providersOf(target))}`;
}

/**
 * The on-host guard. `updater` is the action's own executable (absolute, or a bare name looked up on
 * PATH), which the guard checks again right before exec.
 */
function guardArgv(target: TargetSpec, guard: TargetGuard, flags: string, nonce: string, updater: string, action: string[]): string[] {
  return [
    "/bin/sh", "-c", PROBE_SCRIPT, "rex-pack-guard", nonce, flags,
    guard.expectedRealPath ?? "", guard.expectedExecutable ?? "", guard.expectedNpmPrefix ?? "", guardNames(target), updater,
    target.id, target.kind, target.cli ?? "-", target.command, target.customWrapper ? "1" : "0",
    ...action,
  ];
}

function parseGuardVerdict(text: string | null): { passed: boolean; reason: string | null } | null {
  if (text === null || text.trim() === "") return null;
  try {
    const raw: unknown = JSON.parse(text);
    if (isObj(raw) && typeof raw.passed === "boolean") return { passed: raw.passed, reason: str(raw.reason) };
  } catch { /* no verdict */ }
  return null;
}

function guardResult(r: ExecResult & { cleanupWarning?: string }, verdict: { passed: boolean; reason: string | null } | null): GuardedExecResult {
  if (verdict === null) return { ...r, guardPassed: null, guardReason: null };
  return { ...r, guardPassed: verdict.passed, guardReason: verdict.reason === null ? null : redactSecrets(verdict.reason) };
}

function refused(reason: string, started: number): GuardedExecResult {
  return { ...EMPTY_RESULT(started), guardPassed: false, guardReason: reason };
}

abstract class BaseRunner implements HostRunner {
  protected abstract readonly hostLabel: string;
  protected abstract readonly manifestUrl: (channel: string) => string;
  protected abstract rex(args: string[], opts: { timeoutMs: number; signal?: AbortSignal }): Promise<ExecResult>;
  abstract execAction(action: ExecAction, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<ExecResult>;
  abstract probeHost(targets: TargetSpec[], signal?: AbortSignal): Promise<HostInventory>;
  abstract execTargetGuarded(
    target: TargetSpec, action: ExecAction, guard: TargetGuard, opts: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<GuardedExecResult>;

  /** Turn an action into the argv the host should run. */
  protected actionCommand(action: ExecAction): { file: string; args: string[]; env: Record<string, string | null>; cwd: string | null } {
    if (action.kind === "rex-archive") {
      return {
        file: "/bin/sh",
        args: ["-c", ARCHIVE_SCRIPT, "rex-pack-update", this.manifestUrl(action.channel), action.os, action.arch, action.destPath],
        env: {},
        cwd: null,
      };
    }
    return { file: action.file, args: [...action.args], env: { ...(action.env ?? {}) }, cwd: action.cwd ?? null };
  }

  /** Why a guarded run cannot even start, or null. */
  protected guardPrecheck(target: TargetSpec, action: ExecAction): string | null {
    if (target.kind !== "cli" || target.cli === null) return "guarded updates only cover CLI targets";
    if (target.customWrapper) return "custom wrappers are never updated";
    if (action.kind !== "argv") return "guarded updates only run argv actions";
    return null;
  }

  async preflightTarget(target: TargetSpec, signal?: AbortSignal): Promise<CliProbeInfo | RexServerProbeInfo> {
    const inv = await this.probeHost([target], signal);
    if (target.kind === "rex-server") return inv.rexServer;
    return inv.clis[target.id] ?? emptyCli(inv.probeError ?? "the probe did not report this target");
  }

  async readTargetVersion(target: TargetSpec, opts: ReadVersionOptions = {}): Promise<string | null> {
    // One deadline for every step (mise which, then --version), never a fresh budget per step.
    const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_VERSION_TIMEOUT_MS);
    const left = (): number => deadline - Date.now();
    const sig = opts.signal ? { signal: opts.signal } : {};
    const env = { MUSE_LAUNCHER_INSTALL: null, MUSE_NO_AUTO_UPDATE: "1", MUSE_LOGIN: "0" };
    const exec = async (file: string, args: string[]): Promise<ExecResult | null> => {
      if (left() <= 0 || opts.signal?.aborted) return null;
      return this.execAction({ kind: "argv", file, args, env }, { timeoutMs: Math.max(1, left()), ...sig });
    };
    // The executable is checked on the host (its path and its resolved path) and never run as a shim.
    const run = (file: string, args: string[]): Promise<ExecResult | null> =>
      exec("/bin/sh", ["-c", VERSION_READ_SCRIPT, "rex-pack-version", file, ...args]);
    // Only a complete, successful read counts, and only its stdout: failure text is never a version.
    const ok = (r: ExecResult | null): r is ExecResult =>
      r !== null && r.exitCode === 0 && !r.transportError && !r.timedOut && !r.aborted && left() > 0;
    const version = (t: TargetId, r: ExecResult | null): string | null => (ok(r) ? parseVersion(t, r.stdout) : null);
    if (target.kind === "rex-server") {
      // After `brew upgrade` the keg the probe saw is stale or gone; the stable link (or PATH) is not.
      const path = opts.stableLinkPath
        ?? (opts.binaryPath && !KEG_PATH.test(opts.binaryPath) ? opts.binaryPath : "rex");
      return version(REX_SERVER_TARGET, await run(path, ["version"]));
    }
    const cli: BuiltinCliTarget | null = target.cli ?? (isBuiltinCliTarget(target.id) ? target.id : null);
    if (cli === null || target.customWrapper) return null;
    let exe: string | null = null;
    if (opts.miseTool) {
      const name = target.command.split("/").pop() ?? target.command;
      // mise itself only resolves here; it never installs anything for `which`.
      const which = await exec("mise", ["which", name]);
      const path = ok(which) ? which.stdout.split(/\r?\n/)[0]?.trim() ?? "" : "";
      if (!path.startsWith("/") || SHIM_PATH.test(path)) return null;
      exe = path;
    } else if (opts.binaryPath && !SHIM_PATH.test(opts.binaryPath)) {
      exe = opts.binaryPath;
    }
    if (exe === null) {
      if (left() <= 0) return null;
      const info = await this.preflightTarget(target, opts.signal);
      // A failed or damaged probe (probeError) never yields a version.
      return "versionRaw" in info && info.probeError === undefined && left() > 0 ? parseVersion(cli, info.versionRaw) : null;
    }
    return version(cli, await run(exe, ["--version"]));
  }

  async queryRexStatus(signal?: AbortSignal, timeoutMs = 15_000): Promise<RexStatusInfo | null> {
    const r = await this.rex(["server", "status", "--json", "--autostart=false"], {
      timeoutMs: Math.max(1, Math.min(timeoutMs, 15_000)), ...(signal ? { signal } : {}),
    });
    return r.exitCode === 0 && !r.transportError ? parseStatus(r.stdout) : null;
  }

  /**
   * Sessions on the server other than the exact IDs given (which must be this run's own). Sessions
   * from other update runs, or with an update-like label, still count. A malformed entry makes the
   * whole answer unknown.
   */
  async queryActiveRexSessions(excludeSessionIds: string[], signal?: AbortSignal): Promise<ActiveRexSessions> {
    const r = await this.rex(["ls", "--json"], { timeoutMs: 15_000, ...(signal ? { signal } : {}) });
    const sessions = r.exitCode === 0 ? parseSessions(r.stdout, true) : null;
    if (sessions === null) return { count: null, unknown: true, sessionIds: [] };
    const exclude = new Set(excludeSessionIds);
    const ids = sessions.filter((s) => !exclude.has(s.id)).map((s) => s.id);
    return { count: ids.length, unknown: false, sessionIds: ids };
  }

  restartRexServer(opts: RestartOptions): Promise<RexRestartResult> {
    return restartRexServer(this.restartDeps(), opts);
  }

  protected restartDeps(): RestartDeps {
    return {
      rex: (args, o) => this.rex(args, o),
      exec: (action, o) => this.execAction(action, o),
      ...this.restartTuning(),
    };
  }

  protected restartTuning(): Partial<RestartDeps> {
    return {};
  }
}

/**
 * Sessions from `rex ls --json`. Lenient mode skips entries it cannot read; strict mode returns null
 * for any malformed entry, because a session it cannot identify may be one that is in use.
 */
function parseSessions(stdout: string, strict = false): Array<{ id: string; label: string }> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  const list = isObj(raw) && Array.isArray(raw.sessions) ? raw.sessions : Array.isArray(raw) ? raw : null;
  if (list === null) return null;
  const out: Array<{ id: string; label: string }> = [];
  for (const s of list) {
    const id = isObj(s) ? str(s.session_id) ?? str(s.id) : null;
    if (!isObj(s) || id === null) {
      if (strict) return null;
      continue;
    }
    out.push({ id, label: str(s.label) ?? "" });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// LocalRunner

export interface LocalRunnerOptions {
  hostLabel?: string;
  /** Environment for children (defaults to process.env). REX_PACK_* variables are never passed on. */
  env?: NodeJS.ProcessEnv;
  /** Runs the local `rex` CLI. */
  rex?: RexExec;
  /** Jobs database to check for active rex-pack jobs (defaults to the configured state root). */
  jobsDbPath?: string;
  probeTimeoutMs?: number;
  manifestUrl?: (channel: string) => string;
  restart?: Partial<RestartDeps>;
}

/**
 * Runs everything on this machine as supervised children. Every Rex call and child runs with
 * REX_SERVER removed, so an inherited REX_SERVER that names another machine can never make a local
 * probe, version read, or restart reach that machine's server.
 */
export class LocalRunner extends BaseRunner {
  protected readonly hostLabel: string;
  protected readonly manifestUrl: (channel: string) => string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly rexExec: RexExec;
  private readonly jobsDbPath: string | undefined;
  private readonly probeTimeoutMs: number;
  private readonly restartOpts: Partial<RestartDeps>;

  constructor(opts: LocalRunnerOptions = {}) {
    super();
    this.hostLabel = opts.hostLabel ?? "local";
    this.env = opts.env ?? process.env;
    this.rexExec = opts.rex ?? localRexExec({ env: this.env });
    this.jobsDbPath = opts.jobsDbPath;
    this.probeTimeoutMs = opts.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.manifestUrl = opts.manifestUrl ?? rexReleaseManifestUrl;
    this.restartOpts = opts.restart ?? {};
  }

  protected override restartTuning(): Partial<RestartDeps> {
    return this.restartOpts;
  }

  protected override restartDeps(): RestartDeps {
    return {
      ...super.restartDeps(),
      verifyService: (req) => this.verifyServiceLive(req),
      ...this.restartTuning(),
    };
  }

  /**
   * Run the probe's own service check again, now, in its service-only mode: `rex server status`
   * (REX_SERVER unset) and then the loaded unit or agent, and nothing after it (no package, Homebrew,
   * process, or job lookups), so nothing can change the supervisor between this check and the stop.
   * It must own the running PID of the exact instance on the expected host, be the same supervisor,
   * and start the server again after a clean stop.
   */
  private async verifyServiceLive(req: ServiceVerifyRequest): Promise<boolean> {
    const timeoutMs = Math.max(1, req.timeoutMs);
    const nonce = newNonce();
    const r = await this.execAction(
      { kind: "argv", file: "/bin/sh", args: ["-c", PROBE_SCRIPT, "rex-pack-probe", nonce, "s"] },
      { timeoutMs, ...(req.signal ? { signal: req.signal } : {}) },
    );
    if (r.aborted || r.timedOut || r.exitCode !== 0) return false;
    const raw = extractFramedJson(r.stdout, nonce);
    if (!isObj(raw) || raw.v !== 1 || !isObj(raw.rex)) return false;
    const rex = raw.rex;
    if (rex.statusOk !== true || rex.serviceVerified !== true) return false;
    if (rex.serviceManager !== req.serviceManager || rex.instanceId !== req.previousInstanceId) return false;
    if (req.expectedHostId != null && rex.hostId !== req.expectedHostId) return false;
    if (req.pid != null && rex.pid !== req.pid) return false;
    return true;
  }

  protected rex(args: string[], opts: { timeoutMs: number; signal?: AbortSignal }): Promise<ExecResult> {
    return this.rexExec.runRex(args, { ...opts, env: { REX_SERVER: null } });
  }

  execAction(action: ExecAction, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<ExecResult> {
    const cmd = this.actionCommand(action);
    return runSupervisedCommand(cmd.file, cmd.args, {
      env: childEnv(this.env, { REX_SERVER: null, ...cmd.env }),
      cwd: cmd.cwd ?? this.env.HOME ?? homedir(),
      timeoutMs: opts.timeoutMs,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  }

  private jobsDb(): string {
    return this.jobsDbPath ?? join(this.env.REX_PACK_STATE_DIR
      ?? join(this.env.XDG_STATE_HOME ?? join(this.env.HOME ?? homedir(), ".local", "state"), "rex-pack"), "jobs.sqlite");
  }

  async probeHost(targets: TargetSpec[], signal?: AbortSignal): Promise<HostInventory> {
    const nonce = newNonce();
    const r = await this.execAction(
      { kind: "argv", file: "/bin/sh", args: ["-c", PROBE_SCRIPT, "rex-pack-probe", ...probeArgs(nonce, "l", targets)] },
      { timeoutMs: this.probeTimeoutMs, ...(signal ? { signal } : {}) },
    );
    if (r.aborted) return failedInventory(targets, this.hostLabel, "cancelled");
    if (r.timedOut) return failedInventory(targets, this.hostLabel, "the host probe timed out");
    const raw = extractFramedJson(r.stdout, nonce);
    if (raw === null) {
      return failedInventory(targets, this.hostLabel,
        `the host probe failed${r.exitCode !== null ? ` (exit ${r.exitCode})` : ""}: ${firstLine(r.stderr) || "no result"}`);
    }
    return inventoryFromProbe(raw, targets, this.hostLabel, { jobs: localActiveJobs(this.jobsDb()) });
  }

  /**
   * The jobs database is read here (it needs no sqlite3 on this machine) right before the guard
   * starts, and again by the guard itself, after its process check and immediately before exec,
   * with sqlite3, python3, or else this Node's own node:sqlite; with no reader at all the guard
   * refuses. One `/bin/sh` then re-checks the target and execs the update in the same process.
   */
  async execTargetGuarded(
    target: TargetSpec, action: ExecAction, guard: TargetGuard, opts: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<GuardedExecResult> {
    const started = Date.now();
    const pre = this.guardPrecheck(target, action);
    if (pre !== null) return refused(pre, started);
    const cmd = this.actionCommand(action);
    const dir = mkdtempSync(join(tmpdir(), "rp-guard-"));
    const verdictFile = join(dir, "verdict");
    try {
      const guardFlags = guard.ignoreInUse ? "lgdf" : "lgd";
      const argv = guardArgv(target, guard, guardFlags, newNonce(), cmd.file, envArgv({ REX_SERVER: null, ...cmd.env }, cmd.file, cmd.args));
      if (!guard.ignoreInUse) {
        // Read the jobs database fresh, as the last step before the guard runs.
        const jobs = localActiveJobs(this.jobsDb());
        if (jobs.state !== "ok" && jobs.state !== "absent") return refused("could not read the rex-pack jobs database", started);
        if (jobsUseTarget(jobs, target)) return refused("it is in use by an active rex-pack job", started);
      }
      const r = await runSupervisedCommand(argv[0]!, argv.slice(1), {
        // RP_NODE_EXE: this Node's node:sqlite reads the jobs database in the guard's final check
        // when the host has no sqlite3 or python3, so that check is never skipped here.
        env: childEnv(this.env, { REX_SERVER: null, RP_GUARD_FILE: verdictFile, RP_JOBS_DB: this.jobsDb(), RP_NODE_EXE: process.execPath }),
        cwd: cmd.cwd ?? this.env.HOME ?? homedir(),
        timeoutMs: opts.timeoutMs,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      let text: string | null = null;
      try {
        text = readFileSync(verdictFile, "utf8");
      } catch { /* no verdict written */ }
      return guardResult(r, parseGuardVerdict(text));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

// ---------------------------------------------------------------------------------------------------
// RexRemoteRunner

export interface RexRemoteRunnerOptions {
  rex: RexExec;
  /** Value for `rex -S`. */
  selector: string;
  hostLabel?: string;
  /**
   * Verified Rex host ID this runner is pinned to. When set, every command runs only after the
   * host's server reports this ID (checked on the host, in the same session), and a restart is
   * refused unless the server answering the selector reports it.
   */
  expectedHostId?: string | null;
  probeTimeoutMs?: number;
  /** Budget for killing (or finding and killing) the temporary session, even after an abort. */
  cleanupBudgetMs?: number;
  manifestUrl?: (channel: string) => string;
  /** Called with each temporary session label before `rex new` runs. */
  onSessionNonce?: (label: string) => void;
  nonce?: () => string;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  restart?: Partial<RestartDeps>;
  /** Seconds a scheduled idle stop waits before it first checks the server (default 2). */
  idleStopDelaySecs?: number;
}

interface WaitPayload {
  exitCode: number | null;
}

function parseWaitPayload(stdout: string): WaitPayload | null {
  for (const line of stdout.split(/\r?\n/).reverse()) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const raw: unknown = JSON.parse(trimmed);
      if (isObj(raw) && typeof raw.exit_code === "number") return { exitCode: raw.exit_code };
    } catch { /* not the payload */ }
  }
  return null;
}

function parseCreated(stdout: string): { sessionId: string; blockId: string } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isObj(raw)) return null;
  const sessionId = str(raw.session_id);
  const windows = Array.isArray(raw.initial_windows) ? raw.initial_windows : [];
  const first = isObj(windows[0]) ? windows[0] : null;
  const blocks = first && Array.isArray(first.block_ids) ? first.block_ids : [];
  const blockId = str(blocks[0]);
  return sessionId && blockId ? { sessionId, blockId } : null;
}

type SessionResult = ExecResult & { guard?: string | null };

/**
 * Runs commands on another host in temporary Rex sessions (`rex -S HOST new ... --keep-open`). Each
 * run shares one deadline across new, wait, and capture, and always cleans up its session with a
 * separate short budget, even after an abort.
 */
export class RexRemoteRunner extends BaseRunner {
  protected readonly hostLabel: string;
  protected readonly manifestUrl: (channel: string) => string;
  /** Nonces of sessions that may still exist on the host (removed once cleanup is confirmed). */
  readonly registeredNonces = new Set<string>();
  /** Every cleanup that could not be confirmed. */
  readonly cleanupWarnings: string[] = [];
  private readonly unresolved = new Map<string, string>();
  private readonly rexExec: RexExec;
  private readonly selector: string;
  private readonly expectedHostId: string | null;
  private readonly probeTimeoutMs: number;
  private readonly cleanupBudgetMs: number;
  private readonly onSessionNonce: ((label: string) => void) | undefined;
  private readonly makeNonce: () => string;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly restartOpts: Partial<RestartDeps>;
  private readonly idleStopDelaySecs: number;

  constructor(opts: RexRemoteRunnerOptions) {
    super();
    this.rexExec = opts.rex;
    this.selector = opts.selector;
    this.hostLabel = opts.hostLabel ?? opts.selector;
    this.expectedHostId = opts.expectedHostId || null;
    this.probeTimeoutMs = opts.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.cleanupBudgetMs = opts.cleanupBudgetMs ?? CLEANUP_BUDGET_MS;
    this.manifestUrl = opts.manifestUrl ?? rexReleaseManifestUrl;
    this.onSessionNonce = opts.onSessionNonce;
    this.makeNonce = opts.nonce ?? newNonce;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? defaultSleep;
    this.restartOpts = opts.restart ?? {};
    this.idleStopDelaySecs = Math.max(0, Math.floor(opts.idleStopDelaySecs ?? 2));
  }

  /**
   * One warning per temporary session whose removal could not be confirmed (its nonce is still in
   * `registeredNonces`), so the caller can report it and tell the user what may be left open.
   */
  unresolvedCleanupWarnings(): string[] {
    return [...this.unresolved.values()];
  }

  protected override restartTuning(): Partial<RestartDeps> {
    return this.restartOpts;
  }

  protected rex(args: string[], opts: { timeoutMs: number; signal?: AbortSignal }): Promise<ExecResult> {
    return this.rexExec.runRex(["-S", this.selector, ...args], opts);
  }

  execAction(action: ExecAction, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<RemoteExecResult> {
    const cmd = this.actionCommand(action);
    return this.runRemote(envArgv({ ...NONINTERACTIVE_ENV, ...cmd.env }, cmd.file, cmd.args), cmd.cwd, opts);
  }

  async execTargetGuarded(
    target: TargetSpec, action: ExecAction, guard: TargetGuard, opts: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<GuardedExecResult> {
    const started = this.now();
    const pre = this.guardPrecheck(target, action);
    if (pre !== null) return refused(pre, started);
    const cmd = this.actionCommand(action);
    const guardFlags = guard.ignoreInUse ? "dgf" : "dg";
    const argv = guardArgv(target, guard, guardFlags, newNonce(), cmd.file, envArgv({ ...NONINTERACTIVE_ENV, ...cmd.env }, cmd.file, cmd.args));
    const r = await this.runSessionCommand(argv, cmd.cwd, opts);
    const { guard: verdict, ...rest } = r;
    const parsed = parseGuardVerdict(verdict ?? null);
    // A refusal with no verdict frame (for example, a damaged capture) is still a refusal.
    if (parsed === null && rest.exitCode === GUARD_REFUSED_EXIT) {
      return { ...rest, guardPassed: false, guardReason: "the on-host check refused the update" };
    }
    return guardResult(rest, parsed);
  }

  /**
   * Refuse a restart unless the server answering this selector is the pinned host. The stop or
   * restart itself then runs on the host, bound to the verified host and instance (`boundRestart`),
   * never as a separate `rex -S HOST server stop` whose route could reach another server. Everything
   * shares the caller's one deadline.
   */
  override async restartRexServer(opts: RestartOptions): Promise<RexRestartResult> {
    const started = this.now();
    const left = (): number => opts.timeoutMs - (this.now() - started);
    const fail = (note: string): RexRestartResult => ({ status: "failed", note, instanceId: null, rexVersion: null });
    const pinned = this.expectedHostId;
    if (left() <= 0) return fail("timed out before the restart; nothing was stopped");
    if (pinned !== null) {
      if (opts.expectedHostId !== null && opts.expectedHostId !== pinned) {
        return fail("the restart was asked for a different Rex host than this runner verified; nothing was stopped");
      }
      const s = await this.queryRexStatus(opts.signal, left());
      if (left() <= 0) return fail("timed out before the restart; nothing was stopped");
      if (s === null || s.hostId === null) return fail("could not confirm the Rex host ID before restarting; nothing was stopped");
      if (s.hostId !== pinned) return fail("a different Rex host answered (host ID changed); nothing was stopped");
      opts = { ...opts, expectedHostId: pinned };
    }
    return super.restartRexServer({ ...opts, timeoutMs: Math.max(1, left()) });
  }

  protected override restartDeps(): RestartDeps {
    return {
      ...super.restartDeps(),
      boundRestart: (req) => this.boundRestart(req),
      readBoundStopResult: (token, o) => this.readBoundStopResult(token, o),
      boundStopQuietMs: (this.idleStopDelaySecs + 2) * 1000,
      ...this.restartTuning(),
    };
  }

  /**
   * Read the host's clock (seconds) in its own short session, or null. Returns the restart clock's
   * time when the reply arrived too: the host reading was taken no later than that, so an expiry
   * derived from it errs early, never late.
   */
  private async observeHostClock(
    timeoutMs: number, signal?: AbortSignal,
  ): Promise<{ hostSecs: number | null; observedAt: number; aborted: boolean; mismatch: boolean }> {
    const clock = this.restartOpts.now ?? Date.now; // the same clock restartRexServer uses
    const r = await this.execAction(
      { kind: "argv", file: "/bin/sh", args: ["-c", "exec date +%s"] },
      { timeoutMs: Math.max(1, timeoutMs), ...(signal ? { signal } : {}) },
    );
    const observedAt = clock();
    const text = r.stdout.trim();
    const ok = r.exitCode === 0 && !r.transportError && /^[0-9]{1,12}$/.test(text);
    const mismatch = r.transportError !== undefined && /^host identity check failed/.test(r.transportError);
    return { hostSecs: ok ? Number(text) : null, observedAt, aborted: r.aborted, mismatch };
  }

  private async boundRestart(req: BoundRestartRequest): Promise<BoundRestartStart> {
    const token = newNonce();
    const clock = this.restartOpts.now ?? Date.now; // the same clock restartRexServer uses
    const started = clock();
    const sig = req.signal ? { signal: req.signal } : {};
    let note: string | null = null;
    const out = (status: BoundRestartStart["status"]): BoundRestartStart => ({ status, note: note === null ? null : redactSecrets(note), token });
    let expiryArg = "";
    if (req.mode === "idle-stop") {
      // Anchor the stop's expiry to the host's clock, read before anything is scheduled, never to a
      // duration that would only start once the scheduling session is up.
      const stopBy = req.stopByMs ?? (req.stopWithinMs !== undefined ? started + req.stopWithinMs : undefined);
      if (stopBy === undefined) return out("too_late");
      const obs = await this.observeHostClock(Math.min(req.timeoutMs, stopBy - started), req.signal);
      if (obs.aborted) return out("aborted");
      // The wrapper's own host check failed: this is not the verified host, and nothing ran.
      if (obs.mismatch) return out("mismatch");
      if (obs.hostSecs === null) return out("clock_unknown");
      // One second of margin for the host clock's whole-second resolution.
      const expiry = obs.hostSecs + Math.floor((stopBy - obs.observedAt) / 1000) - 1;
      if (expiry - obs.hostSecs < this.idleStopDelaySecs + 3) return out("too_late");
      expiryArg = String(expiry);
    }
    const r = await this.execAction({
      kind: "argv", file: "/bin/sh",
      args: [
        "-c", BOUND_RESTART_SCRIPT, "rex-pack-restart", req.mode, req.expectedHostId ?? "", req.previousInstanceId,
        req.serviceManager, token, String(this.idleStopDelaySecs), IDLE_STOP_JOB, expiryArg,
      ],
    }, { timeoutMs: Math.max(1, req.timeoutMs - (clock() - started)), ...sig });
    note = r.transportError ?? (firstLine(r.stderr) || null);
    if (r.aborted) return out("aborted");
    // The wrapper's own host check failed: nothing ran.
    if (r.transportError && /^host identity check failed/.test(r.transportError)) return out("mismatch");
    switch (r.exitCode) {
      case 0: return out(req.mode === "restart" ? "handed_off" : "scheduled");
      case BOUND_EXIT.hostMismatch:
      case BOUND_EXIT.instanceMismatch: return out("mismatch");
      case BOUND_EXIT.busy: return out("busy");
      case BOUND_EXIT.unsupported: return out("unsupported");
      case BOUND_EXIT.tooLate: return out("too_late");
      default: {
        // A dropped connection or termination signal (SIGHUP/SIGKILL/SIGTERM) is expected when a
        // supervisor restart takes the server and its session down with it, and a dropped connection
        // says nothing either way about a scheduled stop: poll and verify the live instance.
        const killedByRestart = req.mode === "restart" && (r.exitCode === 129 || r.exitCode === 137 || r.exitCode === 143);
        if ((r.exitCode === null || r.transportError !== undefined || killedByRestart) && !r.timedOut) {
          return out(req.mode === "restart" ? "handed_off" : "scheduled");
        }
        return out("failed");
      }
    }
  }

  private async readBoundStopResult(token: string, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<BoundStopOutcome | null> {
    const r = await this.execAction(
      { kind: "argv", file: "/bin/sh", args: ["-c", READ_STOP_RESULT_SCRIPT, "rex-pack-stop-result", token] },
      opts,
    );
    if (r.exitCode !== 0 || r.transportError) return null;
    const word = r.stdout.trim().split(/\s+/)[0] ?? "";
    return (BOUND_STOP_OUTCOMES as readonly string[]).includes(word) ? word as BoundStopOutcome : null;
  }

  async probeHost(targets: TargetSpec[], signal?: AbortSignal): Promise<HostInventory> {
    const nonce = newNonce();
    const r = await this.runRemote(
      ["/bin/sh", "-c", PROBE_SCRIPT, "rex-pack-probe", ...probeArgs(nonce, "d", targets)],
      null,
      { timeoutMs: this.probeTimeoutMs, ...(signal ? { signal } : {}) },
    );
    if (r.aborted) return failedInventory(targets, this.hostLabel, "cancelled");
    if (r.timedOut) return failedInventory(targets, this.hostLabel, "the host probe timed out");
    // A failed run or a damaged capture is rejected before any inventory is decoded from it.
    if (r.transportError || r.exitCode !== 0) {
      const why = r.transportError ?? `exit ${r.exitCode ?? "unknown"}${firstLine(r.stderr) ? `: ${firstLine(r.stderr)}` : ""}`;
      return failedInventory(targets, this.hostLabel, `the host probe failed: ${redactSecrets(why)}`);
    }
    const raw = extractFramedJson(r.stdout, nonce);
    if (raw === null) {
      const why = firstLine(r.stderr) || "no result";
      return failedInventory(targets, this.hostLabel, `the host probe failed: ${redactSecrets(why)}`);
    }
    // The probe's own temporary session was open when it counted sessions.
    return inventoryFromProbe(raw, targets, this.hostLabel, { ownSessions: 1 });
  }

  /** Run argv in a temporary session on the host. Never throws. */
  async runRemote(argv: string[], cwd: string | null, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<RemoteExecResult> {
    const out: SessionResult & { cleanupWarning?: string } = await this.runSessionCommand(argv, cwd, opts);
    delete out.guard;
    return out;
  }

  private async runSessionCommand(
    argv: string[], cwd: string | null, opts: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<SessionResult & { cleanupWarning?: string }> {
    const started = this.now();
    const deadline = started + opts.timeoutMs;
    const remaining = (): number => Math.max(0, deadline - this.now());
    const sig = opts.signal ? { signal: opts.signal } : {};
    const nonce = this.makeNonce();
    const label = `${UPDATE_SESSION_PREFIX}${nonce}`;
    const base = (extra: Partial<SessionResult>): SessionResult => ({
      exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: false, durationMs: this.now() - started, ...extra,
    });
    if (opts.signal?.aborted) return base({ aborted: true });

    // Register before `new`, so even a lost reply leaves something to reconcile.
    this.registeredNonces.add(nonce);
    this.onSessionNonce?.(label);
    let created: { sessionId: string; blockId: string } | null = null;
    let result: SessionResult;
    try {
      result = await this.runInSession(argv, cwd, nonce, label, opts.timeoutMs, remaining, sig, (c) => { created = c; }, base);
    } catch (error) {
      result = base({ transportError: redactSecrets(String(error)) });
    }
    const warning = await this.cleanup(nonce, label, created);
    result = { ...result, durationMs: this.now() - started };
    return warning === null ? result : { ...result, cleanupWarning: warning };
  }

  private async runInSession(
    argv: string[], cwd: string | null, nonce: string, label: string, timeoutMs: number, remaining: () => number,
    sig: { signal?: AbortSignal }, onCreated: (c: { sessionId: string; blockId: string }) => void,
    base: (extra: Partial<SessionResult>) => SessionResult,
  ): Promise<SessionResult> {
    const watchdogSecs = Math.max(1, Math.ceil(timeoutMs / 1000));
    const made = await this.rex(
      [
        "new", label, "--keep-open", "--json", "--", "/bin/sh", "-c", REMOTE_WRAPPER, "rex-pack-update", nonce,
        String(watchdogSecs), cwd ?? "", this.expectedHostId ?? "", ...argv,
      ],
      { timeoutMs: Math.max(1, remaining()), ...sig },
    );
    const created = made.exitCode === 0 ? parseCreated(made.stdout) : null;
    if (created === null) {
      if (made.aborted) return base({ aborted: true });
      if (made.timedOut || remaining() <= 0) return base({ timedOut: true, transportError: "rex new did not answer in time" });
      return base({ transportError: `rex new failed: ${firstLine(made.stderr || made.stdout) || "no session in reply"}` });
    }
    onCreated(created);

    // Keep a little of the deadline for reading the output back.
    const reserve = Math.min(5000, Math.floor(timeoutMs / 4));
    const waitMs = Math.max(1000, remaining() - reserve);
    const waited = await this.rex(
      ["wait", "-s", created.sessionId, "--for", `${Math.ceil(waitMs / 1000)}s`, "--json", created.blockId],
      { timeoutMs: Math.max(1, Math.min(remaining(), waitMs + 2000)), ...sig },
    );
    if (waited.aborted) return base({ aborted: true });
    const payload = parseWaitPayload(waited.stdout);
    if (payload === null) {
      const text = `${waited.stderr}\n${waited.stdout}`;
      if (waited.timedOut || /timed out|deadline exceeded/i.test(text) || remaining() <= reserve) {
        return base({ timedOut: true });
      }
      return base({ transportError: `rex wait failed: ${firstLine(text) || "no exit status"}` });
    }

    const captured = await this.rex(
      ["capture", "-s", created.sessionId, "-b", created.blockId],
      { timeoutMs: Math.max(1, remaining()), ...sig },
    );
    if (captured.aborted) return base({ aborted: true, exitCode: payload.exitCode });
    const meta = extractFramedJson(captured.stdout, `${nonce}x`);
    const stdout = extractFramedText(captured.stdout, `${nonce}o`);
    const stderr = extractFramedText(captured.stdout, `${nonce}e`);
    const guard = extractFramedText(captured.stdout, `${nonce}g`);
    const timedOut = isObj(meta) && meta.timedOut === true;
    const metaExit = isObj(meta) ? num(meta.exitCode) : null;
    if (isObj(meta) && typeof meta.hostCheck === "string" && meta.hostCheck !== "ok") {
      return base({
        exitCode: null, stdout: stdout ?? "", stderr: stderr ?? "",
        transportError: meta.hostCheck === "mismatch"
          ? `host identity check failed on ${this.hostLabel}: a different Rex host answered; nothing was run`
          : `host identity check failed on ${this.hostLabel}: the host did not report its Rex host ID; nothing was run`,
      });
    }
    if (captured.exitCode !== 0 || !isObj(meta) || stdout === null || stderr === null) {
      return base({
        exitCode: timedOut ? null : payload.exitCode,
        timedOut,
        stdout: stdout ?? "",
        stderr: stderr ?? "",
        guard,
        transportError: captured.exitCode !== 0
          ? `rex capture failed: ${firstLine(captured.stderr) || "no output"}`
          : "the command's output frame was missing or damaged",
      });
    }
    return base({ exitCode: timedOut ? null : (metaExit ?? payload.exitCode), timedOut, stdout, stderr, guard });
  }

  /**
   * Kill the session (or find it by nonce when `new` never answered). Returns a warning or null.
   *
   * Listings only count when they come from the pinned host (its host ID is checked before and after),
   * so a route change cannot make a session look gone. After an ambiguous create the verified listing
   * is polled to the end of the cleanup budget, and the nonce is cleared only when the closing
   * verified listing shows no such session. After a failed kill (a
   * restart can end the session's own pane) the session's absence on the verified host is confirmed
   * instead of reporting a false orphan.
   */
  private async cleanup(nonce: string, label: string, created: { sessionId: string } | null): Promise<string | null> {
    const deadline = this.now() + this.cleanupBudgetMs;
    const left = (): number => Math.max(1, deadline - this.now());
    const hasTime = (ms: number): boolean => deadline - this.now() > ms;
    // A fresh signal: cleanup must still run after the caller's signal fired.
    const signal = AbortSignal.timeout(this.cleanupBudgetMs);
    const step = 250;
    const hostOk = async (): Promise<boolean> => {
      if (this.expectedHostId === null) return true;
      const st = await this.rex(["server", "status", "--json", "--autostart=false"], { timeoutMs: left(), signal });
      const info = st.exitCode === 0 && !st.transportError ? parseStatus(st.stdout) : null;
      return info !== null && info.hostId === this.expectedHostId;
    };
    const list = async (): Promise<Array<{ id: string; label: string }> | null> => {
      const listed = await this.rex(["ls", "--json"], { timeoutMs: left(), signal });
      return listed.exitCode === 0 && !listed.transportError ? parseSessions(listed.stdout, true) : null;
    };
    /**
     * Sessions on the verified host, or null when the host or the listing cannot be confirmed.
     * `requested` receives the time the listing itself was asked for.
     */
    const verifiedList = async (requested?: (at: number) => void): Promise<Array<{ id: string; label: string }> | null> => {
      if (!(await hostOk())) return null;
      requested?.(this.now());
      const sessions = await list();
      if (sessions === null || !(await hostOk())) return null;
      return sessions;
    };
    const kill = async (sessionId: string): Promise<string | null> => {
      const k = await this.rex(["kill", sessionId], { timeoutMs: left(), signal });
      if (k.exitCode === 0) return null;
      const why = firstLine(k.stderr || k.stdout) || (k.timedOut || k.aborted ? "no reply" : `exit ${k.exitCode ?? "unknown"}`);
      // The session may already be gone: confirm on the verified host before calling it an orphan.
      for (let i = 0; i < 12 && hasTime(50); i++) {
        if (i > 0) {
          if (!hasTime(step + 50)) break;
          await this.sleep(step, signal);
        }
        const sessions = await verifiedList();
        if (sessions === null) continue;
        if (!sessions.some((x) => x.id === sessionId || x.label === label)) return null;
        // Still listed: one more kill, then report it.
        const again = await this.rex(["kill", sessionId], { timeoutMs: left(), signal });
        if (again.exitCode === 0) return null;
        break;
      }
      return `could not confirm cleanup of Rex session ${label} (${sessionId}) on ${this.hostLabel}: ${why}`;
    };
    let warning: string | null;
    if (created) {
      warning = await kill(created.sessionId);
    } else {
      // A create that is still in flight may not be listed yet: keep looking, on the verified host
      // only, right up to the end of the cleanup budget. Only listings confirmed to come from the
      // pinned host count, and only the closing one can clear the nonce: an earlier empty listing
      // followed by lost contact (or another host's answers) proves nothing about the end state.
      const tail = Math.min(50, Math.floor(this.cleanupBudgetMs / 100));
      let found: Array<{ id: string; label: string }> | null = null;
      let closingVerified = false;
      for (;;) {
        let listRequestedAt = -Infinity;
        const sessions = await verifiedList((at) => { listRequestedAt = at; });
        // An empty listing closes the search only when it was asked for near the end of the budget:
        // a slow host-status reply after an early listing leaves the rest of the budget unobserved.
        closingVerified = sessions !== null && deadline - listRequestedAt <= CLOSING_LIST_FRESH_MS;
        if (sessions !== null) {
          found = sessions.filter((x) => x.label === label);
          if (found.length > 0) break;
        }
        const remaining = deadline - this.now();
        if (remaining <= tail) break;
        // The last poll lands at the end of the budget, not a whole interval before it.
        await this.sleep(Math.min(step, remaining - tail), signal);
      }
      if (found === null || (found.length === 0 && !closingVerified)) {
        warning = `could not confirm cleanup on ${this.hostLabel}: rex new gave no clear answer and no listing from the verified host confirmed, at the end of the cleanup budget, whether ${label} exists`;
      } else if (found.length === 0) {
        warning = null;
      } else {
        const warnings: string[] = [];
        for (const x of found) {
          const w = await kill(x.id);
          if (w) warnings.push(w);
        }
        warning = warnings.length ? warnings.join("; ") : null;
      }
    }
    if (warning === null) {
      this.registeredNonces.delete(nonce);
      this.unresolved.delete(nonce);
      return null;
    }
    const safe = redactSecrets(warning);
    this.cleanupWarnings.push(safe);
    this.unresolved.set(nonce, `${safe} (the temporary session ${label} may still be open on ${this.hostLabel})`);
    return safe;
  }
}
