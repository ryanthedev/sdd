/**
 * Generic, per-provider, FAIL-CLOSED USD budget for metered decision providers.
 *
 * Budget file: `~/.config/sdd/budget.json` (`budgetPath()` from the ledger), one
 * block per provider name:
 *
 *   { "gemini":            {"dailyUsd": 5, "monthlyUsd": 50, "allowUnpricedModels"?: bool, "vision": {...}},
 *     "gemini-decisions":  {"dailyUsd": 5, "monthlyUsd": 50},
 *     "openai-decisions":  {"dailyUsd": 5, "monthlyUsd": 50},
 *     "<future-provider>": {"dailyUsd": N, "monthlyUsd": N} }
 *
 * Backward compatibility with the legacy `gemini` block (docs/usage-contract.md
 * section 4): `gemini-decisions` inherits, per field, the TOP-LEVEL `gemini`
 * limits (its decision pool, never `gemini.vision`) when its own block does not
 * set them, and `gemini` decision-pool ledger lines count toward its spend, so
 * the old and new callers share one budget.
 *
 * Fail-closed rules:
 *   - an unreadable or malformed budget file → refuse (a missing file = defaults);
 *   - an unreadable spend ledger → refuse (a missing ledger = $0);
 *   - a provider with no configured limit and no built-in default → refuse,
 *     never unlimited;
 *   - spend ≥ either limit → refuse;
 *   - an estimate above the per-job cap, or an unknown estimate (unpriced model)
 *     without `allowUnpricedModels` → refuse.
 * Spend uses the ledger's own counting rule (`summarizeSpend`): an unknown-cost
 * job is charged UNKNOWN_COST_CHARGE_USD, a `calls: 0` job is free.
 */
import { lstatSync, readFileSync } from "node:fs";
import {
  budgetPath,
  DECISION_PROVIDER_DEFAULT_BUDGETS,
  INHERITED_BUDGET_BLOCKS,
  summarizeSpend,
  type LedgerEntry,
  type Pool,
} from "../lib/ledger.ts";

export interface DecisionBudgetLimits {
  dailyUsd: number;
  monthlyUsd: number;
}

/** Built-in limits for known decision providers. Anything else must be configured. */
export const DEFAULT_DECISION_BUDGETS: Readonly<Record<string, DecisionBudgetLimits>> = DECISION_PROVIDER_DEFAULT_BUDGETS;

/** Legacy budget block a provider inherits limits (and allowUnpricedModels) from. */
export const INHERITED_BUDGET_BLOCK: Readonly<Record<string, string>> = INHERITED_BUDGET_BLOCKS;

/** Extra ledger adapters (and the pool of each) whose spend counts toward a provider. */
export const SHARED_LEDGER_SPEND: Readonly<Record<string, ReadonlyArray<{ adapter: string; pool: Pool }>>> = {
  "gemini-decisions": [{ adapter: "gemini", pool: "decision" }],
};

