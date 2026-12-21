/**
 * Capacity-aware quota math — PURE: no I/O, no clock (callers pass `nowMs`),
 * no randomness. Turns a normalized `UsageSnapshot` plus an account's
 * configured routing metadata into an `AccountQuota`, and rolls several
 * accounts of ONE harness into capacity-weighted totals.
 *
 * Honesty rules:
 * - Capacity is never fabricated. The only documented catalog is Claude's
 *   published plan multipliers (Pro-equivalents). Codex and agy have no
 *   documented numeric multipliers, so without an explicit accounts.json
 *   `capacity` they resolve to `source: "unknown"` and null units — never 0.
 * - Units are per-harness; nothing ever sums across vendors.
 * - Percentages are never naively averaged: rollups weight by capacity.
 */
import type { AccountCapacity } from "./accounts.ts";
import type {
  AccountQuota, CapacitySource, QuotaConstraint, UsageSnapshot, UsageWindow, WindowCapacity,
} from "../types.ts";

export type WindowKey = "5h" | "weekly";
export type Period = QuotaConstraint["period"];

const FIVE_HOURS_MIN = 300;
const WEEK_MIN = 10_080;
/** Below this a window duration is not a credible divisor for pacing. */
const MIN_PACING_WINDOW_MIN = 60;

/**
 * Documented capacity per harness, then window, then plan tier. Keyed by
 * harness FIRST so another vendor's tier string (codex reports e.g. "plus")
 * can never resolve to Claude's numbers.
 *
 * Claude weekly is the Pro-equivalent baseline: Max 20x is 20x per 5h session
 * but only 10x Pro on the weekly allowance.
 */
const DOCUMENTED_CAPACITY: Readonly<Record<string, Readonly<Partial<Record<WindowKey, Readonly<Record<string, number>>>>>>> = {
  claude: {
    weekly: { pro: 1, max_5x: 5, max_20x: 10, ultra: 10 },
    "5h": { pro: 1, max_5x: 5, max_20x: 20, ultra: 20 },
  },
};

/** The unit a harness's capacity is expressed in. One unit per harness, so rollups never mix. */
export function capacityUnit(harness: string): string {
  return harness === "claude" ? "claude-pro" : `${harness}-unit`;
}

/** Classify a window by its length. Unreported length is `other`, never guessed. */
export function windowPeriod(windowMinutes: number | null): Period {
  if (windowMinutes === null || !Number.isFinite(windowMinutes) || windowMinutes <= 0) return "other";
  if (windowMinutes === FIVE_HOURS_MIN) return "5h";
  if (windowMinutes === WEEK_MIN) return "weekly";
  return "rolling";
}

/** Documented catalog capacity, or null when the harness/tier/window is not documented. */
export function documentedCapacity(harness: string, planTier: string | null, window: WindowKey): WindowCapacity | null {
  if (planTier === null) return null;
  const byTier = DOCUMENTED_CAPACITY[harness]?.[window];
  if (!byTier || !Object.hasOwn(byTier, planTier)) return null;
  const units = byTier[planTier];
  return units === undefined ? null : { units, unit: capacityUnit(harness), source: "documented" };
}

/** True when `planTier` is a documented catalog tier for `harness` (never a free-form vendor string). */
export function isDocumentedTier(harness: string, planTier: string): boolean {
  const windows = DOCUMENTED_CAPACITY[harness];
  return windows !== undefined && Object.values(windows).some((byTier) => byTier !== undefined && Object.hasOwn(byTier, planTier));
}

export interface CapacityResolution {
  capacity: WindowCapacity | null;
  source: CapacitySource;
}

/**
 * Precedence: explicit account capacity (a number for every window, or a
 * per-window map looked up by window name then period) → documented catalog
 * → unknown. A map with no entry for this window falls through, it does not
 * shadow the catalog.
 */
export function resolveCapacity(input: {
  harness: string;
  planTier: string | null;
  /** Window name (e.g. `weekly-fable`) for per-window map lookup. */
  windowName?: string;
  period: Period;
  configured?: AccountCapacity;
}): CapacityResolution {
  const { harness, planTier, windowName, period, configured } = input;
  const unit = capacityUnit(harness);
  if (typeof configured === "number") {
    if (isPositiveFinite(configured)) return { capacity: { units: configured, unit, source: "configured" }, source: "configured" };
  } else if (configured) {
    for (const key of [windowName, period]) {
      if (key === undefined || !Object.hasOwn(configured, key)) continue;
      const units = configured[key];
      if (units !== undefined && isPositiveFinite(units)) {
        return { capacity: { units, unit, source: "configured" }, source: "configured" };
      }
    }
  }
  if (period === "5h" || period === "weekly") {
    const documented = documentedCapacity(harness, planTier, period);
    if (documented) return { capacity: documented, source: "documented" };
  }
  return { capacity: null, source: "unknown" };
}

