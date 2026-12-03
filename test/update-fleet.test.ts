import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  createDefaultRexExec, discoverFleet, normalizeEndpoint, parseHostsFilter, resolveGuardedCommand, type FleetHost,
} from "../src/update/fleet.ts";
import { UpdateError, type ExecResult, type RexExec } from "../src/update/types.ts";

// ---------------------------------------------------------------------------------------------------
// Fixtures

const LOCAL_HOST_ID = "5079365b-83a4-4afe-b216-486226dd7d43";
const AFK_HOST_ID = "fe17455a-d011-4e99-ac84-81e42caa5c90";
const CLAWD_HOST_ID = "11111111-2222-3333-4444-555555555555";

/** Real `rex hosts --json` from Mercury.local, 2026-12-01. */
const REAL_HOSTS = {
  home: {
    label: "",
    endpoint: "unix:///Users/jesse/Library/Application%20Support/rex/server.sock",
    this_machine: true,
    reached: true,
  },
  hosts: [
    {
      host: {
        id: "host:01a23514-81e3-7470-a439-46e45c613c6d",
        label: "afk",
        endpoints: ["https://rex-afk.tail6bbdcb.ts.net", "ssh://boundsj@afk"],
        host_id: AFK_HOST_ID,
        added_from: "Mercury.local",
        updated_at: "2026-12-02T04:49:17.860353Z",
      },
      from: "home",
      held: false,
    },
    {
      host: {
        id: "host:01a22969-4751-71ec-b640-368482c5dbee",
        label: "clawd",
        endpoints: [
          "https://rex-clawd-mac-mini.tail6bbdcb.ts.net",
          "ssh://clawd@clawds-mac-mini.tail6bbdcb.ts.net",
          "ssh://clawd@Clawds-Mac-mini.local",
        ],
        added_from: "Mercury.local",
        updated_at: "2026-11-29T22:44:01.28982Z",
      },
      from: "home",
      held: false,
    },
    {
      host: {
        endpoints: ["https://rex-clawd-mac-mini.tail6bbdcb.ts.net"],
        icon: "macmini",
        id: "host:9a2d92a6-0b51-42a8-9de4-a36bcad63814",
        label: "Clawd Mac Mini",
        updated_at: "2026-11-29T22:57:33.657685Z",
      },
      from: "home",
      held: false,
    },
    {
      host: {
        endpoints: ["https://rex-afk.tail6bbdcb.ts.net"],
        icon: "globe",
        id: "host:9e3db56c-2f6d-4da2-8f4d-7f6988182687",
        label: "rex-afk.tail6bbdcb.ts.net",
        updated_at: "2026-12-02T04:52:48.976368Z",
      },
      from: "home",
      held: false,
    },
  ],
  warnings: [],
};

function status(hostId: string | null, url: string | null = null): string {
  const tailscale = url ? { state: "running", dns_name: new URL(url).hostname, https: { state: "available", url } } : undefined;
  return JSON.stringify({ endpoint: "unix:///tmp/rex.sock", host_id: hostId, rex_version: "0.1.0-preview.25", tailscale });
}

const LOCAL_STATUS = status(LOCAL_HOST_ID, "https://rex-mercury.tail6bbdcb.ts.net");

const ok = (stdout: string): ExecResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false, aborted: false, durationMs: 1 });
const fail = (stderr: string, exitCode = 1): ExecResult => ({ exitCode, stdout: "", stderr, timedOut: false, aborted: false, durationMs: 1 });
const missing: ExecResult = {
  exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: false, transportError: "rex CLI not found on PATH", durationMs: 0,
};

/** Fake Rex: answers by joined args; unknown calls fail like an unknown `-S` host. Records every call. */
type RunOpts = Parameters<RexExec["runRex"]>[1];
type Answer = ExecResult | ((opts: RunOpts) => ExecResult | Promise<ExecResult>);

function fakeRex(answers: Record<string, Answer>): RexExec & { calls: string[][]; opts: RunOpts[] } {
  const calls: string[][] = [];
  const opts: RunOpts[] = [];
  return {
    calls,
    opts,
    async runRex(args, o) {
      calls.push(args);
      opts.push(o);
      const answer = answers[args.join(" ")];
      if (answer === undefined) return fail(`error: unknown host ${args[1] ?? ""}`);
      return typeof answer === "function" ? answer(o) : answer;
    },
  };
}

const LOCAL_KEY = "server status --json --autostart=false";
const remoteKey = (selector: string): string => `-S ${selector} server status --json --autostart=false`;
const probedSelectors = (rex: { calls: string[][] }): string[] => rex.calls.filter((c) => c[0] === "-S").map((c) => c[1]!);

function realFleetRex(overrides: Record<string, Answer> = {}) {
  return fakeRex({
    [LOCAL_KEY]: ok(LOCAL_STATUS),
    "hosts --json": ok(JSON.stringify(REAL_HOSTS)),
    [remoteKey("afk")]: ok(status(AFK_HOST_ID, "https://rex-afk.tail6bbdcb.ts.net")),
    [remoteKey("Clawd Mac Mini")]: ok(status(CLAWD_HOST_ID, "https://rex-clawd-mac-mini.tail6bbdcb.ts.net")),
    ...overrides,
  });
}

const byLabel = (hosts: FleetHost[], label: string): FleetHost => {
  const host = hosts.find((h) => h.label === label);
  assert.ok(host, `no host labeled ${label} in ${hosts.map((h) => h.label).join(", ")}`);
  return host;
};

// ---------------------------------------------------------------------------------------------------
// Flags and endpoints

test("parseHostsFilter splits commas and repeated flags, trimming names", () => {
  assert.deepEqual(parseHostsFilter(["afk, Clawd Mac Mini", "local"]), ["afk", "Clawd Mac Mini", "local"]);
});

