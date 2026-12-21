import { afterEach, beforeEach, spyOn, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRuntime, type Runtime } from "../src/tools/runtime.ts";
import { createDispatchTool } from "../src/tools/dispatch.ts";
import { createUsageTool } from "../src/tools/usage.ts";
import { createEnsembleTool } from "../src/tools/ensemble.ts";
import { updateAccounts } from "../src/lib/accounts.ts";
import { clearCooldown, recordCooldown } from "../src/lib/cooldown.ts";
import { clearLimitsCache } from "../src/lib/limits.ts";
import { emptyQuotaPoolObjectState } from "../src/daemon/quota-pool.ts";
import { createRuntimeExecutor, orderedFallback } from "../src/daemon/executor.ts";
import { createSddHttpClient } from "../src/daemon/http-client.ts";
import { DaemonJobBackend, buildDaemonDispatchRequest } from "../src/tools/job-backend.ts";

import { evaluateCandidate, readQuotaSamples, evaluateGate, mergeRouterConfig, type AdapterObservation } from "../src/lib/credit-policy.ts";
import { runGate, formatGateDecision } from "../src/tools/gate.ts";
import { capabilities } from "../src/adapters/agy.ts";

function pool(account: string, usedPercent: number, explicitOnly = false): AdapterObservation {
  return {
    adapter: "codex", account, poolKey: "codex@" + account, binaryPresent: true, explicitOnly,
    snapshot: {
      adapter: "codex", fetchedAt: Date.now(), plan: null, limitReached: null, spendControlReached: null,
      credits: null, individualLimit: null, resetCredits: null,
      windows: [{ name: "weekly", usedPercent, windowMinutes: 10080, resetsAt: null }],
    },
  };
}
function gate(active: AdapterObservation, account?: string, preferredAdapter = "codex") {
  return evaluateGate({
    config: mergeRouterConfig(null), samples: [], preferredAdapter, account, panel: 3,
    observations: [active, pool("private", 0, true), pool("mid", 45), pool("best", 10),
      { adapter: "claude", binaryPresent: true }],
  });
}
for (const used of [95, 82]) {
  test("preferred codex fails over within harness at " + used, () => {
    const d = gate(pool("main", used));
    expect(d).toMatchObject({ allow: true, account: "best", recommendedAccount: "best", target: { adapter: "codex", account: "best" } });
    expect(formatGateDecision(d)).toContain("codex@best");
    expect(d).not.toHaveProperty("shift");
  });
}
test("healthy active, cooldown, explicit pins and private pools", () => {
  expect(gate(pool("main", 40)).account).toBe("main");
  expect(gate({ ...pool("main", 40), cooldown: { untilMs: Date.now()+60000, reason: "wait" } }).account).toBe("best");
  expect(gate(pool("main", 95), "private")).toMatchObject({ allow: true, account: "private" });
  for (const d of [gate(pool("main", 95, true)), gate(pool("main", 95), "main"), gate(pool("main", 20), "unknown")]) {
    expect(d.allow).toBe(false);
    expect(d.recommendedAccount).toBeUndefined();
  }
});
test("auto panel excludes private pools and keeps harnesses distinct", () => {
  const d = gate(pool("main", 95), undefined, "auto");
  expect(d.recommendedAccount).toBe("best");
  expect(d.panel?.map(t => t.account)).toEqual(["best", undefined]);
});
test("agy isolates all kinds", () => {
  for (const [kind, capability] of Object.entries(capabilities)) {
    const opts = { addDir: "/tmp", outputPath: kind === "image" ? "/tmp/test.png" : "/tmp/test.json" };
    const normal = capability.buildArgs("prompt", opts);
    expect(capability.buildArgs("prompt", { ...opts, noServer: true })).toEqual(["agy", "--no-server", ...normal.slice(1)]);
  }
});