function isPositiveFinite(n: number): boolean {
  return Number.isFinite(n) && n > 0;
}

function clampPct(n: number): number {
  return Math.min(100, Math.max(0, n));
}

/** min(H, 100 - reservePct), both clamped to 0..100. */
export function effectiveStopPct(stopPct: number, reservePct = 0): number {
  return Math.min(clampPct(stopPct), 100 - clampPct(reservePct));
}

/** C * (100 - U) / 100. */
export function remainingUnits(capacity: number, usedPct: number): number {
  return (capacity * (100 - clampPct(usedPct))) / 100;
}

/** C * max(0, (effectiveStop - U) / 100). */
export function usableUnits(capacity: number, usedPct: number, effectiveStop: number): number {
  return capacity * Math.max(0, (effectiveStop - clampPct(usedPct)) / 100);
}

/** (H - U) / H, or null for a non-positive stop (no credible ratio). Negative when past the stop. */
export function slack(usedPct: number, stopPct: number): number | null {
  if (!Number.isFinite(stopPct) || stopPct <= 0 || !Number.isFinite(usedPct)) return null;
  return (stopPct - usedPct) / stopPct;
}

/**
 * Bounded weekly pacing surplus: the usable allowance beyond what an even pace
 * to `effectiveStop` would still need before the reset — i.e. units that will
 * expire unused. Null whenever the answer is not credible: not a weekly
 * window, no reset, a reset in the past or further than one window out, or a
 * window too short to divide by. 0 when credible but there is no surplus.
 */
export function expiringUnits(input: {
  capacity: number;
  usedPct: number;
  effectiveStop: number;
  period: Period;
  windowMinutes: number | null;
  resetsAtMs: number | null;
  nowMs: number;
}): number | null {
  const { capacity, usedPct, effectiveStop, period, windowMinutes, resetsAtMs, nowMs } = input;
  if (period !== "weekly") return null;
  if (windowMinutes === null || !Number.isFinite(windowMinutes) || windowMinutes < MIN_PACING_WINDOW_MIN) return null;
  if (resetsAtMs === null || !Number.isFinite(resetsAtMs) || !Number.isFinite(nowMs)) return null;
  const durationMs = windowMinutes * 60_000;
  const timeLeftMs = resetsAtMs - nowMs;
  if (timeLeftMs <= 0 || timeLeftMs > durationMs) return null;
  const fraction = Math.min(1, Math.max(0, timeLeftMs / durationMs));
  const surplus = (effectiveStop - clampPct(usedPct)) / 100 - (effectiveStop / 100) * fraction;
  return capacity * Math.max(0, surplus);
}

/** Configured routing metadata the quota math consumes (a subset of `ResolvedAccount`). */
export interface AccountCapacityConfig {
  planTier?: string;
  capacity?: AccountCapacity;
  reservePct?: number;
}

/** Vendor plan strings that describe billing, not a capacity tier. */
const NON_TIER_PLANS: ReadonlySet<string> = new Set(["subscription"]);

function constraintId(harness: string, w: UsageWindow): string {
  if (w.bucketId !== undefined && w.slot !== undefined) return `${w.bucketId}:${w.slot}`;
  return w.name || harness;
}

/**
 * Build the capacity-aware view of one account's snapshot. `stopPct` is the
 * hard stop H applied to every window (default 100); `reservePct` from the
 * account lowers the usable ceiling but never the slack threshold.
 */
