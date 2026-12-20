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
