import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHttpApiHandler } from "../src/daemon/http-api.ts";
import { clearLimitsCache } from "../src/lib/limits.ts";
import { createRuntime } from "../src/tools/runtime.ts";
import { expect, test } from "bun:test";
import { runStatus } from "../src/cli/status.ts";
import type { SddOverview } from "../src/lib/overview.ts";

const snapshot: SddOverview = {
  version: "1", instanceId: "worker", profiles: 3,
  pools: [{ adapter: "codex", tier: "prepaid", healthy: true, tight: false, status: "RUN", headroomPct: 50,
    planTier: null, capacitySummary: { unit: null, total: null, remaining: null, usable: null, source: "unknown" }, resetsAt: null }],
  poolTotals: [{ adapter: "codex", unit: "codex-unit", total: null, remaining: null, usable: null,
    weightedHeadroomPct: null, accounts: 1, unknownAccounts: 1, complete: false }],
  jobs: { running: 1, total: 1, recent: [{ jobId: "job1", adapter: "codex", kind: "code",
    state: "running", startedAt: 1, finishedAt: null, durationMs: 10, errorCode: null }] },
  spend: { ledgerAvailable: true, reservationsAvailable: true, providers: [
    { adapter: "paid", last24hUsd: 1, monthUsd: 2, reservedUsd: 0.25, budget: null },
  ] },
  plugins: { loaded: 2, skipped: 1 },
};

async function status(args: string[], mode = "online") {
  let out = "", err = "";
  const calls: string[] = [];
  const code = await runStatus(args, {
    stdout: s => { out += s; }, stderr: s => { err += s; },
    fetch: async (url, init) => {
      calls.push(init.method + " " + url);
      if (mode === "offline") throw Object.assign(new Error("down"), { code: "ECONNREFUSED" });
      if (mode === "broken" && url.endsWith("/overview")) return new Response("", { status: 500 });
      if (url.endsWith("/gate")) expect(JSON.parse(String(init.body))).toMatchObject({ refresh: true, candidates: ["codex"] });
      return Response.json({ ok: true, ...snapshot, adapters: [{ name: "codex" }] });
    },
    local: async refresh => ({ ...snapshot, instanceId: refresh ? "fresh" : "cached" }),
  });
  return { out, err, code, calls };
}

test("status refreshes the worker before reading its cached overview", async () => {
  const base = "http://127.0.0.1:9090";
  const r = await status(["--url", base, "--json", "--refresh"]);
  expect(r.code).toBe(0);
  expect(r.calls).toEqual(["GET health", "GET adapters", "POST gate", "GET overview"].map(
    s => s.replace(" ", " " + base + "/v1/")));
  expect(JSON.parse(r.out)).toMatchObject(snapshot);
});

test("dashboard shows quota, jobs, spend, holds and skips without live probes", async () => {
  const r = await status([]);
  expect(r.calls).toHaveLength(2);
  for (const part of ["codex", "[#####-----]", "50%", "job1", "$1.00", "$2.00", "$0.25", "1 skipped"]) {
    expect(r.out).toContain(part);
  }
});

test("only connection failure falls back, preserving refresh", async () => {
  for (const refresh of [true, false]) {
    const r = await status(refresh ? ["--json", "--refresh"] : ["--json"], "offline");
    expect(JSON.parse(r.out)).toMatchObject({ source: "local", instanceId: refresh ? "fresh" : "cached" });
    expect(r.code).toBe(0);
  }
  expect((await status([], "broken")).code).toBe(1);
  for (const args of [["--url"], ["--bad"], ["extra"], ["--url", "https://example.com"]]) {
    expect((await status(args)).code).toBe(2);
  }
});

test("refresh populates the daemon overview through the real API routes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "status-worker-"));
  writeFileSync(join(dir, "codex.ts"), `
    export const name = "codex", binary = "echo";
    export const readLimits = { transport: "cli-stdout", binary, args: ["20"] };
    export function parseLimits() {
      return { windows: [{ name: "5h", usedPercent: 20, resetsAt: null, windowMinutes: 300 }],
        plan: null, credits: null, limitReached: null };
    }
    export function buildArgs() { return [binary]; }
    export function injectContract(p) { return p; }
    export function parseResult(raw) { return { status: "done", summary: raw, artifacts: [], raw }; }
  `);
  const runtime = createRuntime({ adaptersDir: dir, jobStoreOptions: { logDir: join(dir, "logs") },
    routerConfigPath: join(dir, "router"), ledgerPath: join(dir, "ledger"), budgetPath: join(dir, "budget"),
    quotaSamplesPath: join(dir, "samples"), cooldownPath: join(dir, "cooldown") });
  clearLimitsCache();
  try {
    const handler = createHttpApiHandler({ runtime });
    let out = "";
    const code = await runStatus(["--refresh", "--json"], {
      stdout: s => { out += s; },
      fetch: async (url, init) => {
        const response = await handler.handle(new Request(url, init));
        if (!response) throw new Error("unmatched route");
        return response;
      },
    });
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ source: "daemon", instanceId: runtime.jobStore.instanceId,
      pools: [{ adapter: "codex", headroomPct: 80 }] });
  } finally {
    await runtime.jobStore.shutdown();
    clearLimitsCache();
    rmSync(dir, { recursive: true, force: true });
  }
});
