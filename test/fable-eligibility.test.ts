/**
 * A Claude account whose usage report was read and understood, and lists no
 * Fable meter, cannot run Fable: the gate must not pick it for a Fable model.
 * A failed, unparsed or renamed read is unknown, never "missing".
 *
 * Fixtures are the two live `claude -p /usage` reports captured 2026-12-23
 * (pro plan: session + all-models only; max_20x: all-models + Fable).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as claude from "../src/adapters/claude.ts";
import { runAccount } from "../src/cli/account.ts";
import { createRuntimeExecutor, snapshotToPoolState } from "../src/daemon/executor.ts";
import { emptyQuotaPoolObjectState } from "../src/daemon/quota-pool.ts";
import {
  type AdapterObservation,
  claudeFableAccess,
  evaluateCandidate,
  evaluateGate,
  mergeRouterConfig,
} from "../src/lib/credit-policy.ts";
import { clearLimitsCache } from "../src/lib/limits.ts";
import { runGate, warmSnapshot } from "../src/tools/gate.ts";
import { createRuntime, type Runtime } from "../src/tools/runtime.ts";
import type { UsageSnapshot } from "../src/types.ts";

const PRO_REPORT = [
  "You are currently using your subscription to power your Claude Code usage",
  "",
  "Current session: 49% used · 45m of 5h · resets Dec 24 at 3:20am (America/Chicago)",
  "Current week (all models): 36% used · day 3 of 7 · resets Dec 28 at 6am (America/Chicago)",
  "",
  "What's contributing to your usage?",
  "Approximate · sessions on this machine only · shares overlap",
  "",
  "Last 24h · 195 requests · 14 sessions",
  "  50%  Start fresh when you switch tasks · run /clear",
  "  23%  Run fewer sessions at once · up to 5 at once",
].join("\n");

const MAX_REPORT = [
  "You are currently using your subscription to power your Claude Code usage",
  "",
  "Current week (all models): 15% used · day 1 of 7 · resets Dec 30 at 8am (America/Chicago)",
  "Current week (Fable): 4% used · resets Dec 30 at 8am (America/Chicago)",
  "",
  "What's contributing to your usage?",
  "Approximate · sessions on this machine only · shares overlap",
  "",
  "Last 24h · 5277 requests · 204 sessions",
  "  82%  Run fewer sessions at once · up to 14 at once",
  "  Top subagents: fork 1%, oberskills:agent 1%",
].join("\n");

const NOW = Date.UTC(2026, 11, 23, 18, 0, 0);
const NO_FABLE = /no Fable limit on its plan.*Fable is not included/;
const config = mergeRouterConfig({});

function snap(report: string, account?: string): UsageSnapshot {
  return { ...claude.parseLimits(report), adapter: "claude", ...(account && { account }), fetchedAt: NOW };
}

function obs(account: string, report: string | { error: string }, extra: Partial<AdapterObservation> = {}): AdapterObservation {
  return {
    adapter: "claude", account, poolKey: `claude@${account}`, binaryPresent: true,
    ...(typeof report === "string" ? { snapshot: snap(report, account) } : { limitsError: report.error }),
    ...extra,
  };
}

const gate = (observations: AdapterObservation[], model?: string, extra: Partial<Parameters<typeof evaluateGate>[0]> = {}) =>
  evaluateGate({ preferredAdapter: "claude", observations, samples: [], config, nowMs: NOW, ...(model !== undefined && { model }), ...extra });

describe("usage report: a missing Fable meter is asserted only when the report was understood", () => {
  test("pro report: confirmed absent; max report: window present, nothing asserted", () => {
    const pro = claude.parseLimits(PRO_REPORT);
    expect(pro.windows.map((w) => w.name)).toEqual(["weekly", "5h"]);
    expect(pro.confirmedAbsent).toEqual(["weekly-fable"]);
    expect(claudeFableAccess(pro)).toBe("not-included");

    const max = claude.parseLimits(MAX_REPORT);
    expect(max.windows.map((w) => w.name)).toEqual(["weekly", "weekly-fable"]);
    expect(max.confirmedAbsent).toBeUndefined();
    expect(claudeFableAccess(max)).toBe("included");
  });

  test("a Fable meter that persists at 0% is still included", () => {
    const zero = claude.parseLimits("Current week (all models): 0% used\nCurrent week (Fable): 0% used");
    expect(claudeFableAccess(zero)).toBe("included");
  });

  test.each([
    ["renamed label", "Current week (all models): 36% used\nCurrent week (Fable 5.2): 4% used"],
    ["renamed non-model label", "Current week (all models): 36% used\nCurrent week (Premium models): 4% used"],
    ["unquantified Fable line", "Current week (all models): 36% used\nCurrent week (Fable): unlimited"],
    ["reworded Fable meter", "Current week (all models): 36% used\nFable weekly limit: 4% used"],
    ["Fable line with no percentage", "Current week (all models): 36% used\nFable: resets Dec 30 at 8am"],
    ["unparsed meter line", "Current week (all models): 36% used\nCurrent month (all models): 4% used"],
    ["duplicate meter", "Current week (all models): 36% used\nCurrent week (all models): 90% used"],
    ["no all-models meter", "Current session: 49% used · resets Dec 24 at 3:20am (America/Chicago)"],
    ["unrecognized report", "Usage is temporarily unavailable"],
    ["empty report", ""],
  ])("%s is unknown, never missing", (_name, report) => {
    const parsed = claude.parseLimits(report);
    expect(parsed.confirmedAbsent).toBeUndefined();
    expect(claudeFableAccess(parsed)).toBe("unknown");
  });

  test("known other-model meters and a 'fable' mention in the contribution block do not hide the absence", () => {
    const report = [
      "Current week (all models): 36% used · resets Dec 28 at 6am (America/Chicago)",
      "Current week (Sonnet only): 2% used",
      "",
      "What's contributing to your usage?",
      "  Top skills: /fable-notes 1%",
    ].join("\n");
    expect(claudeFableAccess(claude.parseLimits(report))).toBe("not-included");
  });

  test("a snapshot without the parser's assertion is unknown (older cache, hand-built, other transport)", () => {
    const { confirmedAbsent: _dropped, ...legacy } = claude.parseLimits(PRO_REPORT);
    expect(claudeFableAccess(legacy)).toBe("unknown");
    // The assertion never overrides a window that is there, exact or renamed.
    const fable = { name: "weekly-fable", usedPercent: 4, windowMinutes: 10080, resetsAt: null };
    expect(claudeFableAccess({ windows: [...legacy.windows, fable], confirmedAbsent: ["weekly-fable"] })).toBe("included");
    expect(claudeFableAccess({ windows: [...legacy.windows, { ...fable, name: "weekly-fable-5-2" }], confirmedAbsent: ["weekly-fable"] })).toBe("unknown");
    expect(claudeFableAccess({ windows: legacy.windows.filter((w) => w.name !== "weekly"), confirmedAbsent: ["weekly-fable"] })).toBe("unknown");
  });
});

describe("evaluateCandidate", () => {
  test("Fable on an account with no Fable meter is a STOP policy refusal", () => {
    for (const model of ["fable", "claude-fable-5-2", "Fable"]) {
      const ev = evaluateCandidate(obs("omniping", PRO_REPORT), [], config, NOW, { model });
      expect(ev).toMatchObject({ status: "STOP", healthy: false, policyRefusal: true });
      expect(ev.reason).toMatch(NO_FABLE);
      expect(ev.limitsUnavailable).toBeUndefined();
    }
  });

  test("other models, and no model, are judged exactly as before", () => {
    const withMarker = obs("omniping", PRO_REPORT);
    const { confirmedAbsent: _dropped, ...legacySnap } = snap(PRO_REPORT, "omniping");
    const legacy: AdapterObservation = { ...withMarker, snapshot: legacySnap };
    for (const model of ["opus", "sonnet", "claude-opus-5-6", undefined]) {
      const opts = model === undefined ? {} : { model };
      const ev = evaluateCandidate(withMarker, [], config, NOW, opts);
      expect(ev).toEqual(evaluateCandidate(legacy, [], config, NOW, opts));
      expect(ev).toMatchObject({ status: "RUN", healthy: true, reason: "ok (weekly 36%, 24h +0%)" });
    }
  });

  test("a failed usage read is not evidence that Fable is missing", () => {
    const ev = evaluateCandidate(obs("omniping", { error: "probe timed out" }), [], config, NOW, { model: "fable" });
    expect(ev).toMatchObject({ status: "RUN", healthy: true, limitsUnavailable: true, reason: "limits unavailable (probe timed out)" });
    const uncached = evaluateCandidate({ adapter: "claude", account: "omniping", binaryPresent: true, snapshot: null }, [], config, NOW, { model: "fable" });
    expect(uncached).toMatchObject({ status: "RUN", healthy: true, limitsUnavailable: true });
  });

  test("an unknown read (renamed, unparsed, no weekly window) behaves as before for Fable", () => {
    const renamed = evaluateCandidate(obs("x", "Current week (all models): 36% used\nCurrent week (Fable 5.2): 4% used"), [], config, NOW, { model: "fable" });
    expect(renamed).toMatchObject({ status: "RUN", healthy: true, reason: "ok (weekly 36%, 24h +0%)" });
    const noWeekly = evaluateCandidate(obs("x", "Current session: 49% used"), [], config, NOW, { model: "fable" });
    expect(noWeekly).toMatchObject({ status: "RUN", healthy: true, reason: "limits unavailable (no weekly window parsed)" });
  });

  test("an account with a Fable meter keeps its Fable pacing", () => {
    const ev = evaluateCandidate(obs("rtd", MAX_REPORT), [], config, NOW, { model: "fable" });
    expect(ev).toMatchObject({ status: "RUN", healthy: true, headroomPct: 85 });
    expect(ev.policyRefusal).toBeUndefined();
  });
});

describe("evaluateGate", () => {
  // The pro account is the active one (first observation), as in the report.
  const both = () => [obs("omniping", PRO_REPORT, { planTier: "pro" }), obs("rtd", MAX_REPORT, { planTier: "max_20x" })];

  test("both accounts, Fable request: routes to the account that has Fable", () => {
    const d = gate(both(), "fable");
    expect(d).toMatchObject({ allow: true, decision: "RUN", adapter: "claude", account: "rtd" });
    const pro = d.candidates.find((c) => c.account === "omniping");
    expect(pro).toMatchObject({ status: "STOP", healthy: false });
    expect(pro?.reason).toMatch(NO_FABLE);
    // Order must not matter: with the Fable account active it simply stays.
    expect(gate(both().reverse(), "fable")).toMatchObject({ allow: true, account: "rtd" });
  });

  test("both accounts, Fable via auto routing and via a claude:fable profile target", () => {
    const auto = evaluateGate({ observations: both(), samples: [], config, nowMs: NOW, model: "fable" });
    expect(auto).toMatchObject({ allow: true, adapter: "claude", account: "rtd" });

    const fableProfile = mergeRouterConfig({ profiles: { story: { targets: [{ adapter: "claude", model: "fable" }] } } });
    const byProfile = evaluateGate({ observations: both(), samples: [], config: fableProfile, nowMs: NOW, profile: "story" });
    expect(byProfile).toMatchObject({ allow: true, adapter: "claude", account: "rtd", recommendedModel: "fable" });
    const pinned = evaluateGate({ preferredAdapter: "claude", observations: both(), samples: [], config: fableProfile, nowMs: NOW, profile: "story" });
    expect(pinned).toMatchObject({ allow: true, account: "rtd" });
  });

  test("both accounts, Opus request: exactly as before", () => {
    const stripped = both().map((o) => {
      if (!o.snapshot) return o;
      const { confirmedAbsent: _dropped, ...rest } = o.snapshot;
      return { ...o, snapshot: rest };
    });
    for (const model of ["opus", undefined]) {
      const d = gate(both(), model);
      expect(d).toEqual(gate(stripped, model));
      expect(d).toMatchObject({ allow: true, decision: "RUN", account: "omniping" });
    }
  });

  test("failed usage read on the active account, Fable request: stays as before", () => {
    const observations = [obs("omniping", { error: "probe timed out" }), obs("rtd", MAX_REPORT)];
    const d = gate(observations, "fable");
    expect(d).toMatchObject({ allow: true, decision: "RUN", account: "omniping" });
    expect(d.reason).toContain("limits unavailable (probe timed out)");
  });

  test("only the ineligible account registered: STOP with the plan reason", () => {
    const d = gate([obs("omniping", PRO_REPORT)], "fable");
    expect(d).toMatchObject({ allow: false, decision: "STOP", adapter: "claude", account: "omniping", policyRefusal: true });
    expect(d.reason).toMatch(NO_FABLE);
    const auto = evaluateGate({ observations: [obs("omniping", PRO_REPORT)], samples: [], config, nowMs: NOW, model: "fable" });
    expect(auto).toMatchObject({ allow: false, decision: "STOP" });
    // The same account still runs Opus.
    expect(gate([obs("omniping", PRO_REPORT)], "opus")).toMatchObject({ allow: true, account: "omniping" });
  });

  test("an explicitly requested ineligible account is refused, never swapped", () => {
    const d = gate(both(), "fable", { account: "omniping" });
    expect(d).toMatchObject({ allow: false, decision: "STOP", account: "omniping", policyRefusal: true });
    expect(d.reason).toMatch(NO_FABLE);
  });
});

describe("every path that ranks or admits accounts", () => {
  const dirs: string[] = [];
  const runtimes: Runtime[] = [];
  afterEach(async () => {
    for (const rt of runtimes.splice(0)) await rt.jobStore.shutdown();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    clearLimitsCache();
  });

  /**
   * A runtime whose `claude` harness prints each account's own report: the
   * probe reads `usage.txt` from the account's CLAUDE_CONFIG_DIR and the real
   * parser normalizes it, so nothing below is stubbed past the binary.
   */
  function world(accounts: Record<string, string | null>, active: string): { rt: Runtime; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), "fable-eligibility-"));
    dirs.push(dir);
    const adaptersDir = join(dir, "adapters");
    mkdirSync(adaptersDir);
    writeFileSync(join(adaptersDir, "claude.ts"), `
      import { parseLimits as real } from ${JSON.stringify(join(import.meta.dir, "../src/adapters/claude.ts"))};
      export const name = "claude", binary = "sh";
      export const envAllowlist = ["CLAUDE_*", "PATH"];
      export const readLimits = { transport: "cli-stdout", binary, args: ["-c", 'cat "$CLAUDE_CONFIG_DIR/usage.txt"'] };
      export const parseLimits = real;
      export function buildArgs(p) { return ["echo", p]; }
      export function injectContract(p) { return p; }
      export function parseResult(raw) { return { status: "done", summary: raw, artifacts: [], raw }; }
    `);
    const entries: Record<string, { kind: "claude_config_dir"; dir: string }> = {};
    for (const [name, report] of Object.entries(accounts)) {
      const home = join(dir, "homes", name);
      mkdirSync(home, { recursive: true });
      if (report !== null) writeFileSync(join(home, "usage.txt"), report);
      entries[name] = { kind: "claude_config_dir", dir: home };
    }
    writeFileSync(join(dir, "accounts.json"), JSON.stringify({ version: 1, active: { claude: active }, accounts: { claude: entries } }));
    const rt = createRuntime({
      adaptersDir, accountsConfigPath: join(dir, "accounts.json"),
      cooldownPath: join(dir, "cooldowns.json"), quotaSamplesPath: join(dir, "samples.jsonl"),
      routeHistoryPath: join(dir, "route-history.jsonl"), routerConfigPath: join(dir, "router.json"),
      ledgerPath: join(dir, "ledger.jsonl"), budgetPath: join(dir, "budget.json"),
      jobStoreOptions: { logDir: join(dir, "logs") },
    });
    runtimes.push(rt);
    return { rt, dir };
  }

  const routingView = async (dir: string, rt: Runtime, ...args: string[]) => {
    let out = "";
    const code = await runAccount(["status", "claude", "--view", "routing", "--json", "--refresh", ...args], {
      accountsConfigPath: join(dir, "accounts.json"), runtime: () => rt, which: () => "/bin/sh",
      stdout: (s) => { out += s; }, stderr: (s) => { out += s; },
      run: async () => ({ code: 0, text: "" }),
      fetch: async () => { throw new Error("offline"); },
    });
    return { code, decision: JSON.parse(out).decision };
  };

  test("gate, daemon executor route and account status --view routing agree: Fable goes to the Fable account", async () => {
    const { rt, dir } = world({ omniping: PRO_REPORT, rtd: MAX_REPORT }, "omniping");

    const gated = await runGate(rt, { adapter: "claude", model: "fable", refresh: true });
    expect(gated).toMatchObject({ allow: true, account: "rtd" });
    expect(gated.candidates.find((c) => c.account === "omniping")?.reason).toMatch(NO_FABLE);

    const routed = await createRuntimeExecutor(rt).route({ adapter: "claude", model: "fable", refresh: true });
    expect(routed).toMatchObject({ allow: true, adapter: "claude" });
    expect(routed.target).toMatchObject({ adapter: "claude", account: "rtd" });

    const view = await routingView(dir, rt, "--model", "fable");
    expect(view.decision).toMatchObject({ allow: true, account: "rtd" });

    // An Opus request keeps the active account on all three.
    expect(await runGate(rt, { adapter: "claude", model: "opus", refresh: true })).toMatchObject({ allow: true, account: "omniping" });
    const opus = await createRuntimeExecutor(rt).route({ adapter: "claude", model: "opus", refresh: true });
    expect(opus.target).toMatchObject({ account: "omniping" });
    expect((await routingView(dir, rt, "--model", "opus")).decision).toMatchObject({ allow: true, account: "omniping" });
  });

  test("only the ineligible account: all three stop with the plan reason", async () => {
    const { rt, dir } = world({ omniping: PRO_REPORT }, "omniping");
    const gated = await runGate(rt, { adapter: "claude", model: "fable", refresh: true });
    expect(gated).toMatchObject({ allow: false, decision: "STOP", policyRefusal: true });
    expect(gated.reason).toMatch(NO_FABLE);

    const routed = await createRuntimeExecutor(rt).route({ adapter: "claude", model: "fable", refresh: true });
    expect(routed).toMatchObject({ allow: false, policyRefusal: true });
    expect(routed.reason).toMatch(NO_FABLE);

    const view = await routingView(dir, rt, "--model", "fable");
    expect(view.decision).toMatchObject({ allow: false, decision: "STOP" });
    expect(view.decision.reason).toMatch(NO_FABLE);
  });

  test("a failed usage read through the real probe stays eligible", async () => {
    // No usage.txt for the active account: the probe exits non-zero.
    const { rt } = world({ omniping: null, rtd: MAX_REPORT }, "omniping");
    const gated = await runGate(rt, { adapter: "claude", model: "fable", refresh: true });
    expect(gated).toMatchObject({ allow: true, account: "omniping" });
    expect(gated.reason).toContain("limits unavailable");
  });

  test("the daemon's warm snapshot carries the assertion through the journal", async () => {
    const now = Date.now();
    const pool = { adapter: "claude", account: "omniping", kind: "ambient" as const, poolKey: "claude@omniping", extraArgs: [] };
    const journal = (report: string) => {
      const state = snapshotToPoolState({ ...snap(report), adapter: pool.poolKey, fetchedAt: now }, undefined, now);
      return JSON.parse(JSON.stringify({ ...emptyQuotaPoolObjectState(pool.poolKey), snapshot: state, lastRefreshedAt: now }));
    };
    const evaluate = async (state: ReturnType<typeof journal>) => {
      const warm = await warmSnapshot({ getQuotaPoolState: async () => state }, pool);
      if (!warm) throw new Error("warm snapshot rejected");
      return evaluateCandidate({ adapter: "claude", account: "omniping", poolKey: pool.poolKey, binaryPresent: true, snapshot: warm.snapshot },
        [], config, now, { model: "fable" });
    };

    const pro = await evaluate(journal(PRO_REPORT));
    expect(pro).toMatchObject({ status: "STOP", healthy: false, policyRefusal: true });
    expect(pro.reason).toMatch(NO_FABLE);
    expect(await evaluate(journal(MAX_REPORT))).toMatchObject({ status: "RUN", healthy: true });

    // An older journal entry (no assertion recorded) is unknown, not missing.
    const older = journal(PRO_REPORT);
    delete older.snapshot.gate.confirmedAbsent;
    expect(await evaluate(older)).toMatchObject({ status: "RUN", healthy: true });
    // The identity-less gate shape is unchanged when nothing is asserted.
    expect(journal(MAX_REPORT).snapshot.gate).toEqual({ plan: "subscription", spendControlReached: null, windowMinutes: [10080, 10080] });
  });
});