export type BudgetFileRead =
  | { ok: true; path: string; data: Record<string, unknown> | null }
  | { ok: false; path: string; error: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function errnoCode(e: unknown): string | undefined {
  if (typeof e !== "object" || e === null || !("code" in e)) return undefined;
  return typeof e.code === "string" ? e.code : undefined;
}

/**
 * Read the budget file. ONLY a missing file (ENOENT) = `data: null` (defaults
 * apply); any other read error (EACCES, a broken symlink's target, EISDIR …)
 * or a parse error is reported so the check fails closed. Never throws.
 */
export function readBudgetFile(path: string = budgetPath()): BudgetFileRead {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    // A dangling symlink also reads as ENOENT; a configured-but-broken link must not mean "defaults".
    if (errnoCode(e) === "ENOENT" && !isSymlink(path)) return { ok: true, path, data: null };
    return { ok: false, path, error: e instanceof Error ? e.message : String(e) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { ok: false, path, error: e instanceof Error ? e.message : String(e) };
  }
  if (!isRecord(parsed)) return { ok: false, path, error: "top level must be a JSON object" };
  return { ok: true, path, data: parsed };
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

const isLimit = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

export interface ResolvedProviderBudget {
  limits: DecisionBudgetLimits;
  allowUnpricedModels: boolean;
  /** Where each limit came from, for messages. */
  source: { dailyUsd: string; monthlyUsd: string };
}

/**
 * The limits for one provider: per field, its own block, else its inherited
 * legacy block's top level, else the built-in default. A field with none of
 * those → refusal (fail closed). An explicitly configured but malformed value
 * (negative, non-finite, wrong type such as the string "0") in the provider's
 * own block or its inherited block → refusal, never a silent fall-through to
 * a looser layer.
 */
export function resolveProviderBudget(
  provider: string,
  data: Record<string, unknown> | null,
): { ok: true; budget: ResolvedProviderBudget } | { ok: false; reason: string } {
  const blockOf = (name: string): { block: Record<string, unknown> | undefined; bad: boolean } => {
    const v = data !== null && Object.hasOwn(data, name) ? data[name] : undefined;
    if (v === undefined) return { block: undefined, bad: false };
    return isRecord(v) ? { block: v, bad: false } : { block: undefined, bad: true };
  };
  const ownRead = blockOf(provider);
  const own = ownRead.block;
  const inheritName = Object.hasOwn(INHERITED_BUDGET_BLOCK, provider) ? INHERITED_BUDGET_BLOCK[provider] : undefined;
  const inheritedRead = inheritName !== undefined ? blockOf(inheritName) : { block: undefined, bad: false };
  const inherited = inheritedRead.block;
  const defaults = Object.hasOwn(DEFAULT_DECISION_BUDGETS, provider) ? DEFAULT_DECISION_BUDGETS[provider] : undefined;

  const malformed: string[] = [];
  if (ownRead.bad) malformed.push(`"${provider}" block is not an object`);
  if (inheritedRead.bad && inheritName !== undefined) malformed.push(`"${inheritName}" block is not an object`);
  const layer = (block: Record<string, unknown> | undefined, name: string, field: keyof DecisionBudgetLimits): number | undefined => {
    if (block === undefined || block[field] === undefined) return undefined;
    const v = block[field];
    if (isLimit(v)) return v;
    malformed.push(`${name}.${field} = ${JSON.stringify(v) ?? String(v)}`);
    return undefined;
  };
  const pick = (field: keyof DecisionBudgetLimits): { value: number; source: string } | null => {
    const o = layer(own, provider, field);
    const i = inheritName !== undefined ? layer(inherited, inheritName, field) : undefined;
    if (o !== undefined) return { value: o, source: `${provider}.${field}` };
    if (i !== undefined && inheritName !== undefined) return { value: i, source: `${inheritName}.${field}` };
    if (defaults !== undefined) return { value: defaults[field], source: `default ${provider}.${field}` };
    return null;
  };
  const daily = pick("dailyUsd");
  const monthly = pick("monthlyUsd");
  if (malformed.length > 0) {
    return {
      ok: false,
      reason: `${provider} budget malformed: ${malformed.join(", ")} (limits must be finite numbers >= 0); refusing paid calls`,
    };
  }
  if (daily === null || monthly === null) {
    const missing = [daily === null ? "dailyUsd" : null, monthly === null ? "monthlyUsd" : null].filter((x) => x !== null).join(" and ");
    return {
      ok: false,
      reason: `${provider} budget not configured: set ${missing} in the "${provider}" block of the budget file; refusing paid calls`,
    };
  }
  const allowOwn = isRecord(own) ? own.allowUnpricedModels : undefined;
  const allowInherited = isRecord(inherited) ? inherited.allowUnpricedModels : undefined;
  const allowUnpricedModels = typeof allowOwn === "boolean" ? allowOwn : allowInherited === true;
  return {
    ok: true,
    budget: {
      limits: { dailyUsd: daily.value, monthlyUsd: monthly.value },
      allowUnpricedModels,
      source: { dailyUsd: daily.source, monthlyUsd: monthly.source },
    },
  };
}

export interface DecisionSpend {
  usd24h: number;
  usdMonth: number;
  jobs24h: number;
  unknownCostJobs24h: number;
}

/** Spend for a provider: its own ledger lines (all kinds) plus any shared legacy pool. Pure. */
export function providerSpend(entries: LedgerEntry[], provider: string, now: number): DecisionSpend {
  const sources: Array<{ adapter: string; pool?: Pool }> = [{ adapter: provider }];
  if (Object.hasOwn(SHARED_LEDGER_SPEND, provider)) sources.push(...(SHARED_LEDGER_SPEND[provider] ?? []));
  const out: DecisionSpend = { usd24h: 0, usdMonth: 0, jobs24h: 0, unknownCostJobs24h: 0 };
  for (const s of sources) {
    const sum = summarizeSpend(entries, { now, adapter: s.adapter, ...(s.pool !== undefined ? { pool: s.pool } : {}) });
    out.usd24h += sum.last24h.costUsd;
    out.usdMonth += sum.month.costUsd;
    out.jobs24h += sum.last24h.jobs;
    out.unknownCostJobs24h += sum.last24h.unknownCostJobs;
  }
  return out;
}

export interface DecisionBudgetCheckInput {
  provider: string;
  budgetFile: BudgetFileRead;
  ledger: { entries: LedgerEntry[]; error: string | null };
  now: number;
  /** The request's per-job cap (`maxCostUsd`). */
  requestedCapUsd: number;
  /** Dry-run estimate for this job: a number, `null` = unknown (unpriced model), absent = not checked. */
  estimateUsd?: number | null;
  /** USD already committed to this provider by unsettled batches (not yet in the ledger). Default 0. */
  reservedUsd?: number;
}

export interface DecisionBudgetCheck {
  allowed: boolean;
  /** Refusal text when not allowed, else null. */
  reason: string | null;
  provider: string;
  limits: DecisionBudgetLimits | null;
  spend: DecisionSpend | null;
  /** Dollars this job may spend: min(requested cap, daily remaining, monthly remaining). 0 when refused. */
  capUsd: number;
}

const usd = (n: number): string => `$${n.toFixed(4)}`;

/** Decide whether a metered decision job may start. Pure: every input is passed in. */
export function checkDecisionBudget(input: DecisionBudgetCheckInput): DecisionBudgetCheck {
  const { provider } = input;
  const refuse = (reason: string, limits: DecisionBudgetLimits | null = null, spend: DecisionSpend | null = null): DecisionBudgetCheck => ({
    allowed: false,
    reason,
    provider,
    limits,
    spend,
    capUsd: 0,
  });
  if (!Number.isFinite(input.requestedCapUsd) || input.requestedCapUsd <= 0) {
    return refuse(`${provider} budget: requested cap must be a positive number`);
  }
  if (!input.budgetFile.ok) {
    return refuse(`${provider} budget unknown: ${input.budgetFile.path} could not be read (${input.budgetFile.error}); refusing paid calls`);
  }
  if (input.estimateUsd !== undefined && input.estimateUsd !== null && (!Number.isFinite(input.estimateUsd) || input.estimateUsd < 0)) {
    return refuse(`${provider} budget: estimated cost ${String(input.estimateUsd)} is not a finite non-negative number; refusing paid calls`);
  }
  const resolved = resolveProviderBudget(provider, input.budgetFile.data);
  if (!resolved.ok) return refuse(resolved.reason);
  const { limits, allowUnpricedModels } = resolved.budget;
  if (input.ledger.error !== null) {
    return refuse(`${provider} budget unknown: the spend ledger could not be read (${input.ledger.error}); refusing paid calls`, limits);
  }
  const reserved = input.reservedUsd ?? 0;
  if (!Number.isFinite(reserved) || reserved < 0) {
    return refuse(`${provider} budget: reserved spend ${String(input.reservedUsd)} is not a finite non-negative number; refusing paid calls`, limits);
  }
  const spend = providerSpend(input.ledger.entries, provider, input.now);
  const held = reserved > 0 ? ` (incl. ${usd(reserved)} reserved by batches in flight)` : "";
  const day = spend.usd24h + reserved;
  const month = spend.usdMonth + reserved;
  if (day >= limits.dailyUsd) {
    return refuse(`${provider} budget exceeded: ${usd(day)} in 24h of $${limits.dailyUsd} daily${held}`, limits, spend);
  }
  if (month >= limits.monthlyUsd) {
    return refuse(`${provider} budget exceeded: ${usd(month)} this month of $${limits.monthlyUsd} monthly${held}`, limits, spend);
  }
  const capUsd = Math.min(input.requestedCapUsd, limits.dailyUsd - day, limits.monthlyUsd - month);
  if (input.estimateUsd === null && !allowUnpricedModels) {
    return refuse(
      `${provider}: the model has no known price, so its spend can't be tracked; use a priced model or set "allowUnpricedModels": true in the "${provider}" budget block`,
      limits,
      spend,
    );
  }
  if (typeof input.estimateUsd === "number" && input.estimateUsd > capUsd) {
    return refuse(
      `${provider} budget: estimated ${usd(input.estimateUsd)} exceeds this job's cap ${usd(capUsd)} = min(maxCostUsd $${input.requestedCapUsd}, daily remaining ${usd(limits.dailyUsd - day)}, monthly remaining ${usd(limits.monthlyUsd - month)})${held}`,
      limits,
      spend,
    );
  }
  return { allowed: true, reason: null, provider, limits, spend, capUsd };
}