test("Claude rolling burst is scoped to the pool including the live point", () => {
  const now = Date.now();
  const snapshot = { ...pool("work", 45).snapshot!, adapter: "claude", fetchedAt: now };
  const samples = ["claude", "claude@work"].map((adapter, i) => ({
    adapter, t: Math.floor(now/1000)-300, windows: { weekly: { pct: i ? 40 : 10, resetsAt: null } },
  }));
  const obs = { adapter: "claude", snapshot, binaryPresent: true };
  expect(evaluateCandidate(obs, samples, mergeRouterConfig(null), now).status).toBe("STOP");
  expect(evaluateCandidate({ ...obs, poolKey: "claude@work" }, samples, mergeRouterConfig(null), now))
    .toMatchObject({ status: "RUN", used24hPct: 5 });
});

let rt: Runtime;
let dir: string;
beforeEach(() => {
  clearLimitsCache();
  dir = mkdtempSync(join(tmpdir(), "accounts-routing-"));
  const accountsConfigPath = join(dir, "accounts.json");
  updateAccounts(accountsConfigPath, c => {
    c.active.codex = "work";
    c.accounts.codex = {
      backup: { kind: "codex_home", dir: "/tmp/backup", priority: 3 },
      private: { kind: "codex_home", dir: "/tmp/private", explicitOnly: true },
      work: { kind: "codex_home", dir: "/tmp/work" },
    };
  });
  for (const name of ["codex", "claude"]) writeFileSync(join(dir, name + ".ts"), `
    export const name = "${name}", binary = "echo";
    export const readLimits = { transport: "cli-stdout", binary: "printenv", args: ["CODEX_HOME"] };
    export function parseLimits(raw) {
      return { windows: [{ name: "weekly", usedPercent: raw.trim() === "/tmp/work" ? 96 : 20,
        resetsAt: null, windowMinutes: 10080 }], plan: null, credits: null, limitReached: null };
    }
    export function buildArgs(p) { return ["echo", p]; }
    export function injectContract(p) { return p; }
    export function parseResult(raw) { return { status: "done", summary: raw, artifacts: [], raw }; }
  `);
  rt = createRuntime({ accountsConfigPath, adaptersDir: dir, quotaSamplesPath: join(dir, "samples"),
    cooldownPath: join(dir, "cooldown"), ledgerPath: join(dir, "ledger"), budgetPath: join(dir, "budget"),
    routeHistoryPath: join(dir, "routes"), jobStoreOptions: { logDir: dir } });
});
afterEach(() => {
  clearLimitsCache();
  for (const name of ["work", "private", "backup"]) clearCooldown("codex@" + name);
  rmSync(dir, { recursive: true, force: true });
});

test("usage probes account environments and seeds isolated gate caches and samples", async () => {
  const usage = createUsageTool(rt);
  const result = await usage.handler({ adapter: "codex" });
  expect(result.content[0]?.text).toContain("codex@work");
  expect(readQuotaSamples(rt.quotaSamplesPath).map(s => s.adapter).sort()).toEqual(["codex@backup", "codex@private", "codex@work"]);
  const d = await runGate(rt, { adapter: "codex", cachedOnly: true });
  expect(d.candidates.filter(c => c.adapter === "codex").map(c => c.status)).toEqual(["STOP", "RUN", "RUN"]);
  expect(d.account).toBe("backup");
  expect((await usage.handler({ adapter: "codex", account: "work" })).structuredContent?.reports).toHaveLength(1);
  expect((await usage.handler({ adapter: "codex", account: "invalid" })).isError).toBe(true);
});