test("parseHostsFilter rejects empty values with exit code 2", () => {
  for (const flags of [[""], ["afk,"], [" , "], ["afk,,clawd"], []]) {
    assert.throws(() => parseHostsFilter(flags), (e: unknown) => e instanceof UpdateError && e.exitCode === 2, JSON.stringify(flags));
  }
});

test("normalizeEndpoint lowercases scheme and host and drops credentials, query, fragment and trailing slash", () => {
  assert.equal(normalizeEndpoint("https://REX-AFK.tail6bbdcb.ts.net/"), "https://rex-afk.tail6bbdcb.ts.net");
  assert.equal(normalizeEndpoint("HTTPS://user:pw@Rex-Afk.tail6bbdcb.ts.net/?token=abc#x"), "https://rex-afk.tail6bbdcb.ts.net");
  assert.equal(normalizeEndpoint("ssh://clawd@Clawds-Mac-mini.local"), "ssh://clawds-mac-mini.local");
  assert.equal(normalizeEndpoint("ssh://clawd@clawds-mac-mini.local/"), "ssh://clawds-mac-mini.local");
  assert.equal(normalizeEndpoint("https://host:8443/rex/"), "https://host:8443/rex");
});

// ---------------------------------------------------------------------------------------------------
// Grouping and labels

test("real 4-entry rex hosts list collapses to local, Clawd Mac Mini and afk", async () => {
  const rex = realFleetRex();
  const { hosts, warnings } = await discoverFleet({ localLabel: "Mercury" }, rex);
  assert.deepEqual(hosts.map((h) => h.label), ["Mercury", "afk", "Clawd Mac Mini"]);
  assert.deepEqual(warnings, []);

  const local = hosts[0]!;
  assert.equal(local.isLocal, true);
  assert.equal(local.id, "local");
  assert.equal(local.hostId, LOCAL_HOST_ID);
  assert.equal(local.selector, null);
  assert.equal(local.reachable, true);
  for (const alias of ["local", "this", "Mercury"]) assert.ok(local.aliases.includes(alias), alias);

  const afk = byLabel(hosts, "afk");
  assert.equal(afk.id, AFK_HOST_ID);
  assert.equal(afk.hostId, AFK_HOST_ID);
  assert.equal(afk.selector, "afk");
  assert.equal(afk.reachable, true);
  assert.equal(afk.endpoint, "https://rex-afk.tail6bbdcb.ts.net");
  for (const alias of ["afk", "rex-afk.tail6bbdcb.ts.net"]) assert.ok(afk.aliases.includes(alias), alias);

  const clawd = byLabel(hosts, "Clawd Mac Mini");
  assert.equal(clawd.isLocal, false);
  assert.equal(clawd.selector, "Clawd Mac Mini");
  assert.equal(clawd.hostId, CLAWD_HOST_ID);
  assert.equal(clawd.id, CLAWD_HOST_ID, "id adopts the live host_id when Rex Settings had none");
  assert.equal(clawd.reachable, true);
  for (const alias of ["clawd", "Clawd Mac Mini", "clawds-mac-mini.local", "rex-clawd-mac-mini.tail6bbdcb.ts.net"]) {
    assert.ok(clawd.aliases.includes(alias), alias);
  }
  // One probe per remote host when the friendly label works.
  assert.deepEqual(probedSelectors(rex).sort(), ["Clawd Mac Mini", "afk"]);
});

test("entries sharing an endpoint but disagreeing on host_id are not merged and report a conflict", async () => {
  const hostsJson = {
    hosts: [
      { host: { label: "afk", endpoints: ["https://rex-afk.tail6bbdcb.ts.net", "ssh://afk"], host_id: AFK_HOST_ID } },
      { host: { label: "afk-old", endpoints: ["https://REX-AFK.tail6bbdcb.ts.net/"], host_id: "99999999-old" } },
    ],
    warnings: [],
  };
  const rex = fakeRex({ [LOCAL_KEY]: ok(LOCAL_STATUS), "hosts --json": ok(JSON.stringify(hostsJson)) });
  const { hosts, warnings } = await discoverFleet({ localLabel: "Mercury" }, rex);
  assert.equal(hosts.length, 3);
  for (const label of ["afk", "afk-old"]) {
    const host = byLabel(hosts, label);
    assert.equal(host.reachable, false);
    assert.equal(host.unreachableReason, "host identity conflict");
    assert.match(host.conflictError ?? "", /different host IDs/);
  }
  assert.notEqual(byLabel(hosts, "afk").id, byLabel(hosts, "afk-old").id);
  assert.ok(warnings.some((w) => /different host IDs/.test(w)));
  assert.deepEqual(probedSelectors(rex), [], "conflicting hosts are never contacted");
});

test("a recycled endpoint answering with a different host_id is rejected as an identity mismatch", async () => {
  const imposter = ok(status("deadbeef-new-machine", "https://rex-afk.tail6bbdcb.ts.net"));
  const rex = realFleetRex({
    [remoteKey("afk")]: imposter,
    [remoteKey("rex-afk.tail6bbdcb.ts.net")]: imposter,
    [remoteKey("https://rex-afk.tail6bbdcb.ts.net")]: imposter,
    [remoteKey("ssh://boundsj@afk")]: imposter,
  });
  const { hosts, warnings } = await discoverFleet({ hosts: ["afk"] }, rex);
  assert.equal(hosts.length, 1);
  const afk = hosts[0]!;
  assert.equal(afk.reachable, false);
  assert.equal(afk.unreachableReason, "host identity mismatch (recycled endpoint)");
  assert.equal(afk.selector, null);
  assert.equal(afk.hostId, AFK_HOST_ID, "keeps the expected id, never adopts the imposter's");
  assert.ok(warnings.some((w) => w.includes("deadbeef-new-machine")));
});