export function buildAccountQuota(input: {
  harness: string;
  snapshot: Pick<UsageSnapshot, "plan" | "windows"> & { fetchedAt?: number };
  account?: AccountCapacityConfig;
  stopPct?: number;
  /** Per-window hard stop H; overrides `stopPct` for the windows it answers. */
  stopPctFor?: (w: UsageWindow) => number;
  nowMs: number;
}): AccountQuota {
  const { harness, snapshot, account, nowMs } = input;
  const defaultStop = clampPct(input.stopPct ?? 100);
  const reservePct = account?.reservePct ?? 0;

  let planTier: string | null = null;
  let planSource: AccountQuota["planSource"] = "unknown";
  if (account?.planTier !== undefined) {
    planTier = account.planTier;
    planSource = "configured";
  } else if (snapshot.plan !== null && !NON_TIER_PLANS.has(snapshot.plan)) {
    planTier = snapshot.plan;
    planSource = "vendor";
  }

  const constraints: QuotaConstraint[] = [];
  const slots: (UsageWindow["slot"] | undefined)[] = [];
  const ids = new Set<string>();
  for (const w of snapshot.windows) {
    if (!Number.isFinite(w.usedPercent)) continue;
    const ownStop = input.stopPctFor?.(w);
    const stopPct = ownStop !== undefined && Number.isFinite(ownStop) ? clampPct(ownStop) : defaultStop;
    const stop = effectiveStopPct(stopPct, reservePct);
    const period = windowPeriod(w.windowMinutes);
    const base = constraintId(harness, w);
    let id = base;
    for (let n = 2; ids.has(id); n++) id = `${base}#${n}`;
    ids.add(id);
    const resetsAtMs = w.resetsAt === null || !Number.isFinite(w.resetsAt) ? null : w.resetsAt * 1000;
    const { capacity } = resolveCapacity({
      harness, planTier, windowName: w.name, period,
      ...(account?.capacity !== undefined && { configured: account.capacity }),
    });
    const usedPct = clampPct(w.usedPercent);
    constraints.push({
      id,
      bucket: w.bucketId ?? harness,
      period,
      usedPct,
      stopPct,
      resetsAt: resetsAtMs,
      capacity,
      remainingUnits: capacity ? remainingUnits(capacity.units, usedPct) : null,
      usableUnits: capacity ? usableUnits(capacity.units, usedPct, stop) : null,
      expiringUnits: capacity
        ? expiringUnits({ capacity: capacity.units, usedPct, effectiveStop: stop, period, windowMinutes: w.windowMinutes, resetsAtMs, nowMs })
        : null,
    });
    slots.push(w.slot);
  }

  let minimumSlack: number | null = null;
  let limitingConstraint: string | null = null;
  for (const c of constraints) {
    const s = slack(c.usedPct, c.stopPct);
    if (s !== null && (minimumSlack === null || s < minimumSlack)) {
      minimumSlack = s;
      limitingConstraint = c.id;
    }
  }

  const primary = constraints.find((c) => c.id === "weekly")
    ?? constraints.find((_c, i) => slots[i] === "primary")
    ?? constraints[0];

  return {
    planTier,
    planSource,
    constraints,
    primaryConstraint: primary?.id ?? null,
    limitingConstraint,
    minimumSlack,
    observedAtMs: snapshot.fetchedAt !== undefined && Number.isFinite(snapshot.fetchedAt) ? snapshot.fetchedAt : null,
  };
}

export interface PoolAccountQuota {
  harness: string;
  /** Dedup key: two accounts on one pool (e.g. named ambient entries) count once. */
  poolKey: string;
  quota: AccountQuota;
}

export interface PoolTotal {
  harness: string;
  unit: string;
  /** Null when no account in the pool has a known capacity. */
  total: number | null;
  remaining: number | null;
  usable: number | null;
  /** 100 * Σremaining / Σtotal over known-capacity accounts — never a mean of percentages. */
  weightedHeadroomPct: number | null;
  /** Distinct pools counted. */
  accounts: number;
  /** Pools with no credible capacity for the selected constraint (excluded from the sums). */
  unknownAccounts: number;
}

/**
 * Capacity-weighted rollup per harness. Exactly ONE constraint per account is
 * counted (the `primaryConstraint` by default) so 5h, weekly and per-model
 * windows of one account are never double counted. Never sums across harnesses.
 */
export function poolTotals(
  entries: readonly PoolAccountQuota[],
  select: (quota: AccountQuota) => QuotaConstraint | null = primaryOf,
): PoolTotal[] {
  const seen = new Set<string>();
  const byHarness = new Map<string, { total: number; remaining: number; usable: number; known: number; unknown: number }>();
  for (const { harness, poolKey, quota } of entries) {
    if (seen.has(poolKey)) continue;
    seen.add(poolKey);
    let acc = byHarness.get(harness);
    if (!acc) {
      acc = { total: 0, remaining: 0, usable: 0, known: 0, unknown: 0 };
      byHarness.set(harness, acc);
    }
    const c = select(quota);
    if (!c || !c.capacity || c.remainingUnits === null || c.usableUnits === null) {
      acc.unknown++;
      continue;
    }
    acc.known++;
    acc.total += c.capacity.units;
    acc.remaining += c.remainingUnits;
    acc.usable += c.usableUnits;
  }
  return [...byHarness.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([harness, acc]) => {
    const known = acc.known > 0;
    return {
      harness,
      unit: capacityUnit(harness),
      total: known ? acc.total : null,
      remaining: known ? acc.remaining : null,
      usable: known ? acc.usable : null,
      weightedHeadroomPct: known && acc.total > 0 ? (100 * acc.remaining) / acc.total : null,
      accounts: acc.known + acc.unknown,
      unknownAccounts: acc.unknown,
    };
  });
}

function primaryOf(quota: AccountQuota): QuotaConstraint | null {
  return quota.constraints.find((c) => c.id === quota.primaryConstraint) ?? null;
}
