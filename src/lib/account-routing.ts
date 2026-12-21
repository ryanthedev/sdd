/**
 * Account ranking within ONE harness — PURE: no I/O, no clock (callers pass
 * `nowMs`), no randomness.
 *
 * Transitivity by construction: `rankAccounts` never compares two accounts
 * with a pairwise rule. For each eligible group (one harness / target) it
 *   1. resolves ONE ranking basis for the whole group (e.g. `capacity` falls
 *      back to percentage order for EVERY member when any eligible member has
 *      no comparable capacity), then
 *   2. maps each candidate to an immutable fixed-length tuple, then
 *   3. sorts by plain lexicographic tuple order.
 * Lexicographic order over finite numbers and strings is a strict total order,
 * so there are no A > B > C > A cycles, no tolerance bands and no fallbacks
 * that depend on which two accounts happen to be compared.
 */
import type { AccountQuota, QuotaConstraint } from "../types.ts";

export type AccountStrategy = "capacity" | "balance" | "expire-first" | "priority";
export type PreferredAccountPolicy = "active" | "best";

export interface AccountRoutingConfig {
  /** Default account strategy for every profile. */
  strategy: AccountStrategy;
  /** `active` (default): keep the active account while healthy. `best`: always pick the top-ranked account. */
  preferred: PreferredAccountPolicy;
  /** Only units expiring within this many hours count for `expire-first`. */
  expiringHorizonHours: number;
  /** Per-profile strategy overrides, keyed by profile name. */
  profiles: Record<string, AccountStrategy>;
}

export const ACCOUNT_STRATEGIES: readonly AccountStrategy[] = ["capacity", "balance", "expire-first", "priority"];
export const PREFERRED_ACCOUNT_POLICIES: readonly PreferredAccountPolicy[] = ["active", "best"];

export const DEFAULT_ACCOUNT_ROUTING: Readonly<AccountRoutingConfig> = Object.freeze({
  strategy: "capacity",
  preferred: "active",
  expiringHorizonHours: 24,
  profiles: {},
});

export function isAccountStrategy(v: unknown): v is AccountStrategy {
  return typeof v === "string" && (ACCOUNT_STRATEGIES as readonly string[]).includes(v);
}

function isPreferredPolicy(v: unknown): v is PreferredAccountPolicy {
  return typeof v === "string" && (PREFERRED_ACCOUNT_POLICIES as readonly string[]).includes(v);
}

/**
 * Parse router.json `accountRouting`. Never throws (router.json parse errors
 * would otherwise discard the whole file): every invalid value is REJECTED —
 * the default is kept, never a coerced guess — and reported in `warnings`.
 * `knownProfiles`, when given, rejects overrides for profiles that don't exist.
 */
export function parseAccountRouting(
  raw: unknown,
  warnings: string[],
  knownProfiles?: ReadonlySet<string>,
): AccountRoutingConfig {
  const out: AccountRoutingConfig = { ...DEFAULT_ACCOUNT_ROUTING, profiles: {} };
  if (raw === undefined) return out;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    warnings.push("accountRouting must be an object; ignored");
    return out;
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!["strategy", "preferred", "expiringHorizonHours", "profiles"].includes(key)) {
      warnings.push(`accountRouting.${key}: unknown key; ignored`);
    }
  }
  if (obj.strategy !== undefined) {
    if (isAccountStrategy(obj.strategy)) out.strategy = obj.strategy;
    else warnings.push(`accountRouting.strategy: unknown strategy ${JSON.stringify(obj.strategy)} (known: ${ACCOUNT_STRATEGIES.join(", ")}); rejected, using "${out.strategy}"`);
  }
  if (obj.preferred !== undefined) {
    if (isPreferredPolicy(obj.preferred)) out.preferred = obj.preferred;
    else warnings.push(`accountRouting.preferred: unknown policy ${JSON.stringify(obj.preferred)} (known: ${PREFERRED_ACCOUNT_POLICIES.join(", ")}); rejected, using "${out.preferred}"`);
  }
  if (obj.expiringHorizonHours !== undefined) {
    const h = obj.expiringHorizonHours;
    if (typeof h === "number" && Number.isFinite(h) && h > 0) out.expiringHorizonHours = h;
    else warnings.push(`accountRouting.expiringHorizonHours: must be a positive number, got ${JSON.stringify(h)}; rejected, using ${out.expiringHorizonHours}`);
  }
  if (obj.profiles !== undefined) {
    if (typeof obj.profiles !== "object" || obj.profiles === null || Array.isArray(obj.profiles)) {
      warnings.push("accountRouting.profiles must be an object; ignored");
    } else {
      for (const [name, strategy] of Object.entries(obj.profiles as Record<string, unknown>)) {
        if (!isAccountStrategy(strategy)) {
          warnings.push(`accountRouting.profiles.${name}: unknown strategy ${JSON.stringify(strategy)} (known: ${ACCOUNT_STRATEGIES.join(", ")}); rejected`);
        } else if (knownProfiles && !knownProfiles.has(name)) {
          warnings.push(`accountRouting.profiles.${name}: unknown profile; rejected`);
        } else {
          out.profiles[name] = strategy;
        }
      }
    }
  }
  return out;
}