test("a down friendly label falls back to a working SSH alias but keeps the friendly label", async () => {
  const rex = realFleetRex({
    [remoteKey("Clawd Mac Mini")]: fail("error: https://rex-clawd-mac-mini.tail6bbdcb.ts.net: connection refused"),
    [remoteKey("clawd")]: ok(status(CLAWD_HOST_ID)),
  });
  const { hosts } = await discoverFleet({ hosts: ["Clawd Mac Mini"] }, rex);
  assert.equal(hosts.length, 1);
  const clawd = hosts[0]!;
  assert.equal(clawd.label, "Clawd Mac Mini");
  assert.equal(clawd.selector, "clawd");
  assert.equal(clawd.reachable, true);
  assert.equal(clawd.hostId, CLAWD_HOST_ID);
  assert.deepEqual(probedSelectors(rex), ["Clawd Mac Mini", "clawd"]);
});

test("an alias named explicitly with --hosts is tried before the friendly label", async () => {
  const rex = realFleetRex({
    [remoteKey("Clawd Mac Mini")]: fail("error: connection refused"),
    [remoteKey("clawd")]: ok(status(CLAWD_HOST_ID)),
  });
  const { hosts } = await discoverFleet({ hosts: ["clawd"] }, rex);
  assert.equal(hosts[0]!.label, "Clawd Mac Mini");
  assert.equal(hosts[0]!.selector, "clawd");
  assert.deepEqual(probedSelectors(rex), ["clawd"], "the explicitly selected route is probed first and wins");
});

test("a hanging friendly label does not starve a working fallback alias", async () => {
  let hungAborted = false;
  const rex = realFleetRex({
    // Hangs until the probe cancels it (or its own timeout), like an unresponsive HTTPS endpoint.
    [remoteKey("Clawd Mac Mini")]: (o) => new Promise<ExecResult>((resolve) => {
      const timer = setTimeout(() => resolve({ ...fail(""), exitCode: null, timedOut: true }), o?.timeoutMs ?? 60_000);
      o?.signal?.addEventListener("abort", () => {
        hungAborted = true;
        clearTimeout(timer);
        resolve({ ...fail(""), exitCode: null, aborted: true });
      }, { once: true });
    }),
    [remoteKey("clawd")]: ok(status(CLAWD_HOST_ID)),
  });
  const started = Date.now();
  const { hosts } = await discoverFleet({ hosts: ["Clawd Mac Mini"], timeoutMs: 4_000 }, rex);
  const elapsed = Date.now() - started;
  const clawd = hosts[0]!;
  assert.equal(clawd.reachable, true);
  assert.equal(clawd.selector, "clawd");
  assert.equal(clawd.hostId, CLAWD_HOST_ID);
  assert.ok(elapsed < 3_000, `fallback should win well before the 4s budget (took ${elapsed} ms)`);
  assert.equal(hungAborted, true, "the losing route is cancelled once a verified route wins");
  assert.deepEqual(probedSelectors(rex).slice(0, 2), ["Clawd Mac Mini", "clawd"]);
});

test("a host whose every route fails is unreachable with a short, redacted reason", async () => {
  const rex = realFleetRex({
    [remoteKey("afk")]: fail("error: dial https://user:hunter2@rex-afk.tail6bbdcb.ts.net: connection refused\nstack..."),
  });
  // Every other candidate falls through to the fake's default "unknown host" failure.
  const { hosts } = await discoverFleet({ hosts: ["afk"] }, rex);
  const afk = hosts[0]!;
  assert.equal(afk.reachable, false);
  assert.ok(afk.unreachableReason);
  assert.doesNotMatch(afk.unreachableReason, /hunter2|\n/);
  // The explicitly named label and the SSH route to host "afk" come first, then the other routes.
  assert.deepEqual(probedSelectors(rex), ["afk", "ssh://boundsj@afk", "rex-afk.tail6bbdcb.ts.net", "https://rex-afk.tail6bbdcb.ts.net"]);
});

// ---------------------------------------------------------------------------------------------------
// Self host

test("a self entry matching the local host_id folds onto the local host", async () => {
  const hostsJson = {
    hosts: [
      ...REAL_HOSTS.hosts,
      { host: { label: "self-ssh", endpoints: ["ssh://jesse@self-ssh.example"], host_id: LOCAL_HOST_ID } },
    ],
  };
  const rex = realFleetRex({ "hosts --json": ok(JSON.stringify(hostsJson)) });
  const { hosts } = await discoverFleet({ hosts: ["SELF-SSH", "this"], localLabel: "This Mac" }, rex);
  assert.equal(hosts.length, 1, "selected once");
  assert.equal(hosts[0]!.isLocal, true);
  assert.equal(hosts[0]!.label, "This Mac");
  assert.ok(hosts[0]!.aliases.includes("self-ssh"));
  assert.deepEqual(probedSelectors(rex), []);
});

test("a self entry matching the local Tailscale URL folds onto the local host", async () => {
  const hostsJson = {
    hosts: [...REAL_HOSTS.hosts, { host: { label: "Mercury Studio", icon: "macbook", endpoints: ["https://REX-MERCURY.tail6bbdcb.ts.net/"] } }],
  };
  // With no saved host_id, the entry folds only after its live host_id matches this machine's.
  const answers = { "hosts --json": ok(JSON.stringify(hostsJson)), [remoteKey("Mercury Studio")]: ok(LOCAL_STATUS) };
  const rex = realFleetRex(answers);
  const all = await discoverFleet({ localLabel: "Mercury" }, rex);
  assert.deepEqual(all.hosts.map((h) => h.label), ["Mercury", "afk", "Clawd Mac Mini"]);
  assert.ok(all.hosts[0]!.aliases.includes("Mercury Studio"));
  assert.ok(probedSelectors(rex).includes("Mercury Studio"));

  const only = await discoverFleet({ hosts: ["mercury studio"], localLabel: "Mercury" }, realFleetRex(answers));
  assert.equal(only.hosts.length, 1);
  assert.equal(only.hosts[0]!.isLocal, true);
});

