/**
 * Pure account ranking: group-wide basis resolution, rank tuples, property
 * tests (antisymmetry, transitivity, permutation invariance), config parsing,
 * and the one-line operator explanation.
 */
import { describe, expect, test } from "bun:test";
import {
  ACCOUNT_STRATEGIES,
  type AccountCandidate,
  type AccountStrategy,
  compareAccountRanks,
  explainAccountRanking,
  parseAccountRouting,
  rankAccounts,
  resolveRankingBasis,
  strategyFor,
  accountMetrics,
} from "../src/lib/account-routing.ts";
import { buildAccountQuota } from "../src/lib/quota-capacity.ts";
import type { AccountQuota } from "../src/types.ts";

const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
const HOUR = 3_600_000;

function claudeQuota(planTier: string | undefined, usedPct: number, resetInHours = 72, stopPct = 90): AccountQuota {
  return buildAccountQuota({
    harness: "claude",
    snapshot: {
      plan: null,
      windows: [{ name: "weekly", usedPercent: usedPct, windowMinutes: 10080, resetsAt: Math.floor((NOW + resetInHours * HOUR) / 1000) }],
    },
    ...(planTier !== undefined && { account: { planTier } }),
    stopPct,
    nowMs: NOW,
  });
}

function cand(account: string, usedPct: number, planTier?: string, extra: Partial<AccountCandidate> = {}): AccountCandidate {
  return {
    adapter: "claude", account, poolKey: `claude@${account}`, tight: false,
    headroomPct: 100 - usedPct, quota: claudeQuota(planTier, usedPct), ...extra,
  };
}