/** The strategy that applies to `profile` (override, else the global default). */
export function strategyFor(config: AccountRoutingConfig, profile: string | undefined): AccountStrategy {
  const override = profile !== undefined && Object.hasOwn(config.profiles, profile) ? config.profiles[profile] : undefined;
  return override ?? config.strategy;
}

/** What `rankAccounts` reads from a candidate. `CandidateEvaluation` satisfies it structurally. */
export interface AccountCandidate {
  adapter: string;
  account?: string;
  poolKey?: string;
  priority?: number;
  tight: boolean;
  limitsUnavailable?: boolean;
  /** Raw vendor headroom percent, or null when unmeasured. */
  headroomPct: number | null;
  quota?: AccountQuota;
}

export interface AccountRankContext<T extends AccountCandidate = AccountCandidate> {
  strategy: AccountStrategy;
  nowMs: number;
  expiringHorizonHours?: number;
  /** Which candidate is its group's active account (tie-break only). */
  isActive?: (c: T) => boolean;
  /** Group identity; defaults to the adapter. One basis is resolved per group. */
  groupOf?: (c: T) => string;
}

/**
 * How a group is ordered. `capacity`/`expire-first`/`priority` are the
 * strategies' own bases; `percent` is raw headroom percentage order (the
 * `balance` strategy, and the group-wide fallback when capacity is not
 * comparable for every eligible member).
 */
export type RankingBasis = "capacity" | "expire-first" | "priority" | "percent";

/**
 * Immutable rank tuple, compared lexicographically, lower = better:
 * `[tight, limitsUnavailable, m1, m2, m3, priority, notActive, canonicalKey, account]`.
 * Every number is finite (missing values map to `MISSING`), so `<`/`>` define
 * a strict total order together with the trailing identity strings.
 */
export type AccountRank = readonly [number, number, number, number, number, number, number, string, string];

/** Per-candidate capacity figures derived from its quota (same rule for every member). */
export interface AccountMetrics {
  /** Binding (minimum) usable units over the account's evaluated constraints, or null when any lacks capacity. */
  usableUnits: number | null;
  /** Units the binding constraint will forfeit at reset, or null when not credible. */
  expiringUnits: number | null;
  /** Epoch ms of the binding constraint's reset. */
  resetsAtMs: number | null;
  unit: string | null;
  bindingConstraint: string | null;
}

export interface RankedAccount<T extends AccountCandidate = AccountCandidate> {
  candidate: T;
  group: string;
  basis: RankingBasis;
  strategy: AccountStrategy;
  rank: AccountRank;
  metrics: AccountMetrics;
  /** Expiring units counted under the horizon (0 when the reset is beyond it). */
  expiringInHorizon: number | null;
}

/** Worst value for an absent metric. Finite, so tuple comparison never sees NaN/Infinity. */
const MISSING = Number.MAX_VALUE;

const NO_METRICS: AccountMetrics = Object.freeze({
  usableUnits: null, expiringUnits: null, resetsAtMs: null, unit: null, bindingConstraint: null,
});