test("a remote entry that proves live to be this machine folds onto the local host", async () => {
  const hostsJson = { hosts: [{ host: { label: "me-over-ssh", endpoints: ["ssh://jesse@mercury.local"] } }] };
  const rex = fakeRex({
    [LOCAL_KEY]: ok(LOCAL_STATUS),
    "hosts --json": ok(JSON.stringify(hostsJson)),
    [remoteKey("me-over-ssh")]: ok(status(LOCAL_HOST_ID)),
  });
  const { hosts } = await discoverFleet({ hosts: ["me-over-ssh"], localLabel: "Mercury" }, rex);
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0]!.isLocal, true);
  assert.ok(hosts[0]!.aliases.includes("me-over-ssh"));
});

// ---------------------------------------------------------------------------------------------------
// Selection

test("--hosts selects in requested order, deduped, case-insensitively by label or alias", async () => {
  const rex = realFleetRex();
  const { hosts } = await discoverFleet({ hosts: ["CLAWD", "afk", "Clawd Mac Mini", "local", "rex-afk.tail6bbdcb.ts.net"], localLabel: "Mercury" }, rex);
  assert.deepEqual(hosts.map((h) => h.label), ["Clawd Mac Mini", "afk", "Mercury"]);
});

test("--hosts filters before probing, so an unselected offline host is never contacted", async () => {
  const rex = realFleetRex({
    [remoteKey("Clawd Mac Mini")]: () => {
      throw new Error("offline host must not be probed");
    },
  });
  const { hosts } = await discoverFleet({ hosts: ["afk"] }, rex);
  assert.deepEqual(hosts.map((h) => h.label), ["afk"]);
  assert.deepEqual(probedSelectors(rex), ["afk"]);
});

test("--hosts with an unknown name fails with exit code 2 and lists available hosts", async () => {
  const rex = realFleetRex();
  await assert.rejects(discoverFleet({ hosts: ["afk", "nope"], localLabel: "Mercury" }, rex), (e: unknown) => {
    assert.ok(e instanceof UpdateError);
    assert.equal(e.exitCode, 2);
    assert.match(e.message, /nope/);
    assert.match(e.message, /Mercury, afk, Clawd Mac Mini/);
    return true;
  });
  assert.deepEqual(probedSelectors(rex), [], "nothing is probed when the filter is invalid");
});

test("--hosts with an empty value fails with exit code 2", async () => {
  await assert.rejects(discoverFleet({ hosts: ["afk,"] }, realFleetRex()), (e: unknown) => e instanceof UpdateError && e.exitCode === 2);
});

test("--local skips rex hosts entirely and returns only the local host", async () => {
  const rex = realFleetRex();
  const { hosts } = await discoverFleet({ localOnly: true, localLabel: "Mercury" }, rex);
  assert.deepEqual(hosts.map((h) => h.label), ["Mercury"]);
  assert.equal(hosts[0]!.hostId, LOCAL_HOST_ID);
  assert.ok(!rex.calls.some((c) => c[0] === "hosts"));
  assert.deepEqual(probedSelectors(rex), []);
});

test("--local with --hosts is a usage error", async () => {
  await assert.rejects(discoverFleet({ localOnly: true, hosts: ["afk"] }, realFleetRex()), (e: unknown) => e instanceof UpdateError && e.exitCode === 2);
});

// ---------------------------------------------------------------------------------------------------
// Missing or broken Rex

test("missing rex CLI under --local still returns a usable local host", async () => {
  const rex = fakeRex({ [LOCAL_KEY]: missing });
  const { hosts, warnings } = await discoverFleet({ localOnly: true, localLabel: "Mercury" }, rex);
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0]!.isLocal, true);
  assert.equal(hosts[0]!.reachable, true);
  assert.equal(hosts[0]!.hostId, null);
  assert.deepEqual(warnings, []);
});

test("missing rex CLI in fleet mode returns the local host with clear warnings", async () => {
  const rex = fakeRex({ [LOCAL_KEY]: missing, "hosts --json": missing });
  const { hosts, warnings } = await discoverFleet({ localLabel: "Mercury" }, rex);
  assert.deepEqual(hosts.map((h) => h.label), ["Mercury"]);
  assert.ok(warnings.some((w) => /Could not list Rex hosts \(rex CLI not found on PATH\)/.test(w)), warnings.join("\n"));
});

test("missing rex CLI with a remote --hosts name fails cleanly with exit code 1", async () => {
  const rex = fakeRex({ [LOCAL_KEY]: missing, "hosts --json": missing });
  await assert.rejects(discoverFleet({ hosts: ["afk"], localLabel: "Mercury" }, rex), (e: unknown) => {
    assert.ok(e instanceof UpdateError);
    assert.equal(e.exitCode, 1);
    assert.match(e.message, /rex CLI not found/);
    return true;
  });
});

test("local server down still allows fleet discovery, without self folding", async () => {
  const rex = realFleetRex({ [LOCAL_KEY]: fail("error: Rex server is not running") });
  const { hosts, warnings } = await discoverFleet({ localLabel: "Mercury" }, rex);
  assert.deepEqual(hosts.map((h) => h.label), ["Mercury", "afk", "Clawd Mac Mini"]);
  assert.equal(hosts[0]!.hostId, null);
  assert.ok(warnings.some((w) => /local Rex server status \(Rex server is not running\)/.test(w)));
});

