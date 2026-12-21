import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildOverview } from "../src/lib/overview.ts";
import { clearLimitsCache } from "../src/lib/limits.ts";
import { appendLedger } from "../src/lib/ledger.ts";
import { reservationPath, withReservations } from "../src/lib/spend-reservations.ts";
import { createRuntime, listAdapters, type Runtime } from "../src/tools/runtime.ts";

let root: string, rt: Runtime, ledger: string;
beforeEach(() => {
  clearLimitsCache();
  root = mkdtempSync(join(tmpdir(), "overview-"));
  ledger = join(root, "ledger");
  const plugins = join(root, "plugins");
  mkdirSync(plugins);
  writeFileSync(join(plugins, "sdd-plugin.json"), JSON.stringify({ name: "example",
    profiles: { smoke: { targets: [{ adapter: "codex" }] } } }));
  writeFileSync(join(root, "codex.ts"), `
    export const name = "codex", binary = "echo";
    export const readLimits = { transport: "cli-stdout", binary, args: ["20"] };
    export function parseLimits() {
      require("node:fs").writeFileSync(import.meta.dir + "/probe", "ran");
      return { windows: [{ name: "5h", usedPercent: 20, resetsAt: null, windowMinutes: 300 }],
        plan: "secret-plan", credits: null, limitReached: null };
    }
    export function buildArgs(p) { return [process.execPath, "-e", "console.log('secret-output'); console.error('secret-stderr')", p]; }
    export function injectContract(p) { return p; }
    export function parseResult(raw) { return { status: "failed", summary: "secret-summary",
      artifacts: [import.meta.path], raw, errorCode: "auth", structuredOutput: { key: "sk-secret" } }; }
  `);
  rt = createRuntime({ adaptersDir: root, pluginDirs: [plugins], ledgerPath: ledger,
    budgetPath: join(root, "budget"), routerConfigPath: join(root, "router"),
    jobStoreOptions: { logDir: join(root, "logs") } });
});
afterEach(async () => {
  await rt.jobStore.shutdown();
  clearLimitsCache();
  rmSync(root, { recursive: true, force: true });
});

test("only refresh probes, then cached quota is reused", async () => {
  const cold = await buildOverview(rt);
  expect(cold.instanceId).toBe(rt.jobStore.instanceId);
  expect(cold.version).toBeTruthy();
  expect(cold.plugins).toEqual({ loaded: 1, skipped: 0 });
  expect(cold.profiles).toBeGreaterThan(1);
  expect(cold.jobs).toEqual({ running: 0, total: 0, recent: [] });
  expect(existsSync(join(root, "probe"))).toBe(false);
  expect(existsSync(reservationPath(ledger))).toBe(false);
  const hot = await buildOverview(rt, { refresh: true });
  expect(existsSync(join(root, "probe"))).toBe(true);
  expect(hot.pools).toMatchObject([{ adapter: "codex", headroomPct: 80 }]);
  rmSync(join(root, "probe"));
  expect((await buildOverview(rt)).pools).toEqual(hot.pools);
  expect(existsSync(join(root, "probe"))).toBe(false);
  expect(JSON.stringify(hot)).not.toContain("secret");
});

test("running and terminal jobs expose only the metadata allowlist", async () => {
  const adapter = listAdapters(rt)[0]!;
  const id = rt.jobStore.dispatch({ ...adapter.capabilities.default!, kind: "default", name: adapter.name }, "secret-prompt", { cwd: root });
  const live = await buildOverview(rt);
  expect(live.jobs.running).toBe(1);
  expect(live.jobs.recent[0]).toMatchObject({ jobId: id, state: "running", finishedAt: null });
  await rt.jobStore.wait([id], 5000);
  const job = rt.jobStore.get(id)!;
  expect(job.result?.raw).toContain("secret-output");
  const out = await buildOverview(rt);
  expect(out.jobs).toEqual({ running: 0, total: 1, recent: [{
    jobId: id, adapter: "codex", kind: "default", state: "failed", startedAt: job.createdAt,
    finishedAt: job.finishedAt!, durationMs: job.finishedAt! - job.createdAt, errorCode: "auth",
  }] });
  for (const snapshot of [live, out]) {
    expect(JSON.stringify(snapshot)).not.toContain("secret");
    expect(JSON.stringify(snapshot)).not.toContain(root);
  }
  expect((await buildOverview(rt, { recentLimit: 0 })).jobs).toEqual({ running: 0, total: 1, recent: [] });
});

