import type { WorkUnit } from "../adapters/types.ts";
import { SHARED_LEDGER_SPEND, checkDecisionBudget, readBudgetFile, type DecisionBudgetCheck } from "../decisions/budget.ts";
import { InvalidParamsError, type DispatchOpts, type UsageRecord } from "../types.ts";
import type { BillingTier } from "./credit-policy.ts";
import { MAX_JOB_TIMEOUT_MS, type JobStoreOptions } from "./jobs.ts";
import { appendLedger, ledgerPath, readLedgerStrict, spendSince, UNKNOWN_COST_CHARGE_USD } from "./ledger.ts";
import { basename } from "node:path";
import { releaseReservation, reservationPath, withReservations } from "./spend-reservations.ts";

interface Paths {
  ledgerPath?: string;
  budgetPath?: string;
}

export interface SpendPreview {
  estimateUsd: number | null;
  budget: DecisionBudgetCheck | null;
}

export class BudgetRefused extends Error {
  readonly code = "budget_refused";
}

export function assessSpend(
  paths: Paths, unit: WorkUnit, prompt: string | undefined, opts: DispatchOpts,
): SpendPreview {
  const { estimateUsd, budget } = checkSpend(paths, unit, prompt, opts);
  return { estimateUsd, budget };
}

function checkSpend(
  paths: Paths, unit: WorkUnit, prompt: string | undefined, opts: DispatchOpts, id?: string,
): SpendPreview & { file?: string } {
  const provider = unit.name;
  const budgetFile = readBudgetFile(paths.budgetPath);
  if (!unit.estimateCost && budgetFile.ok && !Object.hasOwn(budgetFile.data ?? {}, provider)) {
    return { estimateUsd: null, budget: null };
  }
  let estimateUsd: number | null = null;
  try {
    if (unit.estimateCost && prompt !== undefined) {
      const estimate = unit.estimateCost(prompt, opts);
      if (!Number.isFinite(estimate.costUsd) || estimate.costUsd < 0) throw new Error("invalid cost estimate");
      estimateUsd = estimate.costUsd;
    }
    const usd = estimateUsd ?? UNKNOWN_COST_CHARGE_USD;
    const path = paths.ledgerPath ?? ledgerPath();
    const file = reservationPath(path);
    return withReservations(file, provider, id === undefined, (reservedUsd, now, connection) => {
      const input = {
        provider, budgetFile, ledger: readLedgerStrict({
          path, since: spendSince(now), adapter: Object.hasOwn(SHARED_LEDGER_SPEND, provider) ? undefined : provider,
          connection: basename(file) === "sdd.db" ? connection : undefined,
        }), now, reservedUsd,
        requestedCapUsd: opts.maxCostUsd ?? Number.MAX_VALUE,
      };
      // Gate has no prompt. Check available headroom without invoking an estimator.
      const gateOnly = prompt === undefined && unit.estimateCost !== undefined;
      let budget = checkDecisionBudget({ ...input, estimateUsd: gateOnly ? undefined : estimateUsd });
      // Even an explicitly allowed unpriced call needs room for its flat charge.
      if (!gateOnly && budget.allowed && estimateUsd === null) budget = checkDecisionBudget({ ...input, estimateUsd: usd });
      const timeout = opts.timeoutMs;
      const ttlMs = timeout && Number.isFinite(timeout) && timeout > 0
        ? Math.min(timeout, MAX_JOB_TIMEOUT_MS) : MAX_JOB_TIMEOUT_MS;
      return {
        result: { estimateUsd, budget, file },
        hold: id && budget.allowed ? { id, usd, ttlMs: Math.ceil(ttlMs) + 60_000 } : undefined,
      };
    });
  } catch (error) {
    // Still a refusal: throwing starts no job. Only the name of the problem differs.
    if (error instanceof InvalidParamsError) throw error;
    return { estimateUsd, budget: {
      provider, allowed: false, limits: null, spend: null, capUsd: 0,
      reason: `${provider} budget unavailable: ${String(error)}`,
    } };
  }
}