test("rex hosts warnings are passed through redacted", async () => {
  const rex = realFleetRex({
    "hosts --json": ok(JSON.stringify({ ...REAL_HOSTS, warnings: ["peer https://bob:s3cret@x.example unreachable"] })),
  });
  const { warnings } = await discoverFleet({}, rex);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0]!, /s3cret/);
});

test("an already aborted signal stops discovery before any Rex call", async () => {
  const rex = realFleetRex();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(discoverFleet({ signal: controller.signal }, rex));
  assert.equal(rex.calls.length, 0);
});

// ---------------------------------------------------------------------------------------------------
// Default runner

test("default runner reports a missing binary as a transport error", async () => {
  const exec = createDefaultRexExec({ bin: "rex-pack-definitely-not-installed" });
  const result = await exec.runRex(["version"]);
  assert.equal(result.exitCode, null);
  assert.match(result.transportError ?? "", /not found/);
});

test("default runner captures output and exit code", async () => {
  const exec = createDefaultRexExec({ bin: process.execPath });
  const result = await exec.runRex(["-e", "process.stdout.write('hi'); process.stderr.write('err'); process.exit(3)"]);
  assert.equal(result.exitCode, 3);
  assert.equal(result.stdout, "hi");
  assert.equal(result.stderr, "err");
  assert.equal(result.timedOut, false);
});

test("default runner gives the child no stdin", async () => {
  const exec = createDefaultRexExec({ bin: process.execPath });
  const result = await exec.runRex(["-e", "let n=0;process.stdin.on('data',d=>n+=d.length).on('end',()=>console.log(n))"], { timeoutMs: 5_000 });
  assert.equal(result.stdout.trim(), "0");
});

test("default runner enforces its timeout and honors abort", async () => {
  const exec = createDefaultRexExec({ bin: process.execPath });
  const timed = await exec.runRex(["-e", "setTimeout(() => {}, 60_000)"], { timeoutMs: 200 });
  assert.equal(timed.timedOut, true);
  assert.equal(timed.exitCode, null);
  assert.ok(timed.durationMs < 5_000);

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const aborted = await exec.runRex(["-e", "setTimeout(() => {}, 60_000)"], { timeoutMs: 30_000, signal: controller.signal });
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.exitCode, null);
});

// ---------------------------------------------------------------------------------------------------
// Round 1 review regressions

test("an empty live status is rejected even when Rex Settings recorded a host_id (Finding 1)", async () => {
  const rex = realFleetRex({
    [remoteKey("afk")]: ok("{}"),
    [remoteKey("rex-afk.tail6bbdcb.ts.net")]: ok(status(null)),
    [remoteKey("https://rex-afk.tail6bbdcb.ts.net")]: ok(JSON.stringify({ host_id: "" })),
    [remoteKey("ssh://boundsj@afk")]: ok(JSON.stringify({ host_id: "   " })),
  });
  const { hosts } = await discoverFleet({ hosts: ["afk"] }, rex);
  const afk = hosts[0]!;
  assert.equal(afk.reachable, false);
  assert.equal(afk.selector, null);
  assert.match(afk.unreachableReason ?? "", /no host ID/);
  assert.equal(probedSelectors(rex).length, 4, "every route was tried; none was accepted without a live ID");
});

test("a host with no saved host_id is not verified by a status without a live host_id (Finding 1)", async () => {
  const rex = realFleetRex({
    [remoteKey("Clawd Mac Mini")]: ok("{}"),
    [remoteKey("clawd")]: ok(status(null)),
  });
  const { hosts } = await discoverFleet({ hosts: ["Clawd Mac Mini"] }, rex);
  assert.equal(hosts[0]!.reachable, false);
  assert.equal(hosts[0]!.hostId, null);
});

test("the local status call unsets REX_SERVER so a remote can never fold onto local (Finding 2)", async () => {
  const rex = realFleetRex();
  await discoverFleet({ localLabel: "Mercury" }, rex);
  const localIndex = rex.calls.findIndex((c) => c.join(" ") === LOCAL_KEY);
  assert.ok(localIndex >= 0);
  assert.deepEqual(rex.opts[localIndex]?.env, { REX_SERVER: null });
  // Remote probes route with -S, never through the local override.
  for (const [i, c] of rex.calls.entries()) if (c[0] === "-S") assert.equal(rex.opts[i]?.env, undefined);
});

test("default runner applies env changes and unsets a null variable (Finding 2)", async () => {
  const previous = process.env.REX_SERVER;
  process.env.REX_SERVER = "https://remote.example";
  try {
    const exec = createDefaultRexExec({ bin: process.execPath });
    const script = "process.stdout.write(JSON.stringify([process.env.REX_SERVER ?? null, process.env.EXTRA ?? null]))";
    const cleared = await exec.runRex(["-e", script], { timeoutMs: 5_000, env: { REX_SERVER: null, EXTRA: "x" } });
    assert.deepEqual(JSON.parse(cleared.stdout), [null, "x"]);
    const inherited = await exec.runRex(["-e", script], { timeoutMs: 5_000 });
    assert.deepEqual(JSON.parse(inherited.stdout), ["https://remote.example", null]);
  } finally {
    if (previous === undefined) delete process.env.REX_SERVER;
    else process.env.REX_SERVER = previous;
  }
});

const TWO_ACCOUNTS = {
  hosts: [
    { host: { label: "alice-box", endpoints: ["ssh://alice@shared.example"] } },
    { host: { label: "bob-box", endpoints: ["ssh://bob@shared.example"] } },
  ],
};