test("spend separates time windows and includes only unexpired holds", async () => {
  const now = new Date(new Date().getFullYear() + 1, 5, 15).getTime();
  for (const days of [0, 2, 40]) {
    expect(appendLedger({ adapter: "fixture", jobId: "x", ts: now - days * 86400000, kind: "default",
      cwd: root, state: "done", signal: null, exitCode: 0, durationMs: 1, summary: "secret", usage: null }, ledger)).toBe(true);
  }
  for (const ttlMs of [60000, -1]) withReservations(reservationPath(ledger), "pending", false,
    (_, time) => ({ result: null, hold: { id: String(ttlMs), usd: 2, ttlMs: now - time + ttlMs } }));
  const out = await buildOverview(rt, { nowMs: now });
  expect(out.spend.providers.find(p => p.adapter === "fixture")).toMatchObject({ last24hUsd: 0.25, monthUsd: 0.5 });
  expect(out.spend.providers.find(p => p.adapter === "pending")?.reservedUsd).toBe(2);
  expect(JSON.stringify(out)).not.toContain("secret");
  expect(JSON.stringify(out)).not.toContain(root);
});

test("unavailable spend is explicit and cannot leak storage errors", async () => {
  mkdirSync(ledger);
  writeFileSync(reservationPath(ledger), "secret-invalid-database");
  const out = await buildOverview(rt);
  expect(out.spend.ledgerAvailable).toBe(false);
  expect(out.spend.reservationsAvailable).toBe(false);
  expect(out.spend.providers.find(p => p.adapter === "gemini")).toMatchObject({
    last24hUsd: null, monthUsd: null, reservedUsd: null, budget: { dailyUsd: 5, monthlyUsd: 50 },
  });
  expect(JSON.stringify(out)).not.toContain(root);
  expect(JSON.stringify(out)).not.toContain("secret");
});

test("historical jobs reject paths and arbitrary error text even in metadata fields", async () => {
  const historyPath = join(root, "history");
  writeFileSync(historyPath, JSON.stringify({
    id: "job-old", adapter: root, kind: "/secret/path", createdAt: 1, state: "failed",
    cwd: root, logPath: root, result: { summary: "secret", raw: "secret", errorCode: "sk-secret" },
  }));
  const historical = createRuntime({ adaptersDir: root, ledgerPath: ledger, budgetPath: rt.budgetPath,
    jobStoreOptions: { historyPath, logDir: root } });
  try {
    const out = await buildOverview(historical);
    expect(out.jobs.recent[0]).toMatchObject({ jobId: "job-old", adapter: "unknown", kind: "unknown", errorCode: null });
    expect(JSON.stringify(out)).not.toContain("secret");
    expect(JSON.stringify(out)).not.toContain(root);
  } finally {
    await historical.jobStore.shutdown();
  }
});

test("plugin rejections and probe diagnostics stay out of the overview", async () => {
  const bad = join(root, "secret-plugin");
  mkdirSync(bad);
  writeFileSync(join(bad, "sdd-plugin.json"), JSON.stringify({ name: "bad", adapters: ["../secret.ts"] }));
  rt.pluginDirs = [...(rt.pluginDirs ?? []), bad];
  writeFileSync(join(root, "agy.ts"), `
    export const name = "agy", binary = "echo";
    export const readLimits = { transport: "cli-stdout", binary, args: ["sk-secret"] };
    export function parseLimits() { throw Error("secret-probe " + import.meta.path); }
    export function buildArgs() { return ["echo"]; }
    export function injectContract(p) { return p; }
    export function parseResult() { throw Error("unexpected"); }
  `);
  const out = await buildOverview(rt, { refresh: true });
  expect(out.plugins).toEqual({ loaded: 1, skipped: 1 });
  expect(out.pools.find(pool => pool.adapter === "agy")?.limitsUnavailable).toBe(true);
  expect(JSON.stringify(out)).not.toContain("secret");
  expect(JSON.stringify(out)).not.toContain(root);
});

function withAccounts(accounts: Record<string, unknown>, active: Record<string, string>) {
  const accountsConfigPath = join(root, "accounts.json");
  writeFileSync(accountsConfigPath, JSON.stringify({ version: 1, active, accounts }));
  return createRuntime({ adaptersDir: root, ledgerPath: ledger, budgetPath: join(root, "budget"),
    routerConfigPath: join(root, "router"), accountsConfigPath,
    quotaSamplesPath: join(root, "samples"), cooldownPath: join(root, "cooldowns"),
    jobStoreOptions: { logDir: join(root, "logs") } });
}

