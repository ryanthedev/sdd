import { describe, expect, test } from "bun:test";
import * as claude from "../src/adapters/claude.ts";
import * as codex from "../src/adapters/codex.ts";
import {
  buildAccountQuota, capacityUnit, documentedCapacity, effectiveStopPct, expiringUnits, poolTotals,
  remainingUnits, resolveCapacity, slack, usableUnits, windowPeriod, type PoolAccountQuota,
} from "../src/lib/quota-capacity.ts";
import type { UsageWindow } from "../src/types.ts";

const HOUR = 3_600_000;
const WEEK_MS = 7 * 24 * HOUR;
const NOW = 1_800_000_000_000;

describe("documented catalog", () => {
  test("claude weekly uses the Pro-equivalent baseline", () => {
    const weekly = { pro: 1, max_5x: 5, max_20x: 10, ultra: 10 };
    for (const [tier, units] of Object.entries(weekly)) {
      expect(documentedCapacity("claude", tier, "weekly")).toEqual({ units, unit: "claude-pro", source: "documented" });
    }
  });

  test("claude 5h session multipliers", () => {
    const session = { pro: 1, max_5x: 5, max_20x: 20, ultra: 20 };
    for (const [tier, units] of Object.entries(session)) {
      expect(documentedCapacity("claude", tier, "5h")?.units).toBe(units);
    }
  });

  test("codex and agy have no documented multipliers, even for Claude tier names", () => {
    for (const harness of ["codex", "agy"]) {
      for (const tier of ["pro", "plus", "max_20x", "ultra", "team", "business"]) {
        expect(documentedCapacity(harness, tier, "weekly")).toBeNull();
        expect(documentedCapacity(harness, tier, "5h")).toBeNull();
        expect(resolveCapacity({ harness, planTier: tier, period: "weekly" })).toEqual({ capacity: null, source: "unknown" });
      }
    }
  });

  test("unknown or absent claude tier resolves to unknown, never pro", () => {
    expect(resolveCapacity({ harness: "claude", planTier: null, period: "weekly" }).source).toBe("unknown");
    expect(resolveCapacity({ harness: "claude", planTier: "subscription", period: "weekly" }).source).toBe("unknown");
    expect(resolveCapacity({ harness: "claude", planTier: "constructor", period: "weekly" }).source).toBe("unknown");
    expect(resolveCapacity({ harness: "claude", planTier: "toString", period: "5h" }).capacity).toBeNull();
  });

  test("non-5h/weekly periods are never catalog-resolved", () => {
    expect(resolveCapacity({ harness: "claude", planTier: "pro", period: "rolling" }).source).toBe("unknown");
    expect(resolveCapacity({ harness: "claude", planTier: "pro", period: "other" }).source).toBe("unknown");
  });
});

describe("capacity precedence", () => {
  test("explicit number beats the catalog for every window", () => {
    expect(resolveCapacity({ harness: "claude", planTier: "max_20x", period: "weekly", configured: 3 }))
      .toEqual({ capacity: { units: 3, unit: "claude-pro", source: "configured" }, source: "configured" });
    expect(resolveCapacity({ harness: "codex", planTier: "plus", period: "rolling", configured: 2 }).capacity)
      .toEqual({ units: 2, unit: "codex-unit", source: "configured" });
  });

  test("per-window map: window name, then period, then catalog fallthrough", () => {
    const configured = { "weekly-fable": 7, weekly: 4 };
    expect(resolveCapacity({ harness: "claude", planTier: "max_5x", windowName: "weekly-fable", period: "weekly", configured }).capacity?.units).toBe(7);
    expect(resolveCapacity({ harness: "claude", planTier: "max_5x", windowName: "weekly", period: "weekly", configured }).capacity?.units).toBe(4);
    // No "5h" key: falls through to the documented catalog, not shadowed.
    expect(resolveCapacity({ harness: "claude", planTier: "max_5x", windowName: "5h", period: "5h", configured }))
      .toEqual({ capacity: { units: 5, unit: "claude-pro", source: "documented" }, source: "documented" });
    // Codex map with no matching key stays unknown.
    expect(resolveCapacity({ harness: "codex", planTier: null, windowName: "codex", period: "weekly", configured: { "5h": 1 } }).source).toBe("unknown");
  });

  test("units are per-harness", () => {
    expect(capacityUnit("claude")).toBe("claude-pro");
    expect(capacityUnit("agy")).toBe("agy-unit");
  });
});