test("cachedOnly warmDaemon uses keyed Restate states, no CLI even on miss", async () => {
  const exec = createRuntimeExecutor(rt);
  const snapshot = await exec.probeLimits("codex@work");
  expect(snapshot.windows[0]?.usedPercent).toBe(96);
  clearLimitsCache();
  const keys: string[] = [];
  const spawn = spyOn(Bun, "spawn");
  try {
    const d = await runGate(rt, { adapter: "codex", candidates: ["codex"], cachedOnly: true, warmDaemon: true,
      daemonClient: { async getQuotaPoolState(key) {
        keys.push(key);
        return { ...emptyQuotaPoolObjectState(key), snapshot: key === "codex@work" ? snapshot : null };
      } },
    });
    expect(keys).toEqual(["codex@work", "codex@backup", "codex@private"]);
    expect(d.account).toBe("backup");
    expect(d.candidates[0]?.status).toBe("STOP");
    expect(spawn).not.toHaveBeenCalled();
  } finally { spawn.mockRestore(); }
});

test("dispatch prioritizes pooled accounts, preserves pins and propagates across daemon requests", async () => {
  recordCooldown("codex@work", "wait", 60_000, rt.cooldownPath);
  const dispatch = createDispatchTool(rt);
  const args = { adapter: "codex", prompt: "test", dryRun: true };
  for (const input of [args, { ...args, fallback: ["claude"] }, { ...args, adapter: "auto", fallback: ["codex"] }]) {
    expect((await dispatch.handler(input)).structuredContent).toMatchObject({ adapter: "codex", account: "backup" });
  }
  const pinned = { ...args, account: "private" };
  expect((await dispatch.handler(pinned)).structuredContent?.account).toBe("private");
  expect(buildDaemonDispatchRequest(pinned, {}, { cwd: dir, sddDepth: undefined, newKey: () => "id" }).account).toBe("private");
  recordCooldown("codex@backup", "wait", 60_000, rt.cooldownPath);
  expect((await dispatch.handler({ ...args, fallback: ["claude"] })).structuredContent).toMatchObject({ adapter: "claude" });
  recordCooldown("codex@private", "wait", 60_000, rt.cooldownPath);
  updateAccounts(rt.accountsConfigPath!, c => { c.active.codex = "private"; });
  expect((await dispatch.handler({ ...args, fallback: ["claude"] })).isError).toBe(true);
});

test("profile ensemble dispatches the account selected by the panel", async () => {
  recordCooldown("codex@work", "wait", 60_000, rt.cooldownPath);
  const r = await createEnsembleTool(rt).handler({ profile: "review", prompt: "test", readOnly: false });
  expect(r.structuredContent?.results).toContainEqual(expect.objectContaining({ adapter: "codex", account: "backup" }));
});

test("daemon routing and execution retain account identity without exposing credentials", async () => {
  const exec = createRuntimeExecutor(rt);
  const route = await exec.route({ adapter: "codex", candidates: ["codex"] });
  expect(route).toMatchObject({ account: "backup", recommendedAccount: "backup", target: { account: "backup" } });
  const output = await exec.executeHarness({ adapter: "codex", account: "private", prompt: "test" });
  expect(output).toMatchObject({ account: "private", explicitOnly: true, poolKey: "codex@private" });
  expect(JSON.stringify(output)).not.toContain("/tmp/private");
  updateAccounts(rt.accountsConfigPath!, c => { c.active.codex = "private"; });
  expect(await orderedFallback(exec, ["codex"])).toEqual({ adapter: "codex", account: "backup" });
  recordCooldown("codex@backup", "wait", 60_000, rt.cooldownPath);
  expect(await orderedFallback(exec, ["codex"])).toBeNull();
});

test("daemon job plane forwards named dispatch and ensemble without local spawning", async () => {
  const client = createSddHttpClient({ fetch: async (url, init) => {
    const request = await new Request(url, init).json();
    expect(request).toMatchObject({ account: "private", cwd: dir, callerDepth: 2 });
    const result = { jobId: "j1", adapter: "codex", account: "private" };
    return Response.json({ ok: true, message: "ok", ...result, results: [result], done: ["j1"], stillRunning: [], dispatchErrors: [] });
  } });
  rt.jobBackend = new DaemonJobBackend(client, { cwd: () => dir, sddDepth: () => "2" });
  const args = { prompt: "test", account: "private" };
  const single = await createDispatchTool(rt).handler({ ...args, adapter: "codex" });
  expect(single.structuredContent?.account).toBe("private");
  const group = await createEnsembleTool(rt).handler({ ...args, adapters: ["codex", "claude"] });
  expect(group.structuredContent?.results).toContainEqual(expect.objectContaining({ account: "private" }));
  expect(rt.jobStore.list()).toHaveLength(0);
});

