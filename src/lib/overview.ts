import { readVersion } from "./version.ts";
import { gateContext, runGate } from "../tools/gate.ts";
import type { Runtime } from "../tools/runtime.ts";
import { ERROR_CODES, type AccountQuota, type CapacitySource, type ErrorCode, type Job, type QuotaConstraint } from "../types.ts";
import { accountMetrics } from "./account-routing.ts";
import { loadOptionalAccounts, routingAccounts } from "./accounts.ts";
import type { CandidateEvaluation } from "./credit-policy.ts";
import { isDocumentedTier, poolTotals as rollupPools } from "./quota-capacity.ts";
import { ledgerPath, loadBudget, readLedgerChecked, summarizeSpend, type AdapterBudget } from "./ledger.ts";
import { discoverPluginsWithCounts } from "./plugins.ts";
import { readActiveReservations, reservationPath } from "./spend-reservations.ts";

export interface OverviewOptions {
  refresh?: boolean;
  recentLimit?: number;
  nowMs?: number;
  version?: string;
}

interface OverviewJob {
  account?: string;
  jobId: string;
  adapter: string;
  kind: string;
  state: Job["state"];
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  errorCode: ErrorCode | null;
}

interface ProviderSpend {
  adapter: string;
  last24hUsd: number | null;
  monthUsd: number | null;
  reservedUsd: number | null;
  budget: AdapterBudget | null;
}

/** Capacity of the constraint routing binds on, in the harness's own unit. Unit fields are null when unknown, never 0. */
export interface OverviewCapacitySummary {
  unit: string | null;
  total: number | null;
  remaining: number | null;
  usable: number | null;
  source: CapacitySource;
}

export type OverviewPool = Pick<CandidateEvaluation, "account" | "adapter" | "tier" | "status" | "healthy" | "tight" |
  "headroomPct" | "used24hPct" | "limitsUnavailable"> & {
  /** Configured or documented-catalog tier only; free-form vendor plan strings never cross this boundary. */
  planTier: string | null;
  capacitySummary: OverviewCapacitySummary;
  /** Epoch ms when the summarized constraint resets, or null when unreported. */
  resetsAt: number | null;
};

/** Capacity-weighted rollup of one harness's prepaid pools (one comparable unit per harness). */
export interface OverviewPoolTotal {
  adapter: string;
  unit: string;
  total: number | null;
  remaining: number | null;
  usable: number | null;
  /** 100 * remaining / total over known-capacity pools, never a mean of percentages. */
  weightedHeadroomPct: number | null;
  /** Distinct pools (deduplicated by pool key). */
  accounts: number;
  /** Pools with no credible capacity (excluded from the sums). */
  unknownAccounts: number;
  /** False whenever any pool's capacity is unknown, so the totals undercount. */
  complete: boolean;
}

export interface SddOverview {
  version: string;
  instanceId: string;
  pools: OverviewPool[];
  poolTotals: OverviewPoolTotal[];
  jobs: { running: number; total: number; recent: OverviewJob[] };
  spend: { ledgerAvailable: boolean; reservationsAvailable: boolean; providers: ProviderSpend[] };
  plugins: { loaded: number; skipped: number };
  profiles: number;
}

// History and adapter results cross a runtime boundary. Never forward free-form fields.
function identifier(value: string): string {
  return /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/.test(value) ? value : "unknown";
}

function jobMetadata(job: Job, now: number): OverviewJob {
  const end = job.finishedAt ?? (job.state === "running" ? now : null);
  return {
    jobId: identifier(job.id), adapter: identifier(job.adapter), kind: identifier(job.kind),
    ...(job.account && { account: identifier(job.account) }),
    state: job.state, startedAt: job.createdAt, finishedAt: job.finishedAt ?? null,
    durationMs: end === null ? null : Math.max(0, end - job.createdAt),
    errorCode: ERROR_CODES.find(code => code === job.result?.errorCode) ?? null,
  };
}

/**
 * The constraint routing binds on (least usable units). Null when no binding
 * comparable constraint exists (any window lacks capacity, or units differ):
 * never fall back to the primary window, which would overstate a partially
 * known pool as fully known.
 */
export function summaryConstraint(quota: AccountQuota): QuotaConstraint | null {
  const binding = accountMetrics(quota).bindingConstraint;
  return binding === null ? null : quota.constraints.find(c => c.id === binding) ?? null;
}

const EMPTY_QUOTA: AccountQuota = {
  planTier: null, planSource: "unknown", constraints: [], primaryConstraint: null,
  limitingConstraint: null, minimumSlack: null, observedAtMs: null,
};