function chargeUnknown(usage: UsageRecord | null, estimate: number): UsageRecord {
  if (usage && (usage.calls === 0 || (usage.costUsd !== null && Number.isFinite(usage.costUsd) && usage.costUsd >= 0))) {
    return usage;
  }
  return {
    model: null, calls: 1, items: null, ok: null, failed: null, inputTokens: null, outputTokens: null,
    ...usage, costIsEstimate: true, unknownCalls: usage?.calls ?? 1,
    costUsd: Math.max(estimate, UNKNOWN_COST_CHARGE_USD),
  };
}

export function guardedStoreOptions(paths: Paths, options: JobStoreOptions = {}): JobStoreOptions {
  const path = paths.ledgerPath ?? ledgerPath();
  const active = new Map<string, { estimate: number; path: string }>();
  return {
    ...options,
    admit(request) {
      options.admit?.(request);
      const { adapter, prompt, opts, id } = request;
      const { estimateUsd, budget, file } = checkSpend({ ledgerPath: path, budgetPath: paths.budgetPath }, adapter, prompt, opts, id);
      if (!budget) return;
      if (!budget.allowed) throw new BudgetRefused(budget.reason ?? "budget refused");
      if (!file) throw new BudgetRefused("missing reservation path");
      active.set(id, { estimate: estimateUsd ?? 0, path: file });
    },
    settleUsage(id, usage) {
      const parsed = options.settleUsage ? options.settleUsage(id, usage) : usage;
      const hold = active.get(id);
      return hold ? chargeUnknown(parsed, hold.estimate) : parsed;
    },
    ledger(entry) {
      if (options.ledger) return options.ledger(entry);
      return active.has(entry.jobId) ? appendLedger(entry, path) : undefined;
    },
    onSettle(job, canRelease) {
      const hold = active.get(job.id);
      active.delete(job.id);
      try {
        if (hold && canRelease) releaseReservation(hold.path, job.id);
      } finally {
        options.onSettle?.(job, canRelease);
      }
    },
  };
}

// Workflow accounting only observes the journaled outcome. The job store and
// decision engine own reservations and ledger writes.
export function settledCostUsd(usage?: Pick<UsageRecord, "calls" | "costUsd">): number {
  const cost = usage?.costUsd;
  if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) return cost;
  return Math.max(1, usage?.calls ?? 1) * UNKNOWN_COST_CHARGE_USD;
}

export function requiresMeteredConsent(tier: BillingTier | undefined): boolean {
  return tier !== "prepaid" && tier !== "local";
}

export function settledHarnessCostUsd(result:
  | { status: "unavailable" }
  | { status: "done" | "failed"; cacheHit?: boolean; usage?: UsageRecord; billingTier?: BillingTier }
): number {
  if (result.status === "unavailable" || result.cacheHit) return 0;
  const cost = result.usage?.costUsd;
  const hasKnownCost = typeof cost === "number" && Number.isFinite(cost) && cost >= 0;
  if (!hasKnownCost && !requiresMeteredConsent(result.billingTier)) return 0;
  return settledCostUsd(result.usage);
}

function micros(usd: number): number {
  return Math.round(usd * 1e6);
}

export function remainingBudgetUsd(limit: number, spent: number): number {
  return (micros(limit) - micros(spent)) / 1e6;
}

export function turnBudgetError(remaining: number | undefined, estimate = UNKNOWN_COST_CHARGE_USD): string | undefined {
  if (remaining === undefined) return;
  const available = micros(remaining);
  if (!Number.isFinite(estimate) || estimate < 0 || !Number.isFinite(available) ||
      available <= 0 || micros(estimate) > available) {
    return `Turn budget refused: maxTotalCostUsd has $${remaining} remaining, requires $${estimate}`;
  }
}