// ---- capacity-aware account ranking regressions ----

function claudeAcct(account: string, usedPercent: number, extra: Partial<AdapterObservation> = {}): AdapterObservation {
  return {
    adapter: "claude", account, poolKey: "claude@" + account, binaryPresent: true, ...extra,
    snapshot: {
      adapter: "claude", fetchedAt: Date.now(), plan: null, limitReached: null, spendControlReached: null,
      credits: null, individualLimit: null, resetCredits: null,
      windows: [{ name: "weekly", usedPercent, windowMinutes: 10080, resetsAt: null }],
    },
  };
}
const routerWith = (accountRouting: unknown) => mergeRouterConfig({ accountRouting });

test("Max 75% headroom beats Pro 88% under the capacity strategy; default 'active' keeps a healthy active account", () => {
  const pro = claudeAcct("omniping", 12, { planTier: "pro" });
  const max = claudeAcct("rtd", 25, { planTier: "max_20x" });
  const observations = [pro, max, { adapter: "codex", binaryPresent: true }];
  // auto: the claude target's accounts are ranked by usable units.
  const auto = evaluateGate({ config: mergeRouterConfig(null), samples: [], preferredAdapter: "auto", observations });
  expect(auto).toMatchObject({ adapter: "claude", account: "rtd", accountStrategy: "capacity" });
  expect(auto.accountNote).toBe("claude@rtd 6.50u usable (75%, max_20x) vs claude@omniping 0.78u · capacity");
  expect(formatGateDecision(auto)).toContain("accounts claude@rtd 6.50u usable");
  expect(formatGateDecision(auto)).toContain("6.50u usable");
  // Preferred claude, default policy 'active': the active (first) account stays while healthy.
  const active = evaluateGate({ config: mergeRouterConfig(null), samples: [], preferredAdapter: "claude", observations });
  expect(active.account).toBe("omniping");
  // Opt-in 'best': the top-ranked account wins even though the active one is healthy.
  const best = evaluateGate({ config: routerWith({ preferred: "best" }), samples: [], preferredAdapter: "claude", observations });
  expect(best).toMatchObject({ account: "rtd", recommendedAdapter: "claude" });
  expect(best.reason).toContain("outranked");
  // balance strategy restores percentage order.
  const balance = evaluateGate({ config: routerWith({ strategy: "balance" }), samples: [], preferredAdapter: "auto", observations });
  expect(balance.account).toBe("omniping");
});

test("reservePct marks an account TIGHT at its reserve and caps usable units, headroom stays raw", () => {
  const reserved = claudeAcct("main", 70, { planTier: "max_20x", reservePct: 30 });
  const ev = evaluateCandidate(reserved, [], mergeRouterConfig(null), Date.now());
  expect(ev).toMatchObject({ status: "TIGHT", tight: true, healthy: true, headroomPct: 30, usableUnits: 0 });
  expect(ev.reason).toContain("reserve 30% protected");
  expect(ev.quota?.constraints[0]).toMatchObject({ usedPct: 70, stopPct: 90 });
  const below = evaluateCandidate({ ...claudeAcct("main", 60, { planTier: "max_20x" }), reservePct: 30 }, [], mergeRouterConfig(null), Date.now());
  expect(below).toMatchObject({ status: "RUN", headroomPct: 40 });
  expect(below.usableUnits).toBeCloseTo(1, 6); // 10 * (min(90, 100 - 30) - 60) / 100
  // A TIGHT active account fails over to a healthy sibling under the default 'active' policy.
  const d = evaluateGate({ config: mergeRouterConfig(null), samples: [], preferredAdapter: "claude",
    observations: [reserved, claudeAcct("spare", 40, { planTier: "pro" })] });
  expect(d.account).toBe("spare");
});