test("two SSH accounts on one machine stay separate hosts before identity is verified (Finding 3)", async () => {
  const rex = fakeRex({
    [LOCAL_KEY]: ok(LOCAL_STATUS),
    "hosts --json": ok(JSON.stringify(TWO_ACCOUNTS)),
    [remoteKey("alice-box")]: ok(status("alice-server-id")),
    [remoteKey("bob-box")]: ok(status("bob-server-id")),
  });
  const { hosts } = await discoverFleet({ localLabel: "Mercury" }, rex);
  assert.deepEqual(hosts.map((h) => h.label), ["Mercury", "alice-box", "bob-box"]);
  assert.equal(byLabel(hosts, "bob-box").hostId, "bob-server-id");
  assert.equal(byLabel(hosts, "alice-box").hostId, "alice-server-id");
  // Display aliases never carry the SSH user.
  for (const h of hosts) for (const a of h.aliases) assert.doesNotMatch(a, /alice@|bob@/);
});

test("selecting one SSH account probes only that account's route (Finding 3)", async () => {
  const rex = fakeRex({
    [LOCAL_KEY]: ok(LOCAL_STATUS),
    "hosts --json": ok(JSON.stringify(TWO_ACCOUNTS)),
    [remoteKey("bob-box")]: ok(status("bob-server-id")),
  });
  const { hosts } = await discoverFleet({ hosts: ["bob-box"] }, rex);
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0]!.hostId, "bob-server-id");
  assert.deepEqual(probedSelectors(rex), ["bob-box"]);
});

test("a --hosts name matching separate unverified machines is ambiguous with exit code 2 (Finding 3)", async () => {
  const rex = fakeRex({ [LOCAL_KEY]: ok(LOCAL_STATUS), "hosts --json": ok(JSON.stringify(TWO_ACCOUNTS)) });
  await assert.rejects(discoverFleet({ hosts: ["shared.example"] }, rex), (e: unknown) => {
    assert.ok(e instanceof UpdateError);
    assert.equal(e.exitCode, 2);
    assert.match(e.message, /ambiguous/);
    assert.match(e.message, /alice-box, bob-box/);
    return true;
  });
  assert.deepEqual(probedSelectors(rex), []);
});

test("endpoint-derived labels and errors never carry credentials or query strings (Finding 12)", async () => {
  const raw = "https://jesse:hunter2@rex-box.example.ts.net/?token=abc123#frag";
  const rex = fakeRex({
    [LOCAL_KEY]: ok(LOCAL_STATUS),
    "hosts --json": ok(JSON.stringify({ hosts: [{ host: { endpoints: [raw] } }] })),
    [remoteKey(raw)]: ok(status("box-id")),
  });
  const { hosts } = await discoverFleet({ localLabel: "Mercury" }, rex);
  const box = hosts[1]!;
  assert.equal(box.label, "https://rex-box.example.ts.net");
  assert.equal(box.selector, raw, "the raw routing value stays private in the selector");
  assert.equal(box.reachable, true);
  for (const value of [box.label, box.endpoint ?? "", ...box.aliases]) assert.doesNotMatch(value, /hunter2|abc123|frag/);

  await assert.rejects(discoverFleet({ hosts: ["https://u:s3cret@nope.example/?api_key=zzz"] }, rex), (e: unknown) => {
    assert.ok(e instanceof UpdateError);
    assert.doesNotMatch(e.message, /s3cret|zzz|hunter2|abc123/);
    return true;
  });
});

test("failure reasons strip URL credentials and query strings (Finding 12)", async () => {
  const rex = fakeRex({
    [LOCAL_KEY]: ok(LOCAL_STATUS),
    "hosts --json": ok(JSON.stringify({ hosts: [{ host: { label: "afk", endpoints: [] } }] })),
    [remoteKey("afk")]: fail("error: GET https://rex-afk.example/status?sig=XYZsecret failed"),
  });
  const { hosts } = await discoverFleet({ hosts: ["afk"], timeoutMs: 2_000 }, rex);
  assert.match(hosts[0]!.unreachableReason ?? "", /rex-afk\.example\/status/);
  assert.doesNotMatch(hosts[0]!.unreachableReason ?? "", /XYZsecret/);
});

test("a failed rex hosts listing sets discoveryError in fleet mode only (Finding 22)", async () => {
  const failing = fakeRex({ [LOCAL_KEY]: ok(LOCAL_STATUS), "hosts --json": fail("error: settings unreadable") });
  const fleet = await discoverFleet({ localLabel: "Mercury" }, failing);
  assert.match(fleet.discoveryError ?? "", /Could not list Rex hosts \(settings unreadable\)/);
  assert.ok(fleet.warnings.some((w) => /Could not list Rex hosts/.test(w)));
  assert.deepEqual(fleet.hosts.map((h) => h.label), ["Mercury"]);

  const garbled = await discoverFleet({ localLabel: "Mercury" }, fakeRex({ [LOCAL_KEY]: ok(LOCAL_STATUS), "hosts --json": ok("nope") }));
  assert.match(garbled.discoveryError ?? "", /unexpected/);

  const localOnly = await discoverFleet({ localOnly: true }, fakeRex({ "hosts --json": fail("boom") }));
  assert.equal(localOnly.discoveryError ?? null, null);
  const healthy = await discoverFleet({ localLabel: "Mercury" }, realFleetRex());
  assert.equal(healthy.discoveryError, null);
});

test("default runner returns within its deadline when a helper inherits its pipes (Finding 20)", async () => {
  const exec = createDefaultRexExec({ bin: "/bin/sh" });
  const result = await exec.runRex(["-c", "sleep 30 & echo $!; exit 0"], { timeoutMs: 3_000 });
  assert.ok(result.durationMs < 2_000, `took ${result.durationMs} ms`);
  assert.equal(result.exitCode, 0);
  const helper = Number(result.stdout.trim());
  assert.ok(Number.isInteger(helper) && helper > 0, result.stdout);
  await new Promise((r) => setTimeout(r, 100));
  assert.throws(() => process.kill(helper, 0), "the helper holding the pipe was reaped with the group");

  const timed = await exec.runRex(["-c", "sleep 30 & sleep 30"], { timeoutMs: 200 });
  assert.equal(timed.timedOut, true);
  assert.ok(timed.durationMs < 2_000, `timed out call took ${timed.durationMs} ms`);
});