describe("formulas", () => {
  test("period classification", () => {
    expect(windowPeriod(300)).toBe("5h");
    expect(windowPeriod(10080)).toBe("weekly");
    expect(windowPeriod(1440)).toBe("rolling");
    expect(windowPeriod(null)).toBe("other");
    expect(windowPeriod(0)).toBe("other");
    expect(windowPeriod(Number.NaN)).toBe("other");
  });

  test("remaining, effective stop, usable", () => {
    expect(remainingUnits(10, 30)).toBe(7);
    expect(effectiveStopPct(90, 0)).toBe(90);
    expect(effectiveStopPct(90, 20)).toBe(80);
    expect(effectiveStopPct(70, 20)).toBe(70);
    expect(usableUnits(10, 30, 80)).toBe(5);
    expect(usableUnits(10, 95, 80)).toBe(0);
  });

  test("slack uses H, guards H <= 0, and goes negative past the stop", () => {
    expect(slack(45, 90)).toBe(0.5);
    expect(slack(90, 90)).toBe(0);
    expect(slack(100, 80)).toBe(-0.25);
    expect(slack(10, 0)).toBeNull();
  });

  test("expiringUnits: bounded weekly surplus", () => {
    const base = { capacity: 10, effectiveStop: 100, period: "weekly" as const, windowMinutes: 10080, nowMs: NOW };
    // Half the week left, 20% used: pace needs 50%, 80% usable → 30% expires.
    expect(expiringUnits({ ...base, usedPct: 20, resetsAtMs: NOW + WEEK_MS / 2 })).toBeCloseTo(3);
    // Behind pace (used a lot): no surplus.
    expect(expiringUnits({ ...base, usedPct: 70, resetsAtMs: NOW + WEEK_MS / 2 })).toBe(0);
    // Reserve lowers the stop used for both terms.
    expect(expiringUnits({ ...base, effectiveStop: 80, usedPct: 20, resetsAtMs: NOW + WEEK_MS / 2 })).toBeCloseTo(2);
    // Moments before reset: everything usable expires.
    expect(expiringUnits({ ...base, usedPct: 20, resetsAtMs: NOW + 1 })).toBeCloseTo(8);
  });

  test("expiringUnits is null whenever not credible", () => {
    const base = { capacity: 10, usedPct: 20, effectiveStop: 100, period: "weekly" as const, windowMinutes: 10080, nowMs: NOW };
    expect(expiringUnits({ ...base, period: "5h", windowMinutes: 300, resetsAtMs: NOW + HOUR })).toBeNull();
    expect(expiringUnits({ ...base, resetsAtMs: null })).toBeNull();
    expect(expiringUnits({ ...base, resetsAtMs: NOW })).toBeNull();
    expect(expiringUnits({ ...base, resetsAtMs: NOW - HOUR })).toBeNull();
    expect(expiringUnits({ ...base, resetsAtMs: NOW + WEEK_MS + HOUR })).toBeNull();
    expect(expiringUnits({ ...base, windowMinutes: null, resetsAtMs: NOW + HOUR })).toBeNull();
    expect(expiringUnits({ ...base, windowMinutes: 0, resetsAtMs: NOW + HOUR })).toBeNull();
    expect(expiringUnits({ ...base, windowMinutes: 1, resetsAtMs: NOW + 1000 })).toBeNull();
  });
});