test("runGate threads planTier, capacity and reservePct from accounts.json into the evaluation", async () => {
  updateAccounts(rt.accountsConfigPath!, c => {
    c.accounts.codex!.backup = { kind: "codex_home", dir: "/tmp/backup", priority: 3, planTier: "plus", capacity: 4, reservePct: 85 };
  });
  const d = await runGate(rt, { adapter: "codex", candidates: ["codex"] });
  const backup = d.candidates.find(c => c.account === "backup");
  expect(backup?.quota?.planTier).toBe("plus");
  expect(backup?.quota?.constraints[0]?.capacity).toMatchObject({ units: 4, source: "configured" });
  expect(backup).toMatchObject({ status: "TIGHT", usableUnits: 0 }); // 80% headroom <= 85% reserve
  // work is STOP (96%), so the healthy (if reserve-TIGHT) backup is the replacement; the explicitOnly pool never is.
  expect(d.account).toBe("backup");
});

test("Floor QuotaPort JSON stays string-only: bare recommendedAdapter, raw headroomPct, no shift key", () => {
  for (const preferred of ["active", "best"]) {
    const d = evaluateGate({ config: routerWith({ preferred }), samples: [], preferredAdapter: "claude",
      observations: [claudeAcct("a", 95, { planTier: "pro" }), claudeAcct("b", 25, { planTier: "max_20x" }), { adapter: "codex", binaryPresent: true }] });
    const json = JSON.parse(JSON.stringify(d)) as Record<string, unknown>;
    expect(json.shift).toBeUndefined();
    expect(typeof json.recommendedAdapter).toBe("string");
    expect(json.recommendedAdapter).not.toContain("@");
    expect(json.headroomPct).toBe(75);
    expect(json.account).toBe("b");
  }
});

test("explicitOnly accounts never join account ranking, even under 'best'", () => {
  const d = evaluateGate({ config: routerWith({ preferred: "best" }), samples: [], preferredAdapter: "claude",
    observations: [claudeAcct("main", 60, { planTier: "pro" }), claudeAcct("vault", 0, { planTier: "max_20x", explicitOnly: true })] });
  expect(d.account).toBe("main");
});

// ---- dispatch: exact evaluated target + account on fallback and auto ----

interface DispatchFixture { rt: Runtime; dir: string; calls: { adapter: string; opts: Record<string, unknown> }[] }

