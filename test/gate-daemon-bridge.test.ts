import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyQuotaProbeRecord } from "./quota-fixture.ts";
import { snapshotToPoolState } from "../src/daemon/executor.ts";
import { readQuotaSamples } from "../src/lib/credit-policy.ts";
import { clearLimitsCache } from "../src/lib/limits.ts";
import { runGate, warmSnapshot } from "../src/tools/gate.ts";
import { createRuntime, type Runtime } from "../src/tools/runtime.ts";

let rt: Runtime;
const args = { adapter: "codex", candidates: ["codex"] };

beforeEach(() => {
  clearLimitsCache();
  const dir = mkdtempSync(join(tmpdir(), "gate-bridge-"));
  writeFileSync(join(dir, "codex.ts"), `
    export const name = "codex", binary = "echo";
    export const readLimits = { transport: "cli-stdout", binary, args: ["20"] };
    export function parseLimits() {
      return { windows: [{ name: "5h", usedPercent: 20, resetsAt: null, windowMinutes: 300 }],
        plan: null, credits: null, limitReached: null };
    }
    export function buildArgs(p) { return ["echo", p]; }
    export function injectContract(p) { return p; }
    export function parseResult(raw) { return { status: "done", summary: raw, artifacts: [], raw }; }
  `);
  rt = createRuntime({ adaptersDir: dir, quotaSamplesPath: join(dir, "samples.jsonl"),
    cooldownPath: join(dir, "cooldown.json"), ledgerPath: join(dir, "ledger.jsonl"),
    budgetPath: join(dir, "budget.json"), routerConfigPath: join(dir, "router.json") });
});

afterEach(() => {
  clearLimitsCache();
  rmSync(rt.adaptersDir, { recursive: true });
});

function warm(spendControlReached = false, exhaustedBucket = false) {
  const now = Date.now();
  const snapshot = snapshotToPoolState({
    adapter: "codex", plan: "plus", credits: null, limitReached: null, fetchedAt: now,
    individualLimit: null, resetCredits: null, spendControlReached,
    windows: [
      { name: "5h", usedPercent: 35, resetsAt: null, windowMinutes: 300 },
      ...(exhaustedBucket ? [{
        name: "spark", usedPercent: 100, resetsAt: Math.floor(now / 1000) + 3600, windowMinutes: 300,
      }] : []),
    ],
  }, undefined, now);
  return { ...emptyQuotaProbeRecord("codex"), snapshot, lastRefreshedAt: now };
}


test("daemon preserves spend control stops", async () => {
  const daemonClient = { getQuotaPoolState: async () => warm(true) };
  expect((await runGate(rt, { ...args, daemonClient })).allow).toBe(false);
});

test("a warm snapshot cannot override a daemon cooldown", async () => {
  const cooldown = { adapter: "codex", untilMs: Date.now() + 60_000, reason: "rate limited" };
  const daemonClient = { getQuotaPoolState: async () => ({ ...warm(), cooldown }) };
  expect((await runGate(rt, { ...args, daemonClient })).allow).toBe(false);
});

test("cachedOnly and refresh skip daemon entirely", async () => {
  let calls = 0;
  const daemonClient = { getQuotaPoolState: async () => { calls++; return warm(); } };
  const live = await runGate(rt, { ...args, daemonClient, refresh: true });
  expect(live.candidates[0]?.headroomPct).toBe(80);
  expect(await runGate(rt, { ...args, daemonClient, cachedOnly: true })).toEqual(live);
  expect(calls).toBe(0);
});

test("offline, empty and stalled reads return the local decision", async () => {
  const live = await runGate(rt, { ...args, refresh: true });
  let calls = 0;
  for (const read of [
    async () => { throw new Error("offline"); },
    async () => emptyQuotaProbeRecord("codex"),
    async () => {
      const state = warm();
      state.snapshot.probedAtMs -= state.pollIntervalMs + 1;
      return state;
    },
    async () => new Promise<never>(() => {}),
  ]) {
    clearLimitsCache();
    const daemonClient = { getQuotaPoolState: () => { calls++; return read(); } };
    const start = performance.now();
    expect(await runGate(rt, { ...args, daemonClient })).toEqual(live);
    expect(performance.now() - start).toBeLessThan(300);
  }
  expect(calls).toBe(4);
});

test("an exhausted Codex bucket only blocks its own model", async () => {
  const state = warm(false, true);
  expect(state.snapshot.cooldownUntilMs).toBeGreaterThan(Date.now());
  const daemonClient = { getQuotaPoolState: async () => state };
  const standard = await runGate(rt, { ...args, daemonClient });
  expect(standard.allow).toBe(true);
  expect(standard.candidates[0]?.headroomPct).toBe(65);
  expect((await runGate(rt, { ...args, daemonClient, model: "spark" })).allow).toBe(false);
});

test("a cleared daemon cooldown stays cleared until the next poll", async () => {
  const state = warm();
  state.snapshot.cooldownUntilMs = Date.now() + 60_000;
  state.snapshot.healthy = false;
  const daemonClient = { getQuotaPoolState: async () => ({ ...state, cooldown: null }) };
  const decision = await runGate(rt, { ...args, daemonClient });
  expect(decision.allow).toBe(true);
  expect(decision.candidates[0]?.headroomPct).toBe(65);
});