test("default runner resolves rex past version-manager shims and never runs a lazy shim (Finding 6)", async () => {
  const root = mkdtempSync(join(tmpdir(), "rex-guard-"));
  try {
    const shims = join(root, "mise", "shims");
    const real = join(root, "bin");
    mkdirSync(shims, { recursive: true });
    mkdirSync(real, { recursive: true });
    const marker = join(root, "shim-ran");
    writeFileSync(join(shims, "rex"), `#!/bin/sh\ntouch '${marker}'\necho shim\n`);
    writeFileSync(join(real, "rex"), "#!/bin/sh\necho real \"$@\"\n");
    chmodSync(join(shims, "rex"), 0o755);
    chmodSync(join(real, "rex"), 0o755);

    assert.deepEqual(resolveGuardedCommand("rex", [shims, real].join(delimiter)), { path: join(real, "rex"), shimOnly: false });
    const exec = createDefaultRexExec({ pathEnv: [shims, real].join(delimiter) });
    const result = await exec.runRex(["version"], { timeoutMs: 5_000 });
    assert.equal(result.stdout.trim(), "real version");
    assert.equal(existsSync(marker), false);

    const shimOnly = createDefaultRexExec({ pathEnv: shims });
    const refused = await shimOnly.runRex(["version"], { timeoutMs: 5_000 });
    assert.equal(refused.exitCode, null);
    assert.match(refused.transportError ?? "", /shim/);
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------
// Round 2 regressions

const MERCURY_DNS = "rex-mercury.tail6bbdcb.ts.net";
/** Two SSH accounts on this machine's own hostname, neither with a saved host_id. */
const LOCAL_ACCOUNTS = {
  hosts: [
    { host: { label: "alice-here", endpoints: [`ssh://alice@${MERCURY_DNS}`] } },
    { host: { label: "bob-here", endpoints: [`ssh://bob@${MERCURY_DNS}`] } },
  ],
};

function localAccountsRex(overrides: Record<string, Answer> = {}) {
  return fakeRex({
    [LOCAL_KEY]: ok(LOCAL_STATUS),
    "hosts --json": ok(JSON.stringify(LOCAL_ACCOUNTS)),
    [remoteKey("alice-here")]: ok(status(LOCAL_HOST_ID)),
    [remoteKey("bob-here")]: ok(status("bob-server-id")),
    [remoteKey(`ssh://bob@${MERCURY_DNS}`)]: ok(status("bob-server-id")),
    ...overrides,
  });
}

test("selecting another SSH account on this machine never selects the coordinator (R1-3)", async () => {
  const rex = localAccountsRex();
  const { hosts } = await discoverFleet({ hosts: ["bob-here"], localLabel: "Mercury" }, rex);
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0]!.isLocal, false);
  assert.equal(hosts[0]!.hostId, "bob-server-id");
  assert.deepEqual(probedSelectors(rex), ["bob-here"], "the account was verified live, not folded by hostname");
});

test("an unverified entry on this machine's hostname folds onto local only after its live host_id agrees (R1-3)", async () => {
  const rex = localAccountsRex();
  const { hosts } = await discoverFleet({ localLabel: "Mercury" }, rex);
  assert.deepEqual(hosts.map((h) => h.label), ["Mercury", "bob-here"]);
  assert.ok(byLabel(hosts, "Mercury").aliases.includes("alice-here"));
  assert.equal(byLabel(hosts, "bob-here").hostId, "bob-server-id");
  assert.deepEqual(new Set(probedSelectors(rex)), new Set(["alice-here", "bob-here"]));
});

test("--hosts matches a qualified SSH URI against the private route without exposing the user (R1-3)", async () => {
  const rex = localAccountsRex();
  const { hosts } = await discoverFleet({ hosts: [`ssh://bob@${MERCURY_DNS}`], localLabel: "Mercury" }, rex);
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0]!.label, "bob-here");
  assert.equal(hosts[0]!.hostId, "bob-server-id");
  assert.equal(probedSelectors(rex)[0], `ssh://bob@${MERCURY_DNS}`, "the named route is tried first");
  for (const value of [hosts[0]!.label, hosts[0]!.endpoint ?? "", ...hosts[0]!.aliases]) assert.doesNotMatch(value, /bob@/);

  // The bare user@host spelling selects the same account.
  const bare = await discoverFleet({ hosts: [`bob@${MERCURY_DNS}`], localLabel: "Mercury" }, localAccountsRex());
  assert.equal(bare.hosts[0]!.hostId, "bob-server-id");

  // An unknown qualified name fails with exit 2 and never echoes its credentials.
  await assert.rejects(discoverFleet({ hosts: [`ssh://carol:pw123@${MERCURY_DNS}`], localLabel: "Mercury" }, localAccountsRex()),
    (e: unknown) => {
      assert.ok(e instanceof UpdateError);
      assert.equal(e.exitCode, 2);
      assert.doesNotMatch(e.message, /carol|pw123|alice@|bob@/);
      return true;
    });
});

test("an entry on this machine's address is not folded when the local host_id is unknown (R1-3)", async () => {
  const rex = localAccountsRex({ [LOCAL_KEY]: ok(status(null, `https://${MERCURY_DNS}`)) });
  const { hosts, warnings } = await discoverFleet({ localLabel: "Mercury" }, rex);
  assert.deepEqual(hosts.map((h) => h.label), ["Mercury", "alice-here", "bob-here"]);
  for (const label of ["alice-here", "bob-here"]) {
    assert.equal(byLabel(hosts, label).reachable, false);
    assert.equal(byLabel(hosts, label).unreachableReason, "host identity conflict");
  }
  assert.ok(warnings.some((w) => /host ID is unknown/.test(w)));
  assert.deepEqual(probedSelectors(rex), []);
});