async function dispatchFixture(router: Record<string, unknown>): Promise<DispatchFixture> {
  const fdir = mkdtempSync(join(tmpdir(), "accounts-dispatch-"));
  const accountsConfigPath = join(fdir, "accounts.json");
  updateAccounts(accountsConfigPath, c => {
    c.active.claude = "omniping";
    c.accounts.claude = {
      omniping: { kind: "claude_config_dir", dir: "/tmp/omniping", planTier: "pro" },
      rtd: { kind: "claude_config_dir", dir: "/tmp/rtd", planTier: "max_20x" },
    };
  });
  // Pro at 12% used, Max 20x at 25% used; both have exhausted the fable weekly window (90% >= 75% stop).
  writeFileSync(join(fdir, "claude.ts"), `
    export const name = "claude", binary = "echo";
    export const readLimits = { transport: "cli-stdout", binary: "printenv", args: ["CLAUDE_CONFIG_DIR"] };
    export function parseLimits(raw) {
      const used = raw.trim() === "/tmp/rtd" ? 25 : 12;
      return { windows: [
        { name: "weekly", usedPercent: used, resetsAt: null, windowMinutes: 10080 },
        { name: "weekly-fable", usedPercent: 90, resetsAt: null, windowMinutes: 10080 },
      ], plan: null, credits: null, limitReached: null };
    }
    export function buildArgs(p) { return ["echo", p]; }
    export function injectContract(p) { return p; }
    export function parseResult(raw) { return { status: "done", summary: raw, artifacts: [], raw }; }
  `);
  writeFileSync(join(fdir, "codex.ts"), `
    export const name = "codex", binary = "echo";
    export function buildArgs(p) { return ["echo", p]; }
    export function injectContract(p) { return p; }
    export function parseResult(raw) { return { status: "done", summary: raw, artifacts: [], raw }; }
  `);
  const routerConfigPath = join(fdir, "router.json");
  writeFileSync(routerConfigPath, JSON.stringify(router));
  const frt = createRuntime({ accountsConfigPath, adaptersDir: fdir, routerConfigPath, quotaSamplesPath: join(fdir, "samples"),
    cooldownPath: join(fdir, "cooldown"), ledgerPath: join(fdir, "ledger"), budgetPath: join(fdir, "budget"),
    routeHistoryPath: join(fdir, "routes"), jobStoreOptions: { logDir: fdir } });
  const calls: DispatchFixture["calls"] = [];
  frt.jobStore.dispatch = (unit, _prompt, o = {}) => {
    calls.push({ adapter: unit.name, opts: { ...o } });
    return `job_${calls.length}`;
  };
  await createUsageTool(frt).handler({ adapter: "claude" }); // seed the cached limits dispatch reads
  return { rt: frt, dir: fdir, calls };
}

const fableThenSonnet = [{ adapter: "codex" }, { adapter: "claude", model: "fable" }, { adapter: "claude", model: "sonnet" }];