function finiteOrNull(n: number | null | undefined): number | null {
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

function poolCapacity(
  c: CandidateEvaluation,
  configuredTiers: ReadonlyMap<string, string>,
): Pick<OverviewPool, "planTier" | "capacitySummary" | "resetsAt"> {
  const quota = c.quota;
  const tier = quota?.planTier ?? null;
  // A configured tier passed the accounts.json schema; a vendor tier is exposed only when the catalog documents it.
  // With no quota view (cold cache, unavailable or disabled pool) the configured tier still stands.
  const planTier = tier !== null && (quota?.planSource === "configured" || isDocumentedTier(c.adapter, tier))
    ? identifier(tier) : configuredTiers.get(c.poolKey ?? c.adapter) ?? null;
  const constraint = quota ? summaryConstraint(quota) : null;
  const capacity = constraint?.capacity ?? null;
  return {
    planTier: planTier === "unknown" ? null : planTier,
    capacitySummary: {
      unit: capacity ? identifier(capacity.unit) : null,
      total: finiteOrNull(capacity?.units),
      remaining: capacity ? finiteOrNull(constraint?.remainingUnits) : null,
      usable: capacity ? finiteOrNull(constraint?.usableUnits) : null,
      source: capacity?.source ?? "unknown",
    },
    resetsAt: finiteOrNull(constraint?.resetsAt),
  };
}

/** Prepaid pools only: metered/local adapters have no comparable capacity unit. */
export function capacityRollups(candidates: readonly CandidateEvaluation[]): OverviewPoolTotal[] {
  const entries = candidates.filter(c => c.tier === "prepaid").map(c => ({
    harness: c.adapter,
    poolKey: c.poolKey ?? c.adapter,
    // A pool with no quota view (limits unavailable or uncached) still counts, as unknown.
    quota: c.quota ?? EMPTY_QUOTA,
  }));
  return rollupPools(entries, summaryConstraint).map(t => ({
    adapter: identifier(t.harness), unit: identifier(t.unit), total: t.total, remaining: t.remaining, usable: t.usable,
    weightedHeadroomPct: t.weightedHeadroomPct, accounts: t.accounts, unknownAccounts: t.unknownAccounts,
    complete: t.unknownAccounts === 0,
  }));
}

function spendMetadata(rt: Runtime, now: number): SddOverview["spend"] {
  const path = rt.ledgerPath ?? ledgerPath();
  const { entries, error } = readLedgerChecked({ path });
  let holds: Map<string, number> | null;
  try {
    holds = readActiveReservations(reservationPath(path), now);
  } catch {
    // Report unavailability explicitly without exposing SQLite errors or paths.
    holds = null;
  }
  const byProvider = new Map<string, typeof entries>();
  for (const entry of entries) {
    const group = byProvider.get(entry.adapter);
    if (group) group.push(entry);
    else byProvider.set(entry.adapter, [entry]);
  }
  const names = new Set(byProvider.keys());
  for (const adapter of holds?.keys() ?? []) names.add(adapter);
  const budget = loadBudget(rt.budgetPath, { include: [...names] });
  for (const adapter of Object.keys(budget)) names.add(adapter);
  const providers = [...names].sort().map(adapter => {
    const { last24h, month } = summarizeSpend(byProvider.get(adapter) ?? [], { adapter, now });
    return {
      adapter: identifier(adapter),
      last24hUsd: error === null ? last24h.costUsd : null,
      monthUsd: error === null ? month.costUsd : null,
      reservedUsd: holds ? holds.get(adapter) ?? 0 : null,
      budget: Object.hasOwn(budget, adapter) ? budget[adapter] ?? null : null,
    };
  });
  return { ledgerAvailable: error === null, reservationsAvailable: holds !== null, providers };
}

/** Schema-validated `planTier` per pool key, from accounts.json (the same source the gate routes from). */
function configuredPlanTiers(rt: Runtime, adapters: readonly string[]): Map<string, string> {
  const accounts = loadOptionalAccounts(rt.accountsConfigPath);
  const out = new Map<string, string>();
  for (const adapter of new Set(adapters)) {
    for (const pool of routingAccounts(accounts, adapter)) {
      if (pool.planTier !== undefined && !out.has(pool.poolKey)) out.set(pool.poolKey, identifier(pool.planTier));
    }
  }
  return out;
}

export async function buildOverview(rt: Runtime, opts: OverviewOptions = {}): Promise<SddOverview> {
  const { plugins, counts } = discoverPluginsWithCounts(rt.pluginDirs ?? []);
  const context = gateContext(rt, plugins);
  const refresh = opts.refresh === true;
  const gate = await runGate(rt, {
    candidates: context.all.map(adapter => adapter.name), cachedOnly: !refresh, warmDaemon: true, refresh,
  }, context);
  const now = opts.nowMs ?? Date.now();
  const jobs = rt.jobStore.list();
  const configuredTiers = configuredPlanTiers(rt, gate.candidates.map(c => c.adapter));
  return {
    version: opts.version ?? readVersion(),
    instanceId: rt.jobStore.instanceId,
    pools: gate.candidates.map(c => {
      const { adapter, account, tier, status, healthy, tight, headroomPct, used24hPct, limitsUnavailable } = c;
      return {
        adapter: identifier(adapter), ...(account && { account: identifier(account) }), tier, status, healthy, tight, headroomPct,
        used24hPct, limitsUnavailable, ...poolCapacity(c, configuredTiers),
      };
    }),
    poolTotals: capacityRollups(gate.candidates),
    jobs: {
      running: jobs.filter(job => job.state === "running").length,
      total: jobs.length,
      recent: jobs.slice(0, Math.max(0, opts.recentLimit ?? 10)).map(job => jobMetadata(job, now)),
    },
    spend: spendMetadata(rt, now),
    plugins: counts,
    profiles: Object.keys(context.config.profiles).length,
  };
}
