// Fleet discovery for `rex-pack update`: which machines to update and how to reach each one.
//
// `rex hosts --json` lists Rex Settings entries, and several entries often name the same machine
// (`afk` and `rex-afk.tail6bbdcb.ts.net`, `clawd` and `Clawd Mac Mini`). This module folds those
// entries into one host per machine, picks a friendly label, filters by `--hosts`, then proves each
// selected host is reachable and is the machine Rex recorded (by `host_id`) before anything runs there.

import { accessSync, constants as fsConstants, realpathSync, statSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { spawnSupervised, type SupervisedChild } from "../usage/cli-sources.ts";
import {
  redactEndpoint, redactHostText, redactSecrets, UpdateError, type ExecResult, type RexExec,
} from "./types.ts";

export interface FleetHost {
  /** Canonical `host_id` when known, `local` for this machine, or a deterministic fallback. */
  id: string;
  /** Friendly display label, redacted (an endpoint-derived label never carries credentials or a query). */
  label: string;
  /** Every label, hostname and endpoint that names this machine, for `--hosts` matching. */
  aliases: string[];
  isLocal: boolean;
  /**
   * Verified label or endpoint to pass to `rex -S`. Null for the local host. This is the raw routing
   * value and may carry an SSH user; redact it (`redactHostText`) before showing it anywhere.
   */
  selector: string | null;
  /** Rex `host_id`, verified live for reachable remote hosts. */
  hostId: string | null;
  /** Redacted primary endpoint. */
  endpoint: string | null;
  reachable: boolean;
  unreachableReason: string | null;
  /** Set when Rex entries share an endpoint but disagree on `host_id`. */
  conflictError?: string | null;
}

export interface DiscoverFleetOptions {
  localOnly?: boolean;
  /** Raw `--hosts` values (comma-separated, repeatable). */
  hosts?: string[];
  /** Budget for each Rex call, and for all reachability attempts on one host. Default 10s. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Display label for this machine. Default: hostname without `.local`. */
  localLabel?: string;
}

export interface FleetDiscovery {
  hosts: FleetHost[];
  warnings: string[];
  /**
   * Set when the fleet could not be listed (`rex hosts --json` failed) outside `--local`, so the host
   * list is incomplete and the run should fail. Redacted. Null when discovery succeeded.
   */
  discoveryError?: string | null;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const REASON_MAX = 160;

// ---------------------------------------------------------------------------------------------------
// Flags and endpoints

/** Split `--hosts` values on commas. Empty entries are a usage error. */
export function parseHostsFilter(rawFlags: string[]): string[] {
  const names: string[] = [];
  for (const flag of rawFlags) {
    for (const part of flag.split(",")) {
      const name = part.trim();
      if (name === "") throw new UpdateError("--hosts needs a comma-separated list of host names with no empty entries", 2);
      names.push(name);
    }
  }
  if (names.length === 0) throw new UpdateError("--hosts needs at least one host name", 2);
  return names;
}

/**
 * Canonical form of an endpoint for grouping: lowercase scheme and host, no credentials, query,
 * fragment or trailing slash. `https://REX-AFK.tail6bbdcb.ts.net/` -> `https://rex-afk.tail6bbdcb.ts.net`.
 */
export function normalizeEndpoint(raw: string): string {
  const trimmed = raw.trim();
  try {
    const url = new URL(trimmed);
    const scheme = url.protocol.toLowerCase();
    const host = url.host.toLowerCase();
    const path = url.pathname.replace(/\/+$/, "");
    return `${scheme}//${host}${path}`;
  } catch {
    return trimmed.replace(/[?#].*$/s, "").replace(/^[^\s/@]+@/, "").replace(/\/+$/, "").toLowerCase();
  }
}

/**
 * Private grouping and routing key: like `normalizeEndpoint`, but keeps the SSH user (or any URL
 * username), so `ssh://alice@host` and `ssh://bob@host` stay distinct until identity is verified.
 * Passwords, query and fragment are still dropped. Never shown to the user.
 */
function routingKey(raw: string): string {
  const trimmed = raw.trim();
  try {
    const url = new URL(trimmed);
    const user = url.username ? `${decodeURIComponent(url.username)}@` : "";
    return `${url.protocol.toLowerCase()}//${user}${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    const noQuery = trimmed.replace(/[?#].*$/s, "").replace(/\/+$/, "");
    const at = /^([^\s/@:]+)(?::[^\s/@]*)?@(.*)$/.exec(noQuery);
    return at ? `${at[1]}@${at[2]!.toLowerCase()}` : noQuery.toLowerCase();
  }
}

/** Hostname of an endpoint, lowercased, or null when it has none (a unix socket). */
function endpointHostname(raw: string): string | null {
  try {
    const name = new URL(raw.trim()).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return name === "" ? null : name;
  } catch {
    return null;
  }
}

/** Redact every URL in free text: no credentials, query or fragment. */
function redactUrlsIn(text: string): string {
  return text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, (url) => redactEndpoint(url));
}

function sanitizeReason(text: string): string {
  const line = redactSecrets(redactUrlsIn(text)).split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  const clean = line.replace(/^(?:error|rex):\s*/i, "");
  return clean.length > REASON_MAX ? `${clean.slice(0, REASON_MAX - 1)}…` : clean;
}

/** A short, redacted reason a Rex call failed. */
function failureReason(result: ExecResult, timeoutMs: number): string {
  if (result.aborted) return "aborted";
  if (result.timedOut) return `timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s`;
  if (result.transportError) return sanitizeReason(result.transportError) || "rex failed";
  const stderr = sanitizeReason(result.stderr);
  return stderr || `rex exited ${result.exitCode ?? "abnormally"}`;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);

// ---------------------------------------------------------------------------------------------------
// Rex output parsing

interface ServerStatus {
  hostId: string | null;
  tailscaleUrl: string | null;
  tailscaleDnsName: string | null;
}

function parseServerStatus(stdout: string): ServerStatus | null {
  const json = parseJson(stdout);
  if (!isRecord(json)) return null;
  const tailscale = isRecord(json.tailscale) ? json.tailscale : {};
  const https = isRecord(tailscale.https) ? tailscale.https : {};
  return {
    hostId: str(json.host_id),
    tailscaleUrl: str(https.url),
    tailscaleDnsName: str(tailscale.dns_name)?.replace(/\.$/, "").toLowerCase() ?? null,
  };
}

interface HostEntry {
  index: number;
  /** Display label, redacted. */
  label: string;
  /** Raw label as Rex Settings has it, used only as a `rex -S` selector. */
  rawLabel: string;
  endpoints: string[];
  hostId: string | null;
  icon: string | null;
}

function parseHostsList(stdout: string): { entries: HostEntry[]; warnings: string[] } | null {
  const json = parseJson(stdout);
  if (!isRecord(json) || !Array.isArray(json.hosts)) return null;
  const entries: HostEntry[] = [];
  for (const item of json.hosts) {
    const host = isRecord(item) && isRecord(item.host) ? item.host : item;
    if (!isRecord(host)) continue;
    const endpoints = Array.isArray(host.endpoints) ? host.endpoints.map(str).filter((e): e is string => e !== null) : [];
    const rawLabel = str(host.label) ?? endpoints[0] ?? null;
    if (rawLabel === null) continue;
    entries.push({
      index: entries.length, label: redactHostText(rawLabel), rawLabel, endpoints, hostId: str(host.host_id), icon: str(host.icon),
    });
  }
  const warnings = Array.isArray(json.warnings)
    ? json.warnings.map((w) => (typeof w === "string" ? w : JSON.stringify(w))).map((w) => `rex hosts: ${redactSecrets(redactUrlsIn(w))}`)
    : [];
  return { entries, warnings };
}

// ---------------------------------------------------------------------------------------------------
// Grouping

interface Group {
  entries: HostEntry[];
  hostId: string | null;
  conflicts: string[];
}

/**
 * Fold entries naming the same machine: same `host_id`, or a shared canonical endpoint. Two entries
 * with different non-null `host_id`s are never merged; the shared endpoint becomes a conflict on both.
 */
function groupEntries(entries: HostEntry[]): Group[] {
  const parent = entries.map((_, i) => i);
  const groupHostId = entries.map((e) => e.hostId);
  const conflicts = entries.map((): string[] => []);
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]!]!;
    return i;
  };
  const labelsOf = (root: number) => entries.filter((_, i) => find(i) === root).map((e) => `"${e.label}"`).join(", ");
  const union = (a: number, b: number, endpoint: string | null): void => {
    const ra = find(a), rb = find(b);
    if (ra === rb) return;
    const ha = groupHostId[ra], hb = groupHostId[rb];
    if (ha && hb && ha !== hb) {
      const message = `Rex hosts ${labelsOf(ra)} and ${labelsOf(rb)} share ${redactEndpoint(endpoint)} `
        + `but report different host IDs (${ha} vs ${hb})`;
      conflicts[ra]!.push(message);
      conflicts[rb]!.push(message);
      return;
    }
    const [keep, drop] = ra < rb ? [ra, rb] : [rb, ra];
    parent[drop] = keep;
    groupHostId[keep] = ha ?? hb ?? null;
    conflicts[keep]!.push(...conflicts[drop]!);
  };

  const byHostId = new Map<string, number>();
  entries.forEach((e, i) => {
    if (!e.hostId) return;
    const first = byHostId.get(e.hostId);
    if (first === undefined) byHostId.set(e.hostId, i);
    else union(first, i, null);
  });
  const byEndpoint = new Map<string, number>();
  entries.forEach((e, i) => {
    for (const raw of e.endpoints) {
      // The SSH user stays in the key: two accounts on one machine are different Rex servers.
      const key = routingKey(raw);
      const first = byEndpoint.get(key);
      if (first === undefined) byEndpoint.set(key, i);
      else union(first, i, raw);
    }
  });

  const groups = new Map<number, Group>();
  entries.forEach((e, i) => {
    const root = find(i);
    let group = groups.get(root);
    if (!group) {
      group = { entries: [], hostId: groupHostId[root] ?? null, conflicts: [...new Set(conflicts[root])] };
      groups.set(root, group);
    }
    group.entries.push(e);
  });
  return [...groups.values()];
}

const FQDN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\.?$/i;

/** Entries best-first by label: not a raw hostname or endpoint, then has an icon, then human-cased, then longer. */
function rankLabels(group: Group): HostEntry[] {
  // A bare short name (`afk`) is a friendly alias even when it is also an SSH hostname; a dotted
  // name or URL (`rex-afk.tail6bbdcb.ts.net`) is a raw address.
  const raw = (label: string): boolean => label.includes("://") || FQDN.test(label);
  const human = (label: string): boolean => /\s/.test(label) || /[A-Z]/.test(label);
  const seen = new Set<string>();
  const unique = group.entries.filter((e) => {
    const key = e.rawLabel.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return unique.sort((a, b) =>
    Number(raw(a.label)) - Number(raw(b.label))
    || Number(b.icon !== null) - Number(a.icon !== null)
    || Number(human(b.label)) - Number(human(a.label))
    || b.label.length - a.label.length
    || a.index - b.index,
  );
}

function dedupeCaseless(values: Iterable<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const key = v.toLowerCase();
    if (v === "" || seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  return out;
}

interface RemoteCandidate {
  host: FleetHost;
  /** Raw selectors to try in order: labels best-first, then raw endpoints. Private routing values. */
  candidates: string[];
  /** `host_id` recorded in Rex Settings, if any. */
  expectedHostId: string | null;
  canonicalEndpoints: string[];
}

/** Public aliases for `--hosts` matching: redacted labels, endpoint hostnames, credential-free endpoints. */
function groupAliases(group: Group, labels: string[]): string[] {
  const endpoints = group.entries.flatMap((e) => e.endpoints);
  return dedupeCaseless([
    ...labels,
    ...endpoints.map(endpointHostname).filter((h): h is string => h !== null),
    ...endpoints.map((e) => redactEndpoint(normalizeEndpoint(e))),
  ]);
}

function toRemote(group: Group, usedIds: Set<string>): RemoteCandidate {
  const ranked = rankLabels(group);
  const labels = ranked.map((e) => e.label);
  const label = labels[0]!;
  const endpoints = dedupeCaseless(group.entries.flatMap((e) => e.endpoints));
  let id = group.hostId ?? `label:${label.toLowerCase()}`;
  for (let n = 2; usedIds.has(id); n++) id = `${group.hostId ?? `label:${label.toLowerCase()}`}#${n}`;
  usedIds.add(id);
  const conflictError = group.conflicts.length ? group.conflicts.join("; ") : null;
  return {
    host: {
      id,
      label,
      aliases: groupAliases(group, labels),
      isLocal: false,
      selector: null,
      hostId: group.hostId,
      endpoint: endpoints[0] === undefined ? null : redactEndpoint(endpoints[0]),
      reachable: false,
      unreachableReason: conflictError ? "host identity conflict" : null,
      conflictError,
    },
    candidates: dedupeCaseless([...ranked.map((e) => e.rawLabel), ...endpoints]),
    expectedHostId: group.hostId,
    canonicalEndpoints: endpoints.map(normalizeEndpoint),
  };
}

// ---------------------------------------------------------------------------------------------------
// Discovery

function defaultLocalLabel(): string {
  try {
    return hostname().replace(/\.local$/i, "") || "local";
  } catch {
    return "local";
  }
}

function safeHostname(): string | null {
  try {
    return hostname() || null;
  } catch {
    return null;
  }
}

function matchesName(host: FleetHost, name: string): boolean {
  const key = name.toLowerCase();
  return host.label.toLowerCase() === key || host.aliases.some((a) => a.toLowerCase() === key);
}

/**
 * A `--hosts` value that names this exact private route, SSH user included (`ssh://bob@host`,
 * `bob@host`). Compared on routing keys only; the raw values are never shown.
 */
function routeMatchesName(candidate: string, name: string): boolean {
  const key = routingKey(candidate);
  if (key === routingKey(name)) return true;
  // A bare `user@host` names the same SSH route as `ssh://user@host`.
  const trimmed = name.trim();
  return !trimmed.includes("://") && trimmed.includes("@") && key === routingKey(`ssh://${trimmed}`);
}

/** A raw `rex -S` candidate that the user named explicitly with `--hosts`. */
function candidateMatchesName(candidate: string, name: string): boolean {
  if (routeMatchesName(candidate, name)) return true;
  const key = name.trim().toLowerCase();
  if (candidate.toLowerCase() === key || redactHostText(candidate).toLowerCase() === key) return true;
  if (endpointHostname(candidate) === key) return true;
  return candidate.includes("://") && normalizeEndpoint(candidate) === normalizeEndpoint(name);
}

function mergeAliases(into: FleetHost, from: FleetHost): void {
  into.aliases = dedupeCaseless([...into.aliases, from.label, ...from.aliases]);
}

/** Longest wait before also trying the next route for a host while an earlier one is still pending. */
const STAGGER_MAX_MS = 2_000;
const STAGGER_MIN_MS = 50;

/** Environment change for machine-local Rex calls: never let an ambient `REX_SERVER` pick a remote. */
const LOCAL_SERVER_ENV: Record<string, string | null> = { REX_SERVER: null };

/**
 * Find the machines to update. The local host is always known (it needs no Rex). Remote hosts come
 * from `rex hosts --json`, are filtered by `--hosts` first, and only selected hosts are probed.
 */
export async function discoverFleet(
  opts: DiscoverFleetOptions,
  rexExec: RexExec = createDefaultRexExec(),
): Promise<FleetDiscovery> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const signal = opts.signal;
  const execOpts = signal ? { timeoutMs, signal } : { timeoutMs };
  const warnings: string[] = [];
  const requested = opts.hosts && opts.hosts.length ? dedupeCaseless(parseHostsFilter(opts.hosts)) : null;
  if (opts.localOnly && requested) throw new UpdateError("--local cannot be combined with --hosts", 2);
  signal?.throwIfAborted();

  // Local host. Rex being missing or down never blocks local updates.
  const localLabel = opts.localLabel ?? defaultLocalLabel();
  const sysHostname = safeHostname();
  const local: FleetHost = {
    id: "local",
    label: localLabel,
    aliases: dedupeCaseless(["local", "this", localLabel, ...(sysHostname ? [sysHostname, sysHostname.replace(/\.local$/i, "")] : [])]),
    isLocal: true,
    selector: null,
    hostId: null,
    endpoint: null,
    reachable: true,
    unreachableReason: null,
    conflictError: null,
  };
  // This machine's own server: `REX_SERVER` is unset so an ambient remote override cannot answer as "local".
  const localStatusResult = await rexExec.runRex(
    ["server", "status", "--json", "--autostart=false"], { ...execOpts, env: LOCAL_SERVER_ENV },
  );
  signal?.throwIfAborted();
  const localStatus = localStatusResult.exitCode === 0 ? parseServerStatus(localStatusResult.stdout) : null;
  if (localStatus) {
    local.hostId = localStatus.hostId;
    if (localStatus.tailscaleUrl) {
      local.endpoint = redactEndpoint(localStatus.tailscaleUrl);
      local.aliases = dedupeCaseless([...local.aliases, redactEndpoint(normalizeEndpoint(localStatus.tailscaleUrl))]);
    }
    if (localStatus.tailscaleDnsName) local.aliases = dedupeCaseless([...local.aliases, localStatus.tailscaleDnsName]);
  } else if (!opts.localOnly) {
    warnings.push(`Could not read the local Rex server status (${failureReason(localStatusResult, timeoutMs)}); `
      + "this machine's Rex identity is unknown");
  }

  let discoveryError: string | null = null;
  const finish = (hosts: FleetHost[]): FleetDiscovery => ({ hosts, warnings, discoveryError });
  if (opts.localOnly) return finish([local]);

  // Remote hosts from Rex Settings.
  const listResult = await rexExec.runRex(["hosts", "--json"], execOpts);
  signal?.throwIfAborted();
  const listed = listResult.exitCode === 0 ? parseHostsList(listResult.stdout) : null;
  let listError: string | null = null;
  if (!listed) {
    listError = listResult.exitCode === 0 ? "unexpected `rex hosts --json` output" : failureReason(listResult, timeoutMs);
    discoveryError = `Could not list Rex hosts (${listError}); the fleet is incomplete`;
    warnings.push(`Could not list Rex hosts (${listError}); only this machine is available`);
  } else {
    warnings.push(...listed.warnings);
  }

  const localCanonical = localStatus?.tailscaleUrl ? normalizeEndpoint(localStatus.tailscaleUrl) : null;
  const localDns = localStatus?.tailscaleDnsName ?? null;
  const usedIds = new Set<string>(["local"]);
  const remotes: RemoteCandidate[] = [];
  /** Raw routes of saved entries folded onto this machine: private, matched only by routing key. */
  const localRoutes: string[] = [];
  /** Remotes reached at this machine's own Rex URL; once verified they must be this machine. */
  const atLocalUrl = new Set<RemoteCandidate>();
  const addConflict = (remote: RemoteCandidate, message: string): void => {
    remote.host.conflictError = remote.host.conflictError ? `${remote.host.conflictError}; ${message}` : message;
    remote.host.unreachableReason = "host identity conflict";
  };
  for (const group of groupEntries(listed?.entries ?? [])) {
    const remote = toRemote(group, usedIds);
    // Only a recorded host_id that equals this machine's live one folds here before probing. A shared
    // hostname or URL alone never does: another SSH account on this machine is another Rex server.
    // A group with an identity conflict (a shared endpoint reporting another host ID) is never folded:
    // it stays a separate, unreachable entry so selecting it reports the conflict.
    if (local.hostId !== null && group.hostId === local.hostId && group.conflicts.length === 0) {
      mergeAliases(local, remote.host);
      // Its private routes still select this machine (`--hosts ssh://user@host`), never shown.
      localRoutes.push(...remote.candidates);
      continue;
    }
    const sameCanonical = localCanonical !== null && remote.canonicalEndpoints.includes(localCanonical);
    const sameDns = localDns !== null && remote.host.aliases.some((a) => a.toLowerCase() === localDns);
    if (sameCanonical && group.hostId !== null && local.hostId !== null) {
      addConflict(remote, `Rex host "${remote.host.label}" uses this machine's address but reports host ID ${group.hostId}, `
        + `not ${local.hostId}`);
    } else if ((sameCanonical || sameDns) && local.hostId === null) {
      // Without this machine's own host ID, a verified route here cannot be told apart from this machine.
      addConflict(remote, `Rex host "${remote.host.label}" uses this machine's address, but this machine's Rex host ID `
        + "is unknown, so it cannot be verified as a different machine");
    } else if (sameCanonical) {
      atLocalUrl.add(remote);
    }
    remotes.push(remote);
  }
  for (const r of remotes) if (r.host.conflictError) warnings.push(r.host.conflictError);

  // Select before probing, so unselected hosts are never contacted.
  const hostOf = (x: FleetHost | RemoteCandidate): FleetHost => ("candidates" in x ? x.host : x);
  // Public names (redacted labels and aliases), plus a qualified route (`ssh://bob@host`) matched
  // privately against the raw endpoints, so naming one SSH account never selects another.
  const privateMatch = (x: FleetHost | RemoteCandidate, name: string): boolean =>
    "candidates" in x
      ? x.candidates.some((c) => routeMatchesName(c, name))
      : x === local && localRoutes.some((c) => routeMatchesName(c, name));
  const matches = (x: FleetHost | RemoteCandidate, name: string): boolean => matchesName(hostOf(x), name) || privateMatch(x, name);
  const explicitNames = new Map<RemoteCandidate, string[]>();
  let selected: Array<FleetHost | RemoteCandidate>;
  if (requested) {
    const all: Array<FleetHost | RemoteCandidate> = [local, ...remotes];
    const unknown = requested.filter((name) => !all.some((x) => matches(x, name)));
    if (unknown.length) {
      const available = all.map((x) => hostOf(x).label).join(", ");
      const detail = listError ? ` (Rex hosts unavailable: ${listError})` : "";
      throw new UpdateError(`Unknown host${unknown.length > 1 ? "s" : ""}: ${unknown.map((n) => redactHostText(n)).join(", ")}. `
        + `Available: ${available}${detail}`, listError ? 1 : 2);
    }
    selected = [];
    for (const name of requested) {
      let found = all.filter((x) => matches(x, name));
      if (found.length > 1) {
        // An exact route or label wins; otherwise a name shared by separate, unverified machines is ambiguous.
        const route = found.filter((x) => privateMatch(x, name));
        const exact = route.length === 1 ? route : found.filter((x) => hostOf(x).label.toLowerCase() === name.toLowerCase());
        if (exact.length !== 1) {
          throw new UpdateError(`Host name "${redactHostText(name)}" is ambiguous: it matches `
            + `${found.map((x) => hostOf(x).label).join(", ")}. Use a more specific label or endpoint`, 2);
        }
        found = exact;
      }
      const x = found[0]!;
      if ("candidates" in x) explicitNames.set(x, [...(explicitNames.get(x) ?? []), name]);
      if (!selected.includes(x)) selected.push(x);
    }
  } else {
    selected = [local, ...remotes];
  }

  // Verify each selected remote host in parallel. Within a host, routes are tried best-first (an
  // explicitly named alias first) with staggered starts, so one hanging route cannot starve the rest.
  const probe = async (remote: RemoteCandidate): Promise<void> => {
    if (remote.host.conflictError) return;
    const names = explicitNames.get(remote) ?? [];
    const explicit = remote.candidates.filter((c) => names.some((n) => candidateMatchesName(c, n)));
    const candidates = [...explicit, ...remote.candidates.filter((c) => !explicit.includes(c))];
    const deadline = Date.now() + timeoutMs;
    const stagger = Math.max(STAGGER_MIN_MS, Math.min(STAGGER_MAX_MS, Math.floor(timeoutMs / (candidates.length + 1))));
    let mismatch: string | null = null;
    let lastReason: string | null = null;
    let winner: { candidate: string; status: ServerStatus } | null = null;
    const controllers: AbortController[] = [];

    await new Promise<void>((resolveProbe) => {
      let next = 0;
      let running = 0;
      let settled = false;
      let staggerTimer: NodeJS.Timeout | undefined;
      const done = (): void => {
        if (settled) return;
        settled = true;
        if (staggerTimer) clearTimeout(staggerTimer);
        signal?.removeEventListener("abort", onOuterAbort);
        // Cancel every route still in flight: the race is decided.
        for (const c of controllers) c.abort();
        resolveProbe();
      };
      function onOuterAbort(): void {
        lastReason = "aborted";
        done();
      }
      signal?.addEventListener("abort", onOuterAbort, { once: true });
      const handle = (candidate: string, result: ExecResult, budget: number): void => {
        if (settled) return;
        if (result.aborted) {
          lastReason = "aborted";
          return;
        }
        const status = result.exitCode === 0 ? parseServerStatus(result.stdout) : null;
        if (!status) {
          lastReason = result.exitCode === 0 ? "unexpected `rex server status` output" : failureReason(result, budget);
          return;
        }
        if (!status.hostId) {
          // No live identity means nothing proves this route reaches the machine Rex recorded.
          lastReason = "`rex server status` reported no host ID, so the host identity is unverified";
          return;
        }
        if (remote.expectedHostId && status.hostId !== remote.expectedHostId) {
          mismatch = `${redactHostText(candidate)} answered as host ${status.hostId}, expected ${remote.expectedHostId}`;
          return;
        }
        winner = { candidate, status };
        done();
      };
      const launch = (): void => {
        if (staggerTimer) clearTimeout(staggerTimer);
        staggerTimer = undefined;
        if (settled) return;
        const left = deadline - Date.now();
        if (next >= candidates.length || left <= 0 || signal?.aborted) {
          if (running === 0) done();
          return;
        }
        const candidate = candidates[next++]!;
        const controller = new AbortController();
        controllers.push(controller);
        running++;
        void Promise.resolve()
          .then(() => rexExec.runRex(
            ["-S", candidate, "server", "status", "--json", "--autostart=false"],
            { timeoutMs: left, signal: controller.signal },
          ))
          .then((result) => handle(candidate, result, left), (error: unknown) => {
            if (!settled) lastReason = sanitizeReason(error instanceof Error ? error.message : String(error)) || "rex failed";
          })
          .finally(() => {
            running--;
            if (settled) return;
            // A failed route hands over to the next one at once.
            launch();
          });
        if (next < candidates.length) staggerTimer = setTimeout(launch, Math.min(stagger, Math.max(1, left)));
      };
      launch();
    });

    const won = winner as { candidate: string; status: ServerStatus } | null;
    if (won) {
      remote.host.reachable = true;
      remote.host.selector = won.candidate;
      remote.host.hostId = won.status.hostId;
      remote.host.unreachableReason = null;
      if (won.status.tailscaleUrl) remote.host.endpoint = redactEndpoint(won.status.tailscaleUrl);
      return;
    }
    remote.host.reachable = false;
    remote.host.selector = null;
    if (mismatch) {
      remote.host.unreachableReason = "host identity mismatch (recycled endpoint)";
      warnings.push(`${remote.host.label}: ${redactSecrets(mismatch)}`);
    } else {
      remote.host.unreachableReason = lastReason ?? (signal?.aborted ? "aborted" : `timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
  };
  await Promise.all(selected.filter((x): x is RemoteCandidate => "candidates" in x).map(probe));
  signal?.throwIfAborted();
  // This machine's own Rex URL answering as some other host is a conflict, not a separate machine.
  for (const remote of atLocalUrl) {
    if (!remote.host.reachable || remote.host.hostId === local.hostId) continue;
    const message = `Rex host "${remote.host.label}" uses this machine's address but answered as host ${remote.host.hostId}, `
      + `not ${local.hostId}`;
    remote.host.reachable = false;
    remote.host.selector = null;
    addConflict(remote, message);
    warnings.push(message);
  }

  // Hosts that only proved their identity live: fold onto this machine or onto an earlier remote.
  const out: FleetHost[] = [];
  const byHostId = new Map<string, FleetHost>();
  if (local.hostId) byHostId.set(local.hostId, local);
  for (const x of selected) {
    const host = hostOf(x);
    const twin = host.reachable && host.hostId ? byHostId.get(host.hostId) : undefined;
    if (twin && twin !== host) {
      mergeAliases(twin, host);
      if (!out.includes(twin)) out.push(twin);
      warnings.push(`${host.label} is the same machine as ${twin.label}; updating it once`);
      continue;
    }
    if (host.reachable && host.hostId) {
      byHostId.set(host.hostId, host);
      if (!host.isLocal) host.id = host.hostId;
    }
    if (!out.includes(host)) out.push(host);
  }
  return finish(out);
}

// ---------------------------------------------------------------------------------------------------
// Default Rex runner

const OUTPUT_CAP = 8 * 1024 * 1024;
/** After the Rex client exits, how long a helper holding its pipes may keep them before the group is reaped. */
const DRAIN_GRACE_MS = 150;

/** PATH directories that hold version-manager shims, which can install or switch versions when run. */
const SHIM_DIR = /(?:^|\/)(?:mise|rtx|asdf|\.asdf)\/shims\/?$/;
const SHIM_TARGET = /\/(?:mise|rtx)$/;
/** A path inside a version-manager shim or mise command-wrapper directory. */
const SHIM_PATH = /\/(?:mise|rtx|asdf|\.asdf)\/(?:shims)\/|\/mise\/command-wrappers\//;

function realPathOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

const isShimLike = (path: string, real: string): boolean =>
  SHIM_PATH.test(path) || SHIM_PATH.test(real) || SHIM_TARGET.test(real);

/**
 * Resolve a bare command on PATH without running anything, skipping version-manager shims so a
 * lazy shim never runs (even on a dry run). A command with a slash is used as given.
 */
export function resolveGuardedCommand(bin: string, pathEnv: string | undefined): { path: string | null; shimOnly: boolean } {
  if (bin.includes("/")) return isShimLike(bin, realPathOf(bin)) ? { path: null, shimOnly: true } : { path: bin, shimOnly: false };
  let shimOnly = false;
  for (const dir of (pathEnv ?? "").split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, bin);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, fsConstants.X_OK);
    } catch {
      continue;
    }
    // Check both the PATH spelling and the file it resolves to.
    const real = realPathOf(candidate);
    if (SHIM_DIR.test(dir) || isShimLike(candidate, real)) {
      shimOnly = true;
      continue;
    }
    return { path: candidate, shimOnly: false };
  }
  return { path: null, shimOnly };
}

/**
 * Runs the `rex` CLI with no stdin, a bounded runtime, and AbortSignal support. The client runs as a
 * supervised process group: on timeout or abort the whole group is killed, and once the client exits
 * any helper still holding its stdout or stderr is reaped after a short drain, so an inherited pipe
 * can never hold the call open past its deadline.
 */
export function createDefaultRexExec(
  options: { bin?: string; defaultTimeoutMs?: number; pathEnv?: string } = {},
): RexExec {
  const bin = options.bin ?? "rex";
  const defaultTimeout = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    runRex(args, opts = {}) {
      const timeoutMs = opts.timeoutMs ?? defaultTimeout;
      const signal = opts.signal;
      const started = Date.now();
      return new Promise<ExecResult>((resolve) => {
        const empty = (extra: Partial<ExecResult>): void => resolve({
          exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: false, ...extra, durationMs: Date.now() - started,
        });
        if (signal?.aborted) return empty({ aborted: true });
        const resolved = resolveGuardedCommand(bin, options.pathEnv ?? process.env.PATH);
        if (resolved.path === null) {
          return empty({
            transportError: resolved.shimOnly
              ? `${bin} on PATH is only a version-manager shim; not running it`
              : `${bin} CLI not found on PATH`,
          });
        }
        const env: NodeJS.ProcessEnv = { ...process.env };
        for (const [key, value] of Object.entries(opts.env ?? {})) {
          if (value === null) delete env[key];
          else env[key] = value;
        }
        let sup: SupervisedChild;
        try {
          sup = spawnSupervised(resolved.path, args, { cwd: tmpdir(), env, pipeStdin: false });
        } catch (error) {
          return empty({ transportError: `could not run ${bin}: ${error instanceof Error ? error.message : String(error)}` });
        }
        let stdout = "", stderr = "";
        let timedOut = false, aborted = false, finished = false;
        let code: number | null = null;
        let spawnError: string | null = null;
        let drain: NodeJS.Timeout | undefined;
        const finish = (): void => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          if (drain) clearTimeout(drain);
          signal?.removeEventListener("abort", onAbort);
          sup.stdout.removeAllListeners("data");
          sup.stderr.removeAllListeners("data");
          // Keep draining until the group is gone so the supervisor never blocks on a full pipe.
          sup.stdout.resume();
          sup.stderr.resume();
          void sup.reap().catch(() => {}).finally(() => {
            sup.stdout.destroy();
            sup.stderr.destroy();
            const result: ExecResult = {
              exitCode: timedOut || aborted ? null : code,
              stdout,
              stderr,
              timedOut,
              aborted,
              durationMs: Date.now() - started,
            };
            if (spawnError) result.transportError = spawnError;
            else if (!timedOut && !aborted && (code === 126 || code === 127)) {
              result.transportError = code === 127 ? `${bin} CLI not found` : `could not run ${bin}`;
            }
            resolve(result);
          });
        };
        const onAbort = (): void => {
          aborted = true;
          finish();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(() => {
          timedOut = true;
          finish();
        }, Math.max(1, timeoutMs));
        sup.child.on("error", (err: NodeJS.ErrnoException) => {
          spawnError = `could not run ${bin}: ${err.message}`;
          finish();
        });
        sup.stdout.on("data", (d: Buffer) => {
          if (stdout.length < OUTPUT_CAP) stdout += d.toString("utf8");
        });
        sup.stderr.on("data", (d: Buffer) => {
          if (stderr.length < OUTPUT_CAP) stderr += d.toString("utf8");
        });
        sup.stdout.on("error", () => {});
        sup.stderr.on("error", () => {});
        let streamsEnded = 0;
        let commandDone = false;
        const streamEnded = (): void => {
          streamsEnded++;
          if (streamsEnded === 2 && commandDone) finish();
        };
        sup.stdout.on("end", streamEnded);
        sup.stderr.on("end", streamEnded);
        void sup.ended.then((status) => {
          code = status;
          commandDone = true;
          // Output is already in the pipes; a helper holding them open must not stall the call.
          if (streamsEnded === 2) finish();
          else drain = setTimeout(finish, DRAIN_GRACE_MS);
        });
      });
    },
  };
}