describe("buildAccountQuota", () => {
  const claudeRaw = [
    "You are currently using your subscription to power your Claude Code usage",
    "Current session: 60% used",
    "Current week (all models): 40% used · resets Dec 23 at 8am (UTC)",
    "Current week (Fable): 10% used",
  ].join("\n");

  test("claude: configured tier drives documented capacity per window", () => {
    const parsed = claude.parseLimits(claudeRaw);
    const weeklyReset = parsed.windows[0]!.resetsAt;
    const q = buildAccountQuota({
      harness: "claude", snapshot: { ...parsed, fetchedAt: NOW }, account: { planTier: "max_20x", reservePct: 10 },
      stopPct: 95, nowMs: NOW,
    });
    expect(q.planTier).toBe("max_20x");
    expect(q.planSource).toBe("configured");
    expect(q.observedAtMs).toBe(NOW);
    expect(q.constraints.map((c) => [c.id, c.period, c.capacity?.units])).toEqual([
      ["weekly", "weekly", 10],
      ["weekly-fable", "weekly", 10],
      ["5h", "5h", 20],
    ]);
    const weekly = q.constraints[0]!;
    expect(weekly).toMatchObject({ bucket: "claude", usedPct: 40, stopPct: 95, remainingUnits: 6 });
    expect(weekly.resetsAt).toBe(weeklyReset === null ? null : weeklyReset * 1000);
    // effectiveStop = min(95, 90) = 90 → 10 * 0.5
    expect(weekly.usableUnits).toBeCloseTo(5);
    expect(q.constraints[2]!.expiringUnits).toBeNull();
    expect(q.primaryConstraint).toBe("weekly");
    // 5h: (95-60)/95 is the least slack.
    expect(q.limitingConstraint).toBe("5h");
    expect(q.minimumSlack).toBeCloseTo(35 / 95);
  });

  test("claude 'subscription' plan is not a tier: unknown capacity, nulls not zeros", () => {
    const q = buildAccountQuota({ harness: "claude", snapshot: claude.parseLimits(claudeRaw), nowMs: NOW });
    expect(q.planTier).toBeNull();
    expect(q.planSource).toBe("unknown");
    expect(q.observedAtMs).toBeNull();
    for (const c of q.constraints) {
      expect(c.capacity).toBeNull();
      expect(c.remainingUnits).toBeNull();
      expect(c.usableUnits).toBeNull();
      expect(c.expiringUnits).toBeNull();
    }
    // Slack needs no capacity.
    expect(q.limitingConstraint).toBe("5h");
    expect(q.minimumSlack).toBeCloseTo(0.4);
  });

  test("codex: vendor plan reported, capacity unknown unless configured; ids unique per slot", () => {
    const reset = Math.floor((NOW + WEEK_MS / 2) / 1000);
    const parsed = codex.parseLimits({
      rateLimitsByLimitId: {
        codex: { limitId: "codex", planType: "plus",
          primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: null },
          secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: reset } },
        codex_bengalfox: { limitId: "codex_bengalfox", limitName: "Spark", primary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: null } },
      },
    });
    const unknown = buildAccountQuota({ harness: "codex", snapshot: parsed, nowMs: NOW });
    expect(unknown.planTier).toBe("plus");
    expect(unknown.planSource).toBe("vendor");
    expect(unknown.constraints.map((c) => [c.id, c.bucket, c.period])).toEqual([
      ["codex:primary", "codex", "5h"],
      ["codex:secondary", "codex", "weekly"],
      ["codex_bengalfox:primary", "codex_bengalfox", "weekly"],
    ]);
    expect(unknown.constraints.every((c) => c.capacity === null && c.usableUnits === null)).toBe(true);
    expect(unknown.primaryConstraint).toBe("codex:primary");
    expect(unknown.limitingConstraint).toBe("codex:primary");

    const configured = buildAccountQuota({ harness: "codex", snapshot: parsed, account: { capacity: { weekly: 4 } }, nowMs: NOW });
    const [fiveH, weekly] = configured.constraints;
    expect(fiveH!.capacity).toBeNull();
    expect(weekly!.capacity).toEqual({ units: 4, unit: "codex-unit", source: "configured" });
    expect(weekly!.remainingUnits).toBeCloseTo(3.2);
    // Half the week left: (100-20)/100 - 0.5 = 0.3 → 1.2 units expire.
    expect(weekly!.expiringUnits).toBeCloseTo(1.2);
  });

  test("agy without config stays unknown", () => {
    const windows: UsageWindow[] = [{ name: "gemini-weekly", usedPercent: 50, windowMinutes: 10080, resetsAt: null }];
    const q = buildAccountQuota({ harness: "agy", snapshot: { plan: null, windows }, account: { planTier: "ultra" }, nowMs: NOW });
    expect(q.constraints[0]!.capacity).toBeNull();
    expect(q.planSource).toBe("configured");
  });

  test("duplicate window ids are suffixed, empty snapshots yield nulls", () => {
    const w: UsageWindow = { name: "x", usedPercent: 1, windowMinutes: null, resetsAt: null };
    const q = buildAccountQuota({ harness: "h", snapshot: { plan: null, windows: [w, w, { ...w, usedPercent: Number.NaN }] }, nowMs: NOW });
    expect(q.constraints.map((c) => c.id)).toEqual(["x", "x#2"]);
    const empty = buildAccountQuota({ harness: "h", snapshot: { plan: null, windows: [] }, nowMs: NOW });
    expect(empty).toEqual({
      planTier: null, planSource: "unknown", constraints: [], primaryConstraint: null,
      limitingConstraint: null, minimumSlack: null, observedAtMs: null,
    });
  });

  test("stopPct of 0 gives no slack ratio rather than dividing by zero", () => {
    const windows: UsageWindow[] = [{ name: "weekly", usedPercent: 0, windowMinutes: 10080, resetsAt: null }];
    const q = buildAccountQuota({ harness: "claude", snapshot: { plan: null, windows }, stopPct: 0, nowMs: NOW });
    expect(q.minimumSlack).toBeNull();
    expect(q.limitingConstraint).toBeNull();
  });
});