function finiteOr(n: number | null | undefined, fallback: number): number {
  return typeof n === "number" && Number.isFinite(n) ? n : fallback;
}

/** Lower-is-better encoding of a higher-is-better metric. */
function desc(n: number | null | undefined): number {
  return typeof n === "number" && Number.isFinite(n) ? -n : MISSING;
}

/**
 * Binding constraint = the evaluated constraint with the fewest usable units
 * (ties by id). Null figures unless EVERY constraint has a known capacity in
 * one unit — a partially known account is not comparable on units.
 */
export function accountMetrics(quota: AccountQuota | undefined): AccountMetrics {
  if (!quota || quota.constraints.length === 0) return NO_METRICS;
  let binding: QuotaConstraint | null = null;
  let bindingUnits = 0;
  let unit: string | null = null;
  for (const c of quota.constraints) {
    if (!c.capacity || c.usableUnits === null || !Number.isFinite(c.usableUnits)) return NO_METRICS;
    if (unit === null) unit = c.capacity.unit;
    else if (unit !== c.capacity.unit) return NO_METRICS;
    if (binding === null || c.usableUnits < bindingUnits || (c.usableUnits === bindingUnits && c.id < binding.id)) {
      binding = c;
      bindingUnits = c.usableUnits;
    }
  }
  if (!binding) return NO_METRICS;
  return {
    usableUnits: binding.usableUnits,
    expiringUnits: binding.expiringUnits,
    resetsAtMs: binding.resetsAt,
    unit,
    bindingConstraint: binding.id,
  };
}

function expiringWithin(m: AccountMetrics, nowMs: number, horizonHours: number): number | null {
  if (m.expiringUnits === null || !Number.isFinite(m.expiringUnits)) return null;
  if (m.resetsAtMs === null || m.resetsAtMs - nowMs > horizonHours * 3_600_000) return 0;
  return m.expiringUnits;
}

/**
 * Resolve ONE basis for a whole group. EVERY eligible member decides it: if
 * any member — verified or not — lacks comparable capacity, the whole group
 * is ordered by percentage, so known and unknown members never follow
 * different rules.
 */
export function resolveRankingBasis(
  strategy: AccountStrategy,
  members: readonly { metrics: AccountMetrics; expiringInHorizon: number | null }[],
): RankingBasis {
  switch (strategy) {
    case "balance": return "percent";
    case "priority": return "priority";
    case "capacity": return unitsComparable(members) ? "capacity" : "percent";
    case "expire-first":
      return unitsComparable(members) && members.every((m) => m.expiringInHorizon !== null) ? "expire-first" : "percent";
  }
}

/** True when every member has usable units in one shared unit (group-wide, never pairwise). */
export function unitsComparable(members: readonly { metrics: AccountMetrics }[]): boolean {
  const units = new Set(members.map((m) => m.metrics.unit));
  return members.length > 0 && units.size === 1 && members.every((m) => m.metrics.usableUnits !== null);
}

function buildRank(
  c: AccountCandidate, basis: RankingBasis, comparable: boolean, m: AccountMetrics, expiring: number | null, active: boolean,
): AccountRank {
  const headroom = desc(c.headroomPct);
  const priority = finiteOr(c.priority, MISSING);
  let m1: number;
  let m2 = 0;
  let m3 = 0;
  switch (basis) {
    case "capacity": m1 = desc(m.usableUnits); m2 = headroom; break;
    case "expire-first": m1 = desc(expiring); m2 = desc(m.usableUnits); m3 = headroom; break;
    // Equal priorities tie-break by usable units only when the WHOLE group is
    // comparable (resolved once per group), then by headroom.
    case "priority": m1 = priority; m2 = comparable ? desc(m.usableUnits) : 0; m3 = headroom; break;
    case "percent": m1 = headroom; break;
  }
  return Object.freeze([
    c.tight ? 1 : 0,
    c.limitsUnavailable === true ? 1 : 0,
    m1, m2, m3,
    priority,
    active ? 0 : 1,
    c.poolKey ?? c.adapter,
    c.account ?? "",
  ] as const);
}

/** Lexicographic tuple order. Exported for the property tests. */
export function compareAccountRanks(a: AccountRank, b: AccountRank): number {
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}