/** Deterministic PRNG (mulberry32) so property tests are reproducible. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TIERS = [undefined, "pro", "max_5x", "max_20x"] as const;

function randomCandidate(r: () => number, i: number): AccountCandidate {
  const used = Math.floor(r() * 101);
  const tier = TIERS[Math.floor(r() * TIERS.length)];
  const c: AccountCandidate = {
    adapter: r() < 0.8 ? "claude" : "codex",
    account: `acct${i}`,
    poolKey: `pool${i}`,
    tight: r() < 0.2,
    headroomPct: r() < 0.1 ? null : 100 - used,
  };
  if (r() < 0.15) c.limitsUnavailable = true;
  if (r() < 0.5) c.priority = Math.floor(r() * 4);
  if (r() < 0.9) c.quota = claudeQuota(tier, used, 1 + r() * 160);
  return c;
}

function shuffle<T>(xs: readonly T[], r: () => number): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

describe("rankAccounts — capacity basis", () => {
  test("Max 20x at 75% headroom beats Pro at 88% headroom on usable units", () => {
    const max = cand("rtd", 25, "max_20x");
    const pro = cand("omniping", 12, "pro");
    const ranked = rankAccounts([pro, max], { strategy: "capacity", nowMs: NOW });
    expect(ranked.map((r) => r.candidate.account)).toEqual(["rtd", "omniping"]);
    expect(ranked[0]!.basis).toBe("capacity");
    expect(ranked[0]!.metrics.usableUnits).toBeCloseTo(6.5, 6);
    expect(ranked[1]!.metrics.usableUnits).toBeCloseTo(0.78, 6);
    expect(explainAccountRanking(ranked)).toBe("claude@rtd 6.50u usable (75%, max_20x) vs claude@omniping 0.78u · capacity");
  });

  test("balance strategy orders the same pair by raw percentage", () => {
    const ranked = rankAccounts([cand("rtd", 25, "max_20x"), cand("omniping", 12, "pro")], { strategy: "balance", nowMs: NOW });
    expect(ranked.map((r) => r.candidate.account)).toEqual(["omniping", "rtd"]);
    expect(ranked.every((r) => r.basis === "percent")).toBe(true);
    expect(explainAccountRanking(ranked)).toBe("claude@omniping 88% headroom (pro) vs claude@rtd 75% · balance");
  });

  test("one member without comparable capacity switches the WHOLE group to percent order", () => {
    // A (max, 50% headroom), B (pro, 88%), C (unknown tier, 70%): pairwise capacity rules
    // would give A>B (units), B>C and C>A (percent) — a cycle. Group-wide basis cannot.
    const a = cand("a", 50, "max_20x");
    const b = cand("b", 12, "pro");
    const c = cand("c", 30, undefined);
    const ranked = rankAccounts([a, b, c], { strategy: "capacity", nowMs: NOW });
    expect(ranked.every((r) => r.basis === "percent")).toBe(true);
    expect(ranked.map((r) => r.candidate.account)).toEqual(["b", "c", "a"]);
    expect(explainAccountRanking(ranked)).toContain("capacity→percent order (no comparable capacity: claude@c)");
  });

  test("an unverified member without capacity switches the whole group to percent and sorts last", () => {
    const unverified = cand("u", 0, undefined, { limitsUnavailable: true, headroomPct: null });
    delete unverified.quota;
    const ranked = rankAccounts([unverified, cand("pro", 12, "pro"), cand("max", 25, "max_20x")], { strategy: "capacity", nowMs: NOW });
    // Group-wide rule: ANY eligible member lacking capacity → percent for all.
    expect(resolveRankingBasis("capacity", ranked)).toBe("percent");
    expect(ranked.every((r) => r.basis === "percent")).toBe(true);
    expect(ranked.map((r) => r.candidate.account)).toEqual(["pro", "max", "u"]);
    expect(explainAccountRanking(ranked)).toContain("capacity→percent order (no comparable capacity: claude@u)");
  });

  test("an unverified member WITH comparable capacity keeps the capacity basis", () => {
    const ranked = rankAccounts([
      cand("u", 0, "max_20x", { limitsUnavailable: true }), cand("pro", 12, "pro"), cand("max", 25, "max_20x"),
    ], { strategy: "capacity", nowMs: NOW });
    expect(resolveRankingBasis("capacity", ranked)).toBe("capacity");
    expect(ranked.map((r) => r.candidate.account)).toEqual(["max", "pro", "u"]);
  });

  test("tight always sorts after non-tight, whatever the basis", () => {
    for (const strategy of ACCOUNT_STRATEGIES) {
      const ranked = rankAccounts([cand("big", 25, "max_20x", { tight: true }), cand("small", 12, "pro")], { strategy, nowMs: NOW });
      expect(ranked[0]!.candidate.account).toBe("small");
    }
  });

  test("ties break by active account, then canonical poolKey", () => {
    const x = cand("x", 40, "pro");
    const y = cand("y", 40, "pro");
    expect(rankAccounts([x, y], { strategy: "capacity", nowMs: NOW }).map((r) => r.candidate.account)).toEqual(["x", "y"]);
    expect(rankAccounts([x, y], { strategy: "capacity", nowMs: NOW, isActive: (c) => c === y })
      .map((r) => r.candidate.account)).toEqual(["y", "x"]);
  });

  test("rank tuples are frozen", () => {
    const [r] = rankAccounts([cand("x", 40, "pro")], { strategy: "capacity", nowMs: NOW });
    expect(Object.isFrozen(r!.rank)).toBe(true);
  });
});

describe("rankAccounts — other strategies", () => {
  test("priority orders by priority number, then headroom", () => {
    const ranked = rankAccounts([
      cand("p2", 10, "pro", { priority: 2 }), cand("p1", 60, "pro", { priority: 1 }), cand("none", 0, "pro"),
    ], { strategy: "priority", nowMs: NOW });
    expect(ranked.map((r) => r.candidate.account)).toEqual(["p1", "p2", "none"]);
  });

  test("priority ties break by usable units (group comparable) before headroom", () => {
    const ranked = rankAccounts([
      cand("pro", 12, "pro", { priority: 1 }), cand("max", 25, "max_20x", { priority: 1 }),
    ], { strategy: "priority", nowMs: NOW });
    expect(ranked.map((r) => r.candidate.account)).toEqual(["max", "pro"]);
  });

  test("priority ties fall back to headroom for the whole group when capacity is not comparable", () => {
    const ranked = rankAccounts([
      cand("pro", 12, "pro", { priority: 1 }), cand("max", 25, "max_20x", { priority: 1 }), cand("unk", 40, undefined, { priority: 1 }),
    ], { strategy: "priority", nowMs: NOW });
    expect(ranked.map((r) => r.candidate.account)).toEqual(["pro", "max", "unk"]);
  });

  test("expire-first prefers units forfeited at reset within the horizon", () => {
    const soon: AccountCandidate = { ...cand("soon", 20, "max_20x"), quota: claudeQuota("max_20x", 20, 6) };
    const later: AccountCandidate = { ...cand("later", 10, "max_20x"), quota: claudeQuota("max_20x", 10, 150) };
    const ranked = rankAccounts([later, soon], { strategy: "expire-first", nowMs: NOW, expiringHorizonHours: 24 });
    expect(ranked[0]!.basis).toBe("expire-first");
    expect(ranked[0]!.candidate.account).toBe("soon");
    expect(ranked[0]!.expiringInHorizon).toBeGreaterThan(0);
    expect(ranked[1]!.expiringInHorizon).toBe(0);
    expect(explainAccountRanking(ranked)).toMatch(/^claude@soon \d+\.\d{2}u expiring, .* · expire-first$/);
  });

  test("expire-first falls back group-wide when any member's expiry is not credible", () => {
    const noReset = cand("noreset", 10, "max_20x");
    noReset.quota = buildAccountQuota({
      harness: "claude", nowMs: NOW, stopPct: 90, account: { planTier: "max_20x" },
      snapshot: { plan: null, windows: [{ name: "weekly", usedPercent: 10, windowMinutes: 10080, resetsAt: null }] },
    });
    const ranked = rankAccounts([noReset, { ...cand("soon", 20, "max_20x"), quota: claudeQuota("max_20x", 20, 6) }],
      { strategy: "expire-first", nowMs: NOW });
    expect(ranked.every((r) => r.basis === "percent")).toBe(true);
    expect(ranked[0]!.candidate.account).toBe("noreset");
  });

  test("groups resolve their own basis independently", () => {
    const codexUnknown: AccountCandidate = { adapter: "codex", account: "c1", poolKey: "codex@c1", tight: false, headroomPct: 40 };
    const ranked = rankAccounts([cand("pro", 12, "pro"), codexUnknown, cand("max", 25, "max_20x")], { strategy: "capacity", nowMs: NOW });
    expect(ranked.map((r) => [r.group, r.basis, r.candidate.account])).toEqual([
      ["claude", "capacity", "max"], ["claude", "capacity", "pro"], ["codex", "percent", "c1"],
    ]);
  });

  test("accountMetrics refuses mixed or partial capacity", () => {
    const partial = buildAccountQuota({
      harness: "codex", nowMs: NOW, account: { capacity: { weekly: 3 } },
      snapshot: { plan: null, windows: [
        { name: "weekly", usedPercent: 10, windowMinutes: 10080, resetsAt: null },
        { name: "5h", usedPercent: 10, windowMinutes: 300, resetsAt: null },
      ] },
    });
    expect(accountMetrics(partial).usableUnits).toBeNull();
    expect(accountMetrics(undefined).usableUnits).toBeNull();
  });
});

describe("rankAccounts — properties (randomized, seeded)", () => {
  const SEEDS = Array.from({ length: 60 }, (_, i) => 1000 + i);

  test("compareAccountRanks is antisymmetric and transitive over every candidate triple", () => {
    for (const seed of SEEDS) {
      const r = rng(seed);
      const strategy = ACCOUNT_STRATEGIES[seed % ACCOUNT_STRATEGIES.length]!;
      const cs = Array.from({ length: 7 }, (_, i) => randomCandidate(r, i));
      const ranks = rankAccounts(cs, { strategy, nowMs: NOW, isActive: (c) => c.account === "acct0", groupOf: () => "g" })
        .map((x) => x.rank);
      for (const a of ranks) {
        expect(compareAccountRanks(a, a)).toBe(0);
        for (const b of ranks) {
          expect(Math.sign(compareAccountRanks(a, b)) + Math.sign(compareAccountRanks(b, a))).toBe(0);
          for (const c of ranks) {
            if (compareAccountRanks(a, b) < 0 && compareAccountRanks(b, c) < 0) {
              expect(compareAccountRanks(a, c)).toBeLessThan(0);
            }
          }
        }
      }
    }
  });

  test("output is sorted: every adjacent pair is non-decreasing within its group", () => {
    for (const seed of SEEDS) {
      const r = rng(seed);
      const cs = Array.from({ length: 9 }, (_, i) => randomCandidate(r, i));
      for (const strategy of ACCOUNT_STRATEGIES) {
        const ranked = rankAccounts(cs, { strategy, nowMs: NOW });
        for (let i = 1; i < ranked.length; i++) {
          const prev = ranked[i - 1]!;
          const cur = ranked[i]!;
          expect(prev.group <= cur.group).toBe(true);
          if (prev.group === cur.group) expect(compareAccountRanks(prev.rank, cur.rank)).toBeLessThanOrEqual(0);
        }
      }
    }
  });

  test("ranking is permutation invariant", () => {
    for (const seed of SEEDS) {
      const r = rng(seed);
      const cs = Array.from({ length: 8 }, (_, i) => randomCandidate(r, i));
      for (const strategy of ACCOUNT_STRATEGIES) {
        const ctx = { strategy, nowMs: NOW, isActive: (c: AccountCandidate) => c.account === "acct3" };
        const base = rankAccounts(cs, ctx).map((x) => x.candidate.account);
        for (let k = 0; k < 4; k++) {
          expect(rankAccounts(shuffle(cs, r), ctx).map((x) => x.candidate.account)).toEqual(base);
        }
      }
    }
  });

  test("mixed known/unknown capacity never produces a cycle among A, B, C", () => {
    for (const seed of SEEDS) {
      const r = rng(seed);
      const cs = [0, 1, 2].map((i) => randomCandidate(r, i)).map((c, i) => ({
        ...c, adapter: "claude", tight: false, limitsUnavailable: false,
        quota: claudeQuota(i === 2 ? undefined : TIERS[1 + (i % 3)], 100 - (c.headroomPct ?? 50)),
      }));
      const ranked = rankAccounts(cs, { strategy: "capacity", nowMs: NOW });
      // C has no tier, so the WHOLE group is percent-ordered: one basis, a strict chain.
      expect(new Set(ranked.map((x) => x.basis))).toEqual(new Set(["percent"]));
      const [a, b, c] = ranked.map((x) => x.rank);
      expect(compareAccountRanks(a!, b!)).toBeLessThanOrEqual(0);
      expect(compareAccountRanks(b!, c!)).toBeLessThanOrEqual(0);
      expect(compareAccountRanks(a!, c!)).toBeLessThanOrEqual(0);
      expect(compareAccountRanks(c!, a!)).toBeGreaterThanOrEqual(compareAccountRanks(a!, c!) === 0 ? 0 : 1);
    }
  });
});

describe("parseAccountRouting / strategyFor", () => {
  test("defaults: capacity strategy, active preferred policy, 24h horizon", () => {
    expect(parseAccountRouting(undefined, [])).toEqual({ strategy: "capacity", preferred: "active", expiringHorizonHours: 24, profiles: {} });
  });

  test("valid config is accepted", () => {
    const w: string[] = [];
    const cfg = parseAccountRouting({ strategy: "balance", preferred: "best", expiringHorizonHours: 12, profiles: { code: "priority" } },
      w, new Set(["code"]));
    expect(cfg).toEqual({ strategy: "balance", preferred: "best", expiringHorizonHours: 12, profiles: { code: "priority" } });
    expect(w).toEqual([]);
    expect(strategyFor(cfg, "code")).toBe("priority");
    expect(strategyFor(cfg, "review")).toBe("balance");
    expect(strategyFor(cfg, undefined)).toBe("balance");
  });

  test("unknown strategies, policies, bad horizons and unknown profiles are rejected loudly, never coerced", () => {
    const w: string[] = [];
    const cfg = parseAccountRouting({
      strategy: "roundrobin", preferred: "sticky", expiringHorizonHours: -1, extra: 1,
      profiles: { code: "fastest", nope: "balance" },
    }, w, new Set(["code"]));
    expect(cfg).toEqual({ strategy: "capacity", preferred: "active", expiringHorizonHours: 24, profiles: {} });
    expect(w.join("\n")).toContain('unknown strategy "roundrobin"');
    expect(w.join("\n")).toContain('unknown policy "sticky"');
    expect(w.join("\n")).toContain("expiringHorizonHours");
    expect(w.join("\n")).toContain("accountRouting.extra: unknown key");
    expect(w.join("\n")).toContain('accountRouting.profiles.code: unknown strategy "fastest"');
    expect(w.join("\n")).toContain("accountRouting.profiles.nope: unknown profile");
    const w2: string[] = [];
    parseAccountRouting("capacity", w2);
    expect(w2).toEqual(["accountRouting must be an object; ignored"]);
  });

  test("strategies are exactly the four documented ones", () => {
    const all: AccountStrategy[] = ["capacity", "balance", "expire-first", "priority"];
    expect([...ACCOUNT_STRATEGIES]).toEqual(all);
  });
});