test("this machine's own Rex URL answering as another host is a conflict, not a new machine (R1-3)", async () => {
  const hostsJson = { hosts: [{ host: { label: "Mercury Studio", endpoints: ["https://rex-mercury.tail6bbdcb.ts.net"] } }] };
  const rex = fakeRex({
    [LOCAL_KEY]: ok(LOCAL_STATUS),
    "hosts --json": ok(JSON.stringify(hostsJson)),
    [remoteKey("Mercury Studio")]: ok(status("someone-else")),
  });
  const { hosts, warnings } = await discoverFleet({ localLabel: "Mercury" }, rex);
  const studio = byLabel(hosts, "Mercury Studio");
  assert.equal(studio.reachable, false);
  assert.equal(studio.selector, null);
  assert.equal(studio.unreachableReason, "host identity conflict");
  assert.ok(warnings.some((w) => /answered as host someone-else/.test(w)));
});

test("free-text transport errors never carry URL credentials or signed queries (R1-12)", async () => {
  const rex = fakeRex({
    [LOCAL_KEY]: ok(LOCAL_STATUS),
    "hosts --json": ok(JSON.stringify({ hosts: [{ host: { label: "afk", endpoints: [] } }] })),
    [remoteKey("afk")]: {
      exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: false, durationMs: 1,
      transportError: "connect https://user:hunter2@rex-afk.example/x?X-Amz-Signature=SIGSECRET#frag refused",
    },
  });
  const { hosts } = await discoverFleet({ hosts: ["afk"], timeoutMs: 2_000 }, rex);
  const reason = hosts[0]!.unreachableReason ?? "";
  assert.match(reason, /https:\/\/rex-afk\.example\/x refused/);
  assert.doesNotMatch(reason, /hunter2|SIGSECRET|frag|user/);
});

test("the guarded lookup refuses mise command wrappers by PATH spelling and by real path (R1-6)", () => {
  const root = mkdtempSync(join(tmpdir(), "rex-guard-"));
  try {
    const wrappers = join(root, "mise", "command-wrappers");
    const linked = join(root, "linked");
    const real = join(root, "bin");
    for (const dir of [wrappers, linked, real]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(wrappers, "rex"), "#!/bin/sh\necho wrapper\n");
    writeFileSync(join(real, "rex"), "#!/bin/sh\necho real\n");
    chmodSync(join(wrappers, "rex"), 0o755);
    chmodSync(join(real, "rex"), 0o755);
    symlinkSync(join(wrappers, "rex"), join(linked, "rex"));

    assert.deepEqual(resolveGuardedCommand("rex", [wrappers, real].join(delimiter)), { path: join(real, "rex"), shimOnly: false });
    assert.deepEqual(resolveGuardedCommand("rex", [linked, real].join(delimiter)), { path: join(real, "rex"), shimOnly: false });
    assert.deepEqual(resolveGuardedCommand("rex", [wrappers, linked].join(delimiter)), { path: null, shimOnly: true });
    assert.deepEqual(resolveGuardedCommand(join(linked, "rex"), real), { path: null, shimOnly: true });
    assert.deepEqual(resolveGuardedCommand(join(real, "rex"), ""), { path: join(real, "rex"), shimOnly: false });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------
// Round 3 regressions

test("a saved self-entry with a host identity conflict is never folded onto local (R1-3)", async () => {
  const hostsJson = {
    hosts: [
      { host: { label: "self-saved", endpoints: ["ssh://jesse@shared.example"], host_id: LOCAL_HOST_ID } },
      { host: { label: "other-saved", endpoints: ["ssh://jesse@shared.example"], host_id: "other-host-id" } },
    ],
  };
  const rex = fakeRex({ [LOCAL_KEY]: ok(LOCAL_STATUS), "hosts --json": ok(JSON.stringify(hostsJson)) });
  const { hosts } = await discoverFleet({ hosts: ["self-saved"], localLabel: "Mercury" }, rex);
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0]!.isLocal, false, "the conflicted entry is not the healthy local host");
  assert.equal(hosts[0]!.reachable, false);
  assert.equal(hosts[0]!.unreachableReason, "host identity conflict");
  assert.match(hosts[0]!.conflictError ?? "", /different host IDs/);
  assert.deepEqual(probedSelectors(rex), [], "a conflicted entry is never contacted");
});

test("a conflict-free saved self-entry folded onto local keeps its private SSH route for --hosts (R1-3)", async () => {
  const hostsJson = { hosts: [{ host: { label: "me-saved", endpoints: ["ssh://jesse@myhost"], host_id: LOCAL_HOST_ID } }] };
  const rex = fakeRex({ [LOCAL_KEY]: ok(LOCAL_STATUS), "hosts --json": ok(JSON.stringify(hostsJson)) });
  const { hosts } = await discoverFleet({ hosts: ["ssh://jesse@myhost"], localLabel: "Mercury" }, rex);
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0]!.isLocal, true);
  for (const value of [hosts[0]!.label, ...hosts[0]!.aliases]) assert.doesNotMatch(value, /jesse@/);
  const bare = await discoverFleet({ hosts: ["jesse@myhost"], localLabel: "Mercury" },
    fakeRex({ [LOCAL_KEY]: ok(LOCAL_STATUS), "hosts --json": ok(JSON.stringify(hostsJson)) }));
  assert.equal(bare.hosts[0]!.isLocal, true);
});