test("invalid daemon poll intervals force local quota reads", async () => {
  const live = await runGate(rt, { ...args, refresh: true });
  for (const pollIntervalMs of [NaN, Infinity, 0, -1]) {
    clearLimitsCache();
    const daemonClient = { getQuotaPoolState: async () => ({ ...warm(), pollIntervalMs }) };
    expect(await runGate(rt, { ...args, daemonClient })).toEqual(live);
  }
});

test("harness service loads first in a fresh Bun process", () => {
  const result = Bun.spawnSync([process.execPath, "-e", 'import "./src/daemon/local-state.ts"'], {
    cwd: join(import.meta.dir, ".."),
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});

test("isolated state paths skip implicit localhost probes", async () => {
  const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(Response.json(warm()));
  try {
    const decision = await runGate(rt, args);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(decision.candidates[0]?.headroomPct).toBe(80);
  } finally {
    fetchSpy.mockRestore();
  }
});

test("out-of-range daemon percentages fall back to local limits", async () => {
  for (const usedPercent of [-1, 101]) {
    const state = warm();
    state.snapshot.windows = state.snapshot.windows.map(w => ({ ...w, usedPercent }));
    const daemonClient = { getQuotaPoolState: async () => state };
    const decision = await runGate(rt, { ...args, daemonClient });
    expect(decision.candidates[0]?.headroomPct).toBe(80);
  }
});

test("warm pool reads preserve window bucket identity and slot", async () => {
  const now = Date.now();
  const base = { adapter: "codex", plan: "plus", credits: null, limitReached: null, fetchedAt: now,
    individualLimit: null, resetCredits: null, spendControlReached: false };
  const snapshot = snapshotToPoolState({ ...base, windows: [
    { name: "codex", usedPercent: 10, resetsAt: null, windowMinutes: 10080, bucketId: "codex", slot: "primary" },
    { name: "codex (secondary)", usedPercent: 20, resetsAt: null, windowMinutes: 300, bucketId: "codex", slot: "secondary" },
    { name: "Spark", usedPercent: 5, resetsAt: null, windowMinutes: 10080, bucketId: "codex_bengalfox", slot: "primary" },
  ] }, undefined, now);
  expect(snapshot.gate?.bucketIds).toEqual(["codex", "codex", "codex_bengalfox"]);
  expect(snapshot.gate?.slots).toEqual(["primary", "secondary", "primary"]);
  // JSON round-trip, as the Restate journal does.
  const state = JSON.parse(JSON.stringify({ ...emptyQuotaProbeRecord("codex"), snapshot, lastRefreshedAt: now }));
  const read = await warmSnapshot({ getQuotaPoolState: async () => state },
    { adapter: "codex", kind: "ambient", poolKey: "codex", extraArgs: [] });
  expect(read?.snapshot.windows.map((w) => [w.name, w.bucketId, w.slot, w.windowMinutes])).toEqual([
    ["codex", "codex", "primary", 10080],
    ["codex (secondary)", "codex", "secondary", 300],
    ["Spark", "codex_bengalfox", "primary", 10080],
  ]);

  // Identity-less harnesses and older journals keep the old shape exactly.
  const plain = snapshotToPoolState({ ...base, windows: [{ name: "5h", usedPercent: 1, resetsAt: null, windowMinutes: 300 }] }, undefined, now);
  expect(plain.gate).toEqual({ plan: "plus", spendControlReached: false, windowMinutes: [300] });
  const legacy = await warmSnapshot({ getQuotaPoolState: async () => ({ ...emptyQuotaProbeRecord("codex"), snapshot: plain, lastRefreshedAt: now }) },
    { adapter: "codex", kind: "ambient", poolKey: "codex", extraArgs: [] });
  expect(legacy?.snapshot.windows).toEqual([{ name: "5h", usedPercent: 1, resetsAt: null, windowMinutes: 300 }]);
});

test("a fresh daemon sign-in failure cannot be overridden by a healthy local probe", async () => {
  const daemonClient = { getQuotaPoolState: async () => ({ ...warm(), limitsError: "Please sign in to view account usage" }) };
  const result = await runGate(rt, { ...args, daemonClient });
  expect(result.allow).toBe(false);
  expect(result.candidates[0]).toMatchObject({ status: "STOP", reason: "auth_required" });
});

test("gate reads warm SQLite quota without a local probe", async () => {
  const db = openStateDb(stateDbPath(rt.quotaSamplesPath!));
  try {
    db.run("INSERT INTO quota_probes VALUES (?,?,?)", ["codex", 180000, JSON.stringify(warm().snapshot)]);
    const decision = await runGate(rt, args);
    expect(readQuotaSamples(rt.quotaSamplesPath)[0]?.windows["5h"]?.pct).toBe(35);
    expect(decision.candidates[0]?.headroomPct).toBe(65);
    expect((await runGate(rt, { ...args, cachedOnly: true })).candidates[0]?.headroomPct).toBe(65);
    db.run("UPDATE quota_probes SET data=?", [JSON.stringify({ ...warm().snapshot, error: "Please sign in" })]);
    const cached = await runGate(rt, { ...args, cachedOnly: true });
    expect(cached.candidates[0]).toMatchObject({ status: "STOP", reason: "auth_required" });
  } finally { db.close(); }
});
import { openStateDb, stateDbPath } from "../src/lib/state-db.ts";
