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

const NOW = 1_800_000_000_000;
const multi: SddOverview = {
  ...snapshot,
  pools: [
    { adapter: "claude", account: "a", tier: "prepaid", healthy: true, tight: false, status: "RUN", headroomPct: 60,
      planTier: "max_20x", capacitySummary: { unit: "pro-week", total: 20, remaining: 12, usable: 11.5, source: "documented" },
      resetsAt: NOW + (2 * 60 + 5) * 60_000 },
    { adapter: "claude", account: "b", tier: "prepaid", healthy: true, tight: false, status: "RUN", headroomPct: null,
      planTier: null, capacitySummary: { unit: null, total: null, remaining: null, usable: null, source: "unknown" }, resetsAt: null },
    { adapter: "codex", tier: "prepaid", healthy: true, tight: false, status: "RUN", headroomPct: 50,
      planTier: "pro", capacitySummary: { unit: "codex-unit", total: 5, remaining: 2, usable: 2, source: "configured" }, resetsAt: null },
  ],
  poolTotals: [
    { adapter: "claude", unit: "pro-week", total: 20, remaining: 12, usable: 11.5, weightedHeadroomPct: 60,
      accounts: 2, unknownAccounts: 1, complete: false },
    { adapter: "codex", unit: "codex-unit", total: 5, remaining: 2, usable: 2, weightedHeadroomPct: 40,
      accounts: 1, unknownAccounts: 0, complete: true },
  ],
};

async function render(data: unknown) {
  let out = "";
  const code = await runStatus([], {
    stdout: s => { out += s; },
    now: () => NOW,
    fetch: async (url) => url.endsWith("/health") ? Response.json({ ok: true })
      : Response.json({ ok: true, ...(data as object) }),
  });
  return { code, out };
}

test("multi-account rows show tier, usable units and reset ETA plus one pool rollup line", async () => {
  const { code, out } = await render(multi);
  expect(code).toBe(0);
  const lines = out.split("\n");
  const a = lines.find(l => l.includes("claude@a"))!;
  expect(a).toContain("max_20x");
  expect(a).toContain("11.50 pro-week usable");
  expect(a).toContain("resets 2h 5m");
  const b = lines.find(l => l.includes("claude@b"))!;
  expect(b).toContain("tier ?");
  expect(b).toContain("capacity unknown");
  expect(lines.filter(l => l.includes("claude pool"))).toEqual(
    ["  claude pool  11.50/20.00 pro-week usable, 60% weighted headroom (2 accounts, 1 unknown (incomplete))"]);
  // A single-account harness keeps its plain row and gets no rollup line.
  const codex = lines.find(l => l.trimStart().startsWith("codex "))!;
  expect(codex).not.toContain("usable");
  expect(out).not.toContain("codex pool");
});

test("an older daemon without capacity fields still renders", async () => {
  const legacy = {
    ...snapshot,
    poolTotals: undefined,
    pools: multi.pools.map(({ planTier: _p, capacitySummary: _c, resetsAt: _r, ...rest }) => rest),
  };
  const { code, out } = await render(legacy);
  expect(code).toBe(0);
  expect(out).toContain("claude@a");
  expect(out).toContain("capacity unknown");
  expect(out).not.toContain("claude pool");
});