test("pools carry metadata-only capacity and poolTotals flag incomplete coverage", async () => {
  const multi = withAccounts({ codex: {
    a: { kind: "codex_home", dir: join(root, "secret-home-a"), planTier: "pro", capacity: 10, label: "secret-label", reservePct: 0 },
    b: { kind: "codex_home", dir: join(root, "secret-home-b"), label: "secret-label-b" },
  } }, { codex: "a" });
  try {
    const out = await buildOverview(multi, { refresh: true });
    const a = out.pools.find(p => p.account === "a")!;
    const b = out.pools.find(p => p.account === "b")!;
    expect(a).toMatchObject({ planTier: "pro", capacitySummary: { unit: expect.any(String), total: 10, source: "configured" } });
    expect(a.capacitySummary.remaining).toBeCloseTo(8, 5);
    expect(a.capacitySummary.usable).not.toBeNull();
    expect(a.resetsAt).toBeNull();
    // Unknown is null, never 0.
    expect(b).toMatchObject({ planTier: null, capacitySummary: { unit: null, total: null, remaining: null, usable: null, source: "unknown" }, resetsAt: null });
    expect(out.poolTotals).toHaveLength(1);
    expect(out.poolTotals[0]).toMatchObject({ adapter: "codex", accounts: 2, unknownAccounts: 1, complete: false, total: 10 });
    expect(out.poolTotals[0]!.remaining).toBeCloseTo(8, 5);
    const text = JSON.stringify(out);
    expect(text).not.toContain("secret");
    expect(text).not.toContain(root);
    expect(text).not.toContain("@");
  } finally {
    await multi.jobStore.shutdown();
  }
});

test("poolTotals deduplicate accounts that share one pool and reject free-form vendor tiers", async () => {
  // Two named ambient entries share the legacy ambient pool: one rollup member, not two.
  const shared = withAccounts({ codex: {
    x: { kind: "ambient", capacity: 4 },
    y: { kind: "ambient", capacity: 4 },
  } }, { codex: "x" });
  try {
    const out = await buildOverview(shared, { refresh: true });
    expect(out.poolTotals).toHaveLength(1);
    expect(out.poolTotals[0]!.accounts).toBe(1);
    expect(out.poolTotals[0]!.total).toBe(4);
    // The adapter reports plan "secret-plan"; an undocumented vendor string never crosses the boundary.
    for (const pool of out.pools) expect(pool.planTier).toBeNull();
  } finally {
    await shared.jobStore.shutdown();
  }
});

test("partial capacity (one window unconfigured) is unknown, never the primary window's capacity", async () => {
  writeFileSync(join(root, "codex.ts"), `
    export const name = "codex", binary = "echo";
    export const readLimits = { transport: "cli-stdout", binary, args: ["20"] };
    export function parseLimits() {
      return { windows: [
        { name: "5h", usedPercent: 20, resetsAt: null, windowMinutes: 300 },
        { name: "weekly", usedPercent: 50, resetsAt: null, windowMinutes: 10080 },
      ], plan: null, credits: null, limitReached: null };
    }
    export function buildArgs(p) { return ["echo", p]; }
    export function injectContract(p) { return p; }
    export function parseResult(raw) { return { status: "done", summary: raw, artifacts: [], raw }; }
  `);
  const partial = withAccounts({ codex: {
    a: { kind: "codex_home", dir: join(root, "home-a"), capacity: { weekly: 10 } },
    b: { kind: "codex_home", dir: join(root, "home-b"), capacity: 4 },
  } }, { codex: "a" });
  try {
    const out = await buildOverview(partial, { refresh: true });
    const a = out.pools.find(p => p.account === "a")!;
    const b = out.pools.find(p => p.account === "b")!;
    expect(a.capacitySummary).toEqual({ unit: null, total: null, remaining: null, usable: null, source: "unknown" });
    expect(a.resetsAt).toBeNull();
    expect(b.capacitySummary.total).toBe(4);
    expect(out.poolTotals[0]).toMatchObject({ adapter: "codex", accounts: 2, unknownAccounts: 1, complete: false, total: 4 });
  } finally {
    await partial.jobStore.shutdown();
  }
});

test("a configured planTier survives a cold cache with no quota view", async () => {
  const cold = withAccounts({ codex: {
    a: { kind: "codex_home", dir: join(root, "secret-home-a"), planTier: "pro", label: "secret-label" },
    b: { kind: "codex_home", dir: join(root, "secret-home-b") },
  } }, { codex: "a" });
  try {
    const out = await buildOverview(cold);
    expect(existsSync(join(root, "probe"))).toBe(false);
    const a = out.pools.find(p => p.account === "a")!;
    expect(a.limitsUnavailable || a.headroomPct === null).toBe(true);
    expect(a.planTier).toBe("pro");
    expect(out.pools.find(p => p.account === "b")!.planTier).toBeNull();
    expect(JSON.stringify(out)).not.toContain("secret");
    expect(JSON.stringify(out)).not.toContain(root);
  } finally {
    await cold.jobStore.shutdown();
  }
});