test("fallback dispatches the exact healthy target: fable STOPped, sonnet runs, Max beats Pro on capacity", async () => {
  const f = await dispatchFixture({ disabled: ["codex"], profiles: { work: { targets: fableThenSonnet } } });
  try {
    const r = await createDispatchTool(f.rt).handler({ adapter: "codex", fallback: ["claude"], profile: "work", prompt: "p", cwd: f.dir });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent).toMatchObject({ adapter: "claude", account: "rtd", model: "sonnet" });
    expect(f.calls[0]).toMatchObject({ adapter: "claude", opts: { account: "rtd", model: "sonnet" } });
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("fallback takes the target pinned to the winning account, never a same-key sibling's effort", async () => {
  const pinned = [
    { adapter: "codex" },
    { adapter: "claude", model: "sonnet", account: "omniping", effort: "low" },
    { adapter: "claude", model: "sonnet", account: "rtd", effort: "high" },
  ];
  const unpinned = [
    { adapter: "codex" },
    { adapter: "claude", model: "sonnet", account: "omniping", effort: "low" },
    { adapter: "claude", model: "sonnet", effort: "high" },
  ];
  for (const targets of [pinned, unpinned]) {
    const f = await dispatchFixture({ disabled: ["codex"], profiles: { work: { targets } } });
    try {
      // Max (rtd) outranks Pro (omniping) on capacity; it must run with ITS target's effort.
      const r = await createDispatchTool(f.rt).handler({ adapter: "codex", fallback: ["claude"], profile: "work", prompt: "p", cwd: f.dir });
      expect(r.isError).toBeUndefined();
      expect(f.calls[0]).toMatchObject({ adapter: "claude", opts: { account: "rtd", model: "sonnet", effort: "high" } });
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  }
});

test("fallback without a profile honors a customized default profile's healthy target", async () => {
  const f = await dispatchFixture({ disabled: ["codex"], profiles: { default: { targets: fableThenSonnet } } });
  try {
    const r = await createDispatchTool(f.rt).handler({ adapter: "codex", fallback: ["claude"], prompt: "p", cwd: f.dir });
    expect(r.isError).toBeUndefined();
    expect(f.calls[0]).toMatchObject({ adapter: "claude", opts: { account: "rtd", model: "sonnet" } });
    expect(f.calls[0]?.opts.model).not.toBe("fable");
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("fallback picks Max over the active Pro account under the capacity strategy", async () => {
  const f = await dispatchFixture({ disabled: ["codex"], profiles: { work: { targets: [{ adapter: "codex" }, { adapter: "claude" }] } } });
  try {
    const r = await createDispatchTool(f.rt).handler({ adapter: "codex", fallback: ["claude"], profile: "work", prompt: "p", cwd: f.dir });
    expect(r.isError).toBeUndefined();
    expect(f.calls[0]).toMatchObject({ adapter: "claude", opts: { account: "rtd" } });
    expect(f.calls[0]?.opts.model).toBeUndefined();
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("auto dispatch without a profile runs the customized default target the gate evaluated", async () => {
  const f = await dispatchFixture({
    disabled: ["codex"],
    profiles: { default: { targets: [{ adapter: "claude", model: "sonnet", effort: "high" }] } },
  });
  try {
    const r = await createDispatchTool(f.rt).handler({ adapter: "auto", prompt: "p", cwd: f.dir });
    expect(r.isError).toBeUndefined();
    expect(f.calls[0]).toMatchObject({ adapter: "claude", opts: { account: "rtd", model: "sonnet", effort: "high" } });
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("auto dispatch never launches a STOPped model target: fable STOP, sonnet sibling runs", async () => {
  const f = await dispatchFixture({ disabled: ["codex"], profiles: { default: { targets: fableThenSonnet } } });
  try {
    const r = await createDispatchTool(f.rt).handler({ adapter: "auto", prompt: "p", cwd: f.dir });
    expect(r.isError).toBeUndefined();
    expect(f.calls[0]).toMatchObject({ adapter: "claude", opts: { model: "sonnet" } });
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

// ---- billing-tier isolation: a metered key never contaminates prepaid ranking ----

function meteredClaude(account: string): AdapterObservation {
  const o = claudeAcct(account, 0, { apiKeyBilling: true });
  return { ...o, snapshot: { ...o.snapshot!, windows: [] } };
}

test("preferred 'best' and STOP replacement rank prepaid accounts before a quota-less metered key", () => {
  const pro = claudeAcct("omniping", 85, { planTier: "pro" });   // tight prepaid
  const max = claudeAcct("rtd", 86, { planTier: "max_20x" });    // tight prepaid, more usable units
  const api = meteredClaude("api");
  for (const ev of [pro, max].map(o => evaluateCandidate(o, [], mergeRouterConfig(null), Date.now()))) {
    expect(ev).toMatchObject({ tier: "prepaid", healthy: true, tight: true });
  }
  expect(evaluateCandidate(api, [], mergeRouterConfig(null), Date.now())).toMatchObject({ tier: "metered", healthy: true });
  // 'best' with the metered key active: the cheaper tier wins, ranked on the capacity basis (Max over Pro).
  const best = evaluateGate({ config: routerWith({ preferred: "best" }), samples: [], allowMetered: true, preferredAdapter: "claude",
    observations: [api, pro, max] });
  expect(best).toMatchObject({ allow: true, account: "rtd", accountStrategy: "capacity" });
  expect(best.accountNote).toContain("claude@rtd");
  expect(best.accountNote).not.toContain("claude@api");
  // STOP replacement (default 'active'): the STOPped prepaid active account yields to prepaid, never the metered key.
  const stopped = claudeAcct("main", 95, { planTier: "pro" });
  for (const order of [[stopped, api, pro, max], [stopped, max, pro, api]]) {
    const d = evaluateGate({ config: mergeRouterConfig(null), samples: [], allowMetered: true, preferredAdapter: "claude", observations: order });
    expect(d).toMatchObject({ allow: true, account: "rtd" });
  }
  // A tight-but-healthy prepaid active account never yields to a non-tight metered key.
  const tightActive = evaluateGate({ config: mergeRouterConfig(null), samples: [], allowMetered: true, preferredAdapter: "claude",
    observations: [pro, api] });
  expect(tightActive.account).toBe("omniping");
});

test("dispatch fallback ranks prepaid accounts before a quota-less metered key", async () => {
  const fdir = mkdtempSync(join(tmpdir(), "accounts-tier-"));
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "sk-test-not-real";
  try {
    const accountsConfigPath = join(fdir, "accounts.json");
    updateAccounts(accountsConfigPath, c => {
      c.active.claude = "api";
      c.accounts.claude = {
        api: { kind: "claude_config_dir", dir: "/tmp/api" },
        omniping: { kind: "claude_config_dir", dir: "/tmp/omniping", planTier: "pro" },
        rtd: { kind: "claude_config_dir", dir: "/tmp/rtd", planTier: "max_20x" },
      };
    });
    // Subscription logins report plan "subscription" (prepaid, tight at 85/86%); the API-key login reports no quota.
    writeFileSync(join(fdir, "claude.ts"), `
      export const name = "claude", binary = "echo";
      export const readLimits = { transport: "cli-stdout", binary: "printenv", args: ["CLAUDE_CONFIG_DIR"] };
      export function parseLimits(raw) {
        const dir = raw.trim();
        if (dir === "/tmp/api") return { windows: [], plan: null, credits: null, limitReached: null };
        const used = dir === "/tmp/rtd" ? 86 : 85;
        return { windows: [{ name: "weekly", usedPercent: used, resetsAt: null, windowMinutes: 10080 }],
          plan: "subscription", credits: null, limitReached: null };
      }
      export function buildArgs(p) { return ["echo", p]; }
      export function injectContract(p) { return p; }
      export function parseResult(raw) { return { status: "done", summary: raw, artifacts: [], raw }; }
    `);
    writeFileSync(join(fdir, "codex.ts"), `
      export const name = "codex", binary = "echo";
      export function buildArgs(p) { return ["echo", p]; }
      export function injectContract(p) { return p; }
      export function parseResult(raw) { return { status: "done", summary: raw, artifacts: [], raw }; }
    `);
    const routerConfigPath = join(fdir, "router.json");
    writeFileSync(routerConfigPath, JSON.stringify({ disabled: ["codex"], profiles: { work: { targets: [{ adapter: "codex" }, { adapter: "claude" }] } } }));
    const frt = createRuntime({ accountsConfigPath, adaptersDir: fdir, routerConfigPath, quotaSamplesPath: join(fdir, "samples"),
      cooldownPath: join(fdir, "cooldown"), ledgerPath: join(fdir, "ledger"), budgetPath: join(fdir, "budget"),
      routeHistoryPath: join(fdir, "routes"), jobStoreOptions: { logDir: fdir } });
    const calls: { adapter: string; opts: Record<string, unknown> }[] = [];
    frt.jobStore.dispatch = (unit, _prompt, o = {}) => {
      calls.push({ adapter: unit.name, opts: { ...o } });
      return `job_${calls.length}`;
    };
    await createUsageTool(frt).handler({ adapter: "claude" });
    const check = await runGate(frt, { adapter: "codex", profile: "work", candidates: ["codex", "claude"], allowMetered: true, cachedOnly: true });
    const tiers = Object.fromEntries(check.candidates.filter(c => c.adapter === "claude").map(c => [c.account, [c.tier, c.healthy, c.tight]]));
    expect(tiers).toEqual({ api: ["metered", true, false], omniping: ["prepaid", true, true], rtd: ["prepaid", true, true] });
    const r = await createDispatchTool(frt).handler({ adapter: "codex", fallback: ["claude"], profile: "work", prompt: "p", cwd: fdir });
    expect(r.isError).toBeUndefined();
    expect(calls[0]).toMatchObject({ adapter: "claude", opts: { account: "rtd" } });
  } finally {
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevKey;
    rmSync(fdir, { recursive: true, force: true });
  }
});