/**
 * Rank accounts best-first. Candidates are partitioned by `groupOf` (default:
 * adapter); each group resolves its basis once; the output is ordered by
 * group id, then rank tuple.
 */
export function rankAccounts<T extends AccountCandidate>(
  candidates: readonly T[],
  context: AccountRankContext<T>,
): RankedAccount<T>[] {
  const groupOf = context.groupOf ?? ((c: T) => c.adapter);
  const horizon = finiteOr(context.expiringHorizonHours, DEFAULT_ACCOUNT_ROUTING.expiringHorizonHours);
  const groups = new Map<string, { candidate: T; metrics: AccountMetrics; expiringInHorizon: number | null }[]>();
  for (const candidate of candidates) {
    const metrics = accountMetrics(candidate.quota);
    const entry = { candidate, metrics, expiringInHorizon: expiringWithin(metrics, context.nowMs, horizon) };
    const g = groupOf(candidate);
    const list = groups.get(g);
    if (list) list.push(entry);
    else groups.set(g, [entry]);
  }
  const out: RankedAccount<T>[] = [];
  for (const [group, members] of groups) {
    const basis = resolveRankingBasis(context.strategy, members);
    const comparable = unitsComparable(members);
    for (const { candidate, metrics, expiringInHorizon } of members) {
      out.push({
        candidate, group, basis, strategy: context.strategy, metrics, expiringInHorizon,
        rank: buildRank(candidate, basis, comparable, metrics, expiringInHorizon, context.isActive?.(candidate) === true),
      });
    }
  }
  return out.sort((a, b) => (a.group < b.group ? -1 : a.group > b.group ? 1 : compareAccountRanks(a.rank, b.rank)));
}

function accountLabel(c: AccountCandidate): string {
  return c.account !== undefined ? `${c.adapter}@${c.account}` : c.adapter;
}

function units(n: number | null): string {
  return n === null ? "?u" : `${n.toFixed(2)}u`;
}

function pct(n: number | null): string {
  return n === null ? "unmeasured" : `${n}%`;
}

function describe(r: RankedAccount, lead: boolean): string {
  const c = r.candidate;
  const label = accountLabel(c);
  const tier = c.quota?.planTier ?? null;
  const detail = `(${pct(c.headroomPct)}${tier ? `, ${tier}` : ""})`;
  switch (r.basis) {
    case "capacity":
      return lead ? `${label} ${units(r.metrics.usableUnits)} usable ${detail}` : `${label} ${units(r.metrics.usableUnits)}`;
    case "expire-first":
      return lead
        ? `${label} ${units(r.expiringInHorizon)} expiring, ${units(r.metrics.usableUnits)} usable ${detail}`
        : `${label} ${units(r.expiringInHorizon)} expiring`;
    case "priority":
      return `${label} priority ${c.priority ?? "none"}${lead ? ` ${detail}` : ""}`;
    case "percent":
      return lead ? `${label} ${pct(c.headroomPct)} headroom${tier ? ` (${tier})` : ""}` : `${label} ${pct(c.headroomPct)}`;
  }
}

/**
 * One-line operator explanation of a group's ranking, e.g.
 * `claude@rtd 6.50u usable (75%, max_20x) vs claude@omniping 0.78u · capacity`.
 * A strategy that fell back to percentage order says so and names who lacked capacity.
 */
export function explainAccountRanking(ranked: readonly RankedAccount[]): string {
  const [first, second] = ranked;
  if (!first) return "no eligible account";
  const head = describe(first, true) + (second && second.group === first.group ? ` vs ${describe(second, false)}` : "");
  let note: string = first.strategy;
  if (first.strategy !== "balance" && first.basis === "percent") {
    const missing = ranked.filter((r) => r.group === first.group &&
      (r.metrics.usableUnits === null || (first.strategy === "expire-first" && r.expiringInHorizon === null)));
    const who = missing.map((r) => accountLabel(r.candidate)).join(", ");
    note = `${first.strategy}→percent order${who ? ` (no comparable capacity: ${who})` : ""}`;
  }
  return `${head} · ${note}`;
}