describe("poolTotals", () => {
  const weekly = (used: number): UsageWindow => ({ name: "weekly", usedPercent: used, windowMinutes: 10080, resetsAt: null });
  const claudeAccount = (poolKey: string, used: number, planTier?: string): PoolAccountQuota => ({
    harness: "claude", poolKey,
    quota: buildAccountQuota({
      harness: "claude", nowMs: NOW,
      snapshot: { plan: "subscription", windows: [weekly(used), { name: "5h", usedPercent: 99, windowMinutes: 300, resetsAt: null }] },
      ...(planTier !== undefined && { account: { planTier } }),
    }),
  });

  test("capacity-weighted, not a naive average, and one constraint per account", () => {
    const [total] = poolTotals([claudeAccount("claude", 0, "pro"), claudeAccount("claude@big", 50, "max_20x")]);
    // Naive mean headroom would be 75%; weighted is (1 + 5) / 11.
    expect(total).toEqual({
      harness: "claude", unit: "claude-pro", total: 11, remaining: 6, usable: 6,
      weightedHeadroomPct: (100 * 6) / 11, accounts: 2, unknownAccounts: 0,
    });
  });

  test("dedupes shared pools and counts unknown accounts separately", () => {
    const totals = poolTotals([
      claudeAccount("claude", 20, "max_5x"),
      claudeAccount("claude", 20, "max_5x"),
      claudeAccount("claude@mystery", 10),
    ]);
    expect(totals).toEqual([{
      harness: "claude", unit: "claude-pro", total: 5, remaining: 4, usable: 4,
      weightedHeadroomPct: 80, accounts: 2, unknownAccounts: 1,
    }]);
  });

  test("never mixes vendors and reports null totals when nothing is known", () => {
    const codexQuota = buildAccountQuota({ harness: "codex", snapshot: { plan: "plus", windows: [weekly(10)] }, nowMs: NOW });
    const totals = poolTotals([
      { harness: "codex", poolKey: "codex", quota: codexQuota },
      claudeAccount("claude", 0, "pro"),
    ]);
    expect(totals.map((t) => t.harness)).toEqual(["claude", "codex"]);
    expect(totals[1]).toEqual({
      harness: "codex", unit: "codex-unit", total: null, remaining: null, usable: null,
      weightedHeadroomPct: null, accounts: 1, unknownAccounts: 1,
    });
    expect(totals[0]!.total).toBe(1);
  });

  test("custom selector can roll up the limiting constraint instead", () => {
    const [t] = poolTotals([claudeAccount("claude", 0, "max_20x")],
      (q) => q.constraints.find((c) => c.id === q.limitingConstraint) ?? null);
    expect(t).toMatchObject({ total: 20, weightedHeadroomPct: expect.closeTo(1, 5) });
    expect(poolTotals([])).toEqual([]);
  });
});
