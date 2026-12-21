/**
 * The decision engine: route a normalized `DecisionRequest` to one metered
 * decision provider, gate the spend fail-closed, run the items with bounded
 * concurrency, and account for what was billed.
 *
 *   routeDecisionProvider(required, opts)  PURE apart from reading accounts, the budget
 *       file, the spend ledger and the cooldown store (all injectable paths).
 *       Candidates come from the provider registry (`gemini-decisions`,
 *       `openai-decisions`); each must declare every required modality, have a
 *       key, have no active cooldown, and pass `checkDecisionBudget`.
 *       audio / video / pdf items STRICTLY pin to `gemini-decisions`: no other
 *       provider is ever chosen for them, explicitly or by fallback.
 *   runDecisionBatch(request, opts)  route → estimate → budget → run → ledger.
 *
 * Provider choice: `opts.provider` (trusted caller) wins over `request.provider`;
 * `"auto"` (or neither) walks `opts.preference` (the router preference, default
 * gemini then openai). An EXPLICIT provider is never silently replaced: if it
 * is unusable the batch is refused with the reason. Fallback (opt-in,
 * `opts.fallback: true`) applies only when a provider hits a quota / rate-limit
 * wall mid-run: the wall is recorded as a cooldown, and the not-yet-answered
 * items move to the next compatible configured provider (its own default
 * model, its own budget check). Without fallback the batch stops ("circuit").
 *
 * Privacy: the ledger line(s) carry counts, cost, model id and status words
 * only — never prompts, item ids or contents, provider error text, or answers.
 * Cooldown reasons are fixed tokens. The full results go to the caller (and to
 * the barricaded `outputPath`, when asked), never to the ledger.
 *
 * Accounting: one ledger line per provider the batch used (normally one; two
 * when a fallback billed a second provider, so each provider's spend counts
 * against its own budget). A dry run makes zero provider calls and writes a
 * `calls: 0` line. A refused batch (nothing ran) writes no line.
 */
import { realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { accountNameSchema, defaultAccountsConfigPath, loadAccounts, resolveAccount, type AccountsConfig } from "../lib/accounts.ts";
import { activeCooldown, defaultCooldownPath, recordCooldown } from "../lib/cooldown.ts";
import { newJobId } from "../lib/ids.ts";
import { appendLedger, budgetPath as defaultBudgetPath, ledgerPath as defaultLedgerPath, readLedgerChecked, UNKNOWN_COST_CHARGE_USD } from "../lib/ledger.ts";
import { assertNotSensitivePath, realpathOrNearest, resolveContainedPath } from "../lib/path-barricade.ts";
import type { UsageRecord } from "../types.ts";
import { checkDecisionBudget, readBudgetFile, type DecisionBudgetCheck } from "./budget.ts";
import { createGeminiDecisionProvider, GEMINI_DECISIONS_PROVIDER } from "./providers/gemini.ts";
import { createOpenAIDecisionProvider } from "./providers/openai.ts";
import {
  DEFAULT_MAX_COST_USD,
  estimateDecisionRequest,
  MAX_CONCURRENCY,
  missingModalities,
  requiredModalities as requestModalities,
  type DecisionEstimate,
} from "./schema.ts";
import type {
  DecisionItem,
  DecisionItemResult,
  DecisionModalities,
  DecisionProvider,
  DecisionRequest,
  DecisionResponse,
  DecisionSummary,
  DecisionUsage,
} from "./types.ts";

// ── Registry ────────────────────────────────────────────────────────────────

export const OPENAI_DECISIONS_PROVIDER = "openai-decisions";

/** Every registered decision provider, in default preference order. */
export const DECISION_PROVIDER_FACTORIES: Readonly<Record<string, () => DecisionProvider>> = {
  [GEMINI_DECISIONS_PROVIDER]: () => createGeminiDecisionProvider(),
  [OPENAI_DECISIONS_PROVIDER]: () => createOpenAIDecisionProvider(),
};

/** Short override names accepted for `provider`. */
export const DECISION_PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  gemini: GEMINI_DECISIONS_PROVIDER,
  openai: OPENAI_DECISIONS_PROVIDER,
};

export type DecisionProviderOverride = "auto" | "gemini" | "openai";

export const DEFAULT_DECISION_PREFERENCE: readonly string[] = [GEMINI_DECISIONS_PROVIDER, OPENAI_DECISIONS_PROVIDER];

/** Media that only `gemini-decisions` may take, whatever another provider declares. */
export const GEMINI_PINNED_MODALITIES: readonly (keyof DecisionModalities)[] = ["audio", "video", "pdf"];

export const DEFAULT_ENGINE_CONCURRENCY = 4;

/** The ledger `kind` of a decision batch (decision pool: anything but "vision"). */
export const DECISION_LEDGER_KIND = "decision";

/** Instantiate every registered provider. */
export function discoverDecisionProviders(): DecisionProvider[] {
  return Object.values(DECISION_PROVIDER_FACTORIES).map((make) => make());
}

/** Canonical provider name for an override (`gemini`/`openai`/full name); null = unknown. `auto` → "auto". */
export function normalizeDecisionProviderName(name: string): string | null {
  const n = name.trim();
  if (n === "auto") return "auto";
  if (Object.hasOwn(DECISION_PROVIDER_ALIASES, n)) return DECISION_PROVIDER_ALIASES[n] ?? null;
  if (Object.hasOwn(DECISION_PROVIDER_FACTORIES, n)) return n;
  return null;
}

// ── Routing ─────────────────────────────────────────────────────────────────

export type DecisionEngineErrorCode =
  | "unknown_provider"
  | "unsupported_modality"
  | "invalid_model"
  | "disabled"
  | "not_configured"
  | "cooldown"
  | "budget_refused"
  | "no_provider"
  | "invalid_output_path"
  | "invalid_request";

export type DecisionSkipReason = "disabled" | "unsupported_modality" | "invalid_model" | "not_configured" | "cooldown" | "budget_refused" | "excluded";

export interface DecisionRouteSkip {
  provider: string;
  reason: DecisionSkipReason;
  detail: string;
}

export interface DecisionRouteOpts {
  accounts?: AccountsConfig;
  account?: string;
  /** Override: "auto" | "gemini" | "openai" | a full provider name. Absent = auto. */
  provider?: string;
  /** The providers to choose from (default: `discoverDecisionProviders()`). */
  providers?: readonly DecisionProvider[];
  /** Router preference for auto routing (aliases accepted); unlisted providers follow in registry order. */
  preference?: readonly string[];
  /** Providers auto routing must not pick (an explicit override of one is refused). */
  disabled?: readonly string[];
  /** Providers already tried (fallback); never chosen again. */
  exclude?: readonly string[];
  /** Model the caller asked for; a candidate that does not serve it is skipped (auto) or refused (explicit). */
  model?: string;
  /** Per-job USD cap (`maxCostUsd`). Default DEFAULT_MAX_COST_USD. */
  requestedCapUsd?: number;
  /** This job's estimated USD on a candidate (null = unpriced); absent = not checked. */
  estimateFor?: (provider: DecisionProvider, model: string) => number | null | undefined;
  /** USD held on a provider by unsettled batches (not yet in the ledger); counted against its caps. */
  reservedFor?: (provider: string) => number;
  now?: number;
  budgetPath?: string;
  ledgerPath?: string;
  cooldownPath?: string;
}

export type DecisionRouteResult =
  | { ok: true; provider: DecisionProvider; poolKey: string; account?: string; model: string; budget: DecisionBudgetCheck; skipped: DecisionRouteSkip[] }
  | { ok: false; code: DecisionEngineErrorCode; error: string; skipped: DecisionRouteSkip[] };

const SKIP_TO_CODE: Readonly<Record<DecisionSkipReason, DecisionEngineErrorCode>> = {
  disabled: "disabled",
  unsupported_modality: "unsupported_modality",
  invalid_model: "invalid_model",
  not_configured: "not_configured",
  cooldown: "cooldown",
  budget_refused: "budget_refused",
  excluded: "no_provider",
};

function safeConfigured(p: DecisionProvider): boolean {
  try {
    return p.isConfigured();
  } catch {
    return false;
  }
}

/**
 * Pick the provider for a batch needing `required` modalities. Never makes a
 * provider call. Reads the budget file and spend ledger once (fail closed:
 * unreadable → refused) and the cooldown store.
 */
export function routeDecisionProvider(required: DecisionModalities, opts: DecisionRouteOpts = {}): DecisionRouteResult {
  const providers = opts.providers ?? discoverDecisionProviders();
  const byName = new Map(providers.map((p) => [p.name, p]));
  const skipped: DecisionRouteSkip[] = [];
  const override = opts.provider === undefined ? "auto" : normalizeDecisionProviderName(opts.provider);
  if (override === null) {
    return {
      ok: false,
      code: "unknown_provider",
      error: `unknown decision provider "${opts.provider}"; use auto, gemini, openai, or one of: ${[...byName.keys()].join(", ")}`,
      skipped,
    };
  }
  const explicit = override !== "auto";
  const pinned = GEMINI_PINNED_MODALITIES.filter((k) => required[k] === true);
  const disabled = new Set((opts.disabled ?? []).map((n) => normalizeDecisionProviderName(n) ?? n));
  const exclude = new Set((opts.exclude ?? []).map((n) => normalizeDecisionProviderName(n) ?? n));

  let order: string[];
  if (explicit) {
    if (!byName.has(override)) {
      return { ok: false, code: "unknown_provider", error: `decision provider "${override}" is not registered`, skipped };
    }
    order = [override];
  } else {
    const pref = (opts.preference ?? DEFAULT_DECISION_PREFERENCE).map((n) => normalizeDecisionProviderName(n) ?? n);
    order = [...new Set([...pref.filter((n) => byName.has(n)), ...byName.keys()])];
  }

  const now = opts.now ?? Date.now();
  const budgetFile = readBudgetFile(opts.budgetPath);
  const ledger = readLedgerChecked({ path: opts.ledgerPath ?? defaultLedgerPath() });
  const cooldownPath = opts.cooldownPath ?? defaultCooldownPath();
  const cap = opts.requestedCapUsd ?? DEFAULT_MAX_COST_USD;

  let accounts: AccountsConfig;
  try {
    accounts = opts.accounts ?? loadAccounts();
  } catch {
    return { ok: false, code: "not_configured", error: "Cannot read decision accounts configuration", skipped };
  }

  for (const name of order) {
    let p = byName.get(name);
    if (p === undefined) continue;
    const skip = (reason: DecisionSkipReason, detail: string): void => {
      skipped.push({ provider: name, reason, detail });
    };
    if (exclude.has(name)) {
      skip("excluded", `${name} was already tried for this batch`);
      continue;
    }
    if (disabled.has(name)) {
      skip("disabled", `${name} is disabled for decision routing`);
      continue;
    }
    if (pinned.length > 0 && name !== GEMINI_DECISIONS_PROVIDER) {
      skip("unsupported_modality", `${pinned.join(", ")} items are pinned to ${GEMINI_DECISIONS_PROVIDER}`);
      continue;
    }
    const missing = missingModalities(required, p.modalities);
    if (missing.length > 0) {
      skip("unsupported_modality", `${name} does not accept ${missing.join(", ")} parts`);
      continue;
    }
    const model = opts.model ?? p.defaultModel;
    if (!p.models.includes(model)) {
      skip("invalid_model", `${name} does not serve the requested model; supported: ${p.models.join(", ")}`);
      continue;
    }
    let resolved;
    try {
      resolved = resolveAccount(accounts, name, opts.account);
    } catch {
      skip("not_configured", `${name} has no matching account`);
      continue;
    }
    const { poolKey, account, envFile } = resolved;
    if (resolved.kind === "ambient") {
      if (!safeConfigured(p)) {
        skip("not_configured", `${name} has no API key configured`);
        continue;
      }
    } else {
      const bound = envFile !== undefined ? p.withEnvFile?.(envFile) : undefined;
      if (!bound || !safeConfigured(bound)) {
        const error = `${name} account requires a readable, user-owned, non-symlink 0600 env file with its API key`;
        skip("not_configured", error);
        return { ok: false, code: "not_configured", error, skipped };
      }
      p = bound;
    }
    const cd = activeCooldown(poolKey, cooldownPath, now);
    if (cd !== undefined) {
      skip("cooldown", `${name} is cooling down until ${new Date(cd.untilMs).toISOString()} (${cd.reason})`);
      continue;
    }
    const estimate = opts.estimateFor?.(p, model);
    const budget = checkDecisionBudget({
      provider: name,
      budgetFile,
      ledger,
      now,
      requestedCapUsd: cap,
      ...(estimate !== undefined ? { estimateUsd: estimate } : {}),
      ...(opts.reservedFor !== undefined ? { reservedUsd: opts.reservedFor(name) } : {}),
    });
    if (!budget.allowed) {
      skip("budget_refused", budget.reason ?? `${name} budget refused`);
      continue;
    }
    return { ok: true, provider: p, poolKey, ...(account && { account }), model, budget, skipped };
  }

  const reasons = [...new Set(skipped.filter((s) => s.reason !== "excluded").map((s) => s.reason))];
  const only = reasons.length === 1 ? reasons[0] : undefined;
  const code: DecisionEngineErrorCode = only !== undefined ? SKIP_TO_CODE[only] : "no_provider";
  const detail = skipped.map((s) => `${s.provider}: ${s.detail}`).join("; ");
  return {
    ok: false,
    code,
    error: explicit ? `decision provider ${override} refused: ${detail}` : `no decision provider can run this batch: ${detail || "none registered"}`,
    skipped,
  };
}

// ── Batch ───────────────────────────────────────────────────────────────────

export interface DecisionBatchOpts extends Omit<DecisionRouteOpts, "accounts" | "account" | "estimateFor" | "reservedFor" | "requestedCapUsd" | "exclude" | "model" | "now"> {
  accountsConfigPath?: string;
  /** The job cwd: `outputPath` must stay inside it; recorded in the ledger. */
  cwd: string;
  /** Max items in flight. Default min(request.concurrency, DEFAULT_ENGINE_CONCURRENCY), clamped 1..MAX_CONCURRENCY. */
  concurrency?: number;
  /** On a quota / rate-limit wall, move unanswered items to the next compatible provider. Default false. */
  fallback?: boolean;
  /** Write the DecisionResponse JSON here (barricaded: inside `cwd`, never a credential dir). */
  outputPath?: string;
  /** TRUSTED caller opt-in letting `outputPath` leave `cwd` (credential dirs are still refused). */
  allowOutsidePaths?: boolean;
  /** Clock (ms). */
  now?: () => number;
  /** File size lookup for the estimate. */
  sizeOf?: (path: string) => number;
  jobId?: string;
  signal?: AbortSignal;
}

export interface DecisionProviderUsage {
  account?: string;
  provider: string;
  model: string;
  items: number;
  ok: number;
  failed: number;
  usage: DecisionUsage;
}

export type DecisionBatchOutcome =
  | {
      ok: true;
      dryRun: true;
      account?: string;
      provider: string;
      model: string;
      estimate: DecisionEstimate;
      budget: DecisionBudgetCheck;
      skipped: DecisionRouteSkip[];
    }
  | {
      ok: true;
      dryRun: false;
      response: DecisionResponse;
      /** One row per provider that took items (two when a fallback happened). */
      byProvider: DecisionProviderUsage[];
      skipped: DecisionRouteSkip[];
      /** Set when the results file could not be written (the batch itself ran and was billed). */
      outputError?: string;
    }
  | { ok: false; code: DecisionEngineErrorCode; error: string; skipped: DecisionRouteSkip[] };

function clampConcurrency(n: number): number {
  if (!Number.isFinite(n)) return 1;
  return Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(n)));
}

/** Resolve and barricade `outputPath` BEFORE anything is spent. Throws TypeError. */
export function resolveDecisionOutputPath(raw: string, cwd: string, allowOutside = false): string {
  const base = resolve(cwd);
  const resolved = resolveContainedPath("decisions", raw, base, "outputPath");
  const abs = isAbsolute(resolved) ? resolved : resolve(base, resolved);
  if (!allowOutside) {
    const rel = relative(realpathOrNearest(base), realpathOrNearest(abs));
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new TypeError(`decisions: outputPath must be a file inside the job cwd: ${raw}`);
    }
  }
  // Refuse up front what the write would refuse after the spend.
  let parentIsDir = false;
  try {
    parentIsDir = statSync(dirname(abs)).isDirectory();
  } catch {
    parentIsDir = false;
  }
  if (!parentIsDir) throw new TypeError(`decisions: outputPath's directory does not exist: ${raw}`);
  let targetIsDir = false;
  try {
    targetIsDir = statSync(abs).isDirectory();
  } catch {
    targetIsDir = false; // absent: will be created
  }
  if (targetIsDir) throw new TypeError(`decisions: outputPath is a directory: ${raw}`);
  return abs;
}

/** What the artifact write must re-check right before it writes and renames. */
interface ArtifactGuard {
  cwd: string;
  allowOutside: boolean;
  /** Canonical paths the artifact must never replace (the ledger, cooldown store, budget file). */
  forbidden: readonly string[];
}

const canonical = (p: string): string => realpathOrNearest(resolve(p));

/**
 * Resolve the artifact's REAL directory and target now, refusing if the
 * directory (or any symlink on the way to it) has come to resolve outside the
 * job cwd, into a credential dir, or onto a protected state file.
 */
function verifiedArtifactTarget(path: string, guard: ArtifactGuard): { dir: string; target: string } {
  const dir = realpathSync(dirname(path));
  if (!statSync(dir).isDirectory()) throw new Error("outputPath's directory is no longer a directory");
  if (!guard.allowOutside) {
    const rel = relative(realpathSync(resolve(guard.cwd)), dir);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error("outputPath's directory now resolves outside the job cwd");
    }
  }
  const target = join(dir, basename(path));
  assertNotSensitivePath("decisions", target, "outputPath");
  if (guard.forbidden.includes(target) || guard.forbidden.includes(canonical(target))) {
    throw new Error("outputPath resolves to a protected sdd state file");
  }
  return { dir, target };
}

/**
 * Atomic private write: temp file in the verified real directory, then rename
 * (replaces a symlinked leaf, never follows it). Containment is re-verified
 * immediately before the write and again before the rename, so a directory
 * swapped for an outside symlink while the provider ran is refused.
 */
function writeArtifact(path: string, body: unknown, guard: ArtifactGuard): void {
  const first = verifiedArtifactTarget(path, guard);
  const tmp = join(first.dir, `.${process.pid}.${Math.random().toString(36).slice(2, 10)}.decisions.tmp`);
  writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try {
    const again = verifiedArtifactTarget(path, guard);
    if (again.dir !== first.dir || again.target !== first.target) throw new Error("outputPath's directory changed during the write");
    renameSync(tmp, first.target);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

// ── Shared in-flight budget holds ───────────────────────────────────────────

/**
 * One batch's not-yet-ledgered commitment on one provider: the estimate of
 * items it may still send, the estimate of items in flight, and what it has
 * already been billed. Lives from admission until the batch's ledger line is
 * appended, so overlapping batches in this process cannot both admit against
 * the same remaining daily / monthly cap.
 */
interface BudgetHold {
  held: number;
  /** slot → estimated USD still covered by `held`. */
  heldSlots: Map<number, number>;
  inFlight: number;
  inFlightCount: number;
  spent: number;
  /** `settledUsd` of the shared pool when this hold was opened (its ledger read). */
  settledAtOpen: number;
}

interface SharedProviderBudget {
  holds: Set<BudgetHold>;
  /** Spend by holds released (now in the ledger) — invisible to an older ledger read. */
  settledUsd: number;
}

/** Keyed by canonical ledger path + provider name. */
const SHARED_BUDGETS = new Map<string, SharedProviderBudget>();

const budgetKey = (ledgerCanon: string, provider: string): string => `${ledgerCanon}\u0000${provider}`;

/** USD held on `key` by every live batch (estimates queued + in flight + billed, not yet ledgered). */
function outstandingUsd(key: string): number {
  const pool = SHARED_BUDGETS.get(key);
  if (pool === undefined) return 0;
  let n = 0;
  for (const h of pool.holds) n += h.held + h.inFlight + h.spent;
  return n;
}

function openHold(key: string, heldSlots: Map<number, number>): BudgetHold {
  let pool = SHARED_BUDGETS.get(key);
  if (pool === undefined) {
    pool = { holds: new Set(), settledUsd: 0 };
    SHARED_BUDGETS.set(key, pool);
  }
  let held = 0;
  for (const v of heldSlots.values()) held += v;
  const hold: BudgetHold = { held, heldSlots, inFlight: 0, inFlightCount: 0, spent: 0, settledAtOpen: pool.settledUsd };
  pool.holds.add(hold);
  return hold;
}

/** Spend on `key` this hold cannot see in its ledger read: live holds plus holds settled since it opened. */
function sharedUsedUsd(key: string, hold: BudgetHold): number {
  const pool = SHARED_BUDGETS.get(key);
  return outstandingUsd(key) + (pool === undefined ? 0 : pool.settledUsd - hold.settledAtOpen);
}

function releaseHold(key: string, hold: BudgetHold): void {
  const pool = SHARED_BUDGETS.get(key);
  if (pool === undefined || !pool.holds.delete(hold)) return;
  pool.settledUsd += hold.spent;
  if (pool.holds.size === 0) SHARED_BUDGETS.delete(key);
}

/** Ledger-only headroom of an admitted provider: min(daily, monthly) remaining. */
function ledgerHeadroomUsd(b: DecisionBudgetCheck): number {
  if (b.limits === null || b.spend === null) return b.capUsd;
  return Math.min(b.limits.dailyUsd - b.spend.usd24h, b.limits.monthlyUsd - b.spend.usdMonth);
}

/** Float slack so a batch estimated at exactly its cap is not refused item by item. */
const overCap = (amount: number, cap: number): boolean => amount > cap + 1e-9;

const ZERO_USAGE: DecisionUsage = { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };

/** Item usage with an unknown cost charged the fail-closed flat rate per unknown call. */
function chargedUsage(u: DecisionUsage): DecisionUsage {
  if (u.costUsd !== null) return u;
  const unknown = Math.max(1, u.unknownCalls ?? u.calls);
  return { ...u, costUsd: u.calls > 0 ? unknown * UNKNOWN_COST_CHARGE_USD : 0, unknownCalls: u.calls > 0 ? unknown : 0 };
}

function addUsage(a: DecisionUsage, b: DecisionUsage): DecisionUsage {
  const sum = (x: number | null | undefined, y: number | null | undefined): number | null =>
    x === null || x === undefined || y === null || y === undefined ? null : x + y;
  const c = chargedUsage(b);
  const out: DecisionUsage = {
    calls: a.calls + c.calls,
    inputTokens: sum(a.inputTokens, c.inputTokens),
    outputTokens: sum(a.outputTokens, c.outputTokens),
    costUsd: (a.costUsd ?? 0) + (c.costUsd ?? 0),
  };
  const unknownCalls = (a.unknownCalls ?? 0) + (c.unknownCalls ?? 0);
  if (unknownCalls > 0) out.unknownCalls = unknownCalls;
  return out;
}

const isWall = (r: DecisionItemResult): boolean => !r.ok && (r.errorCode === "quota" || r.errorCode === "rate_limit");
const isFatal = (r: DecisionItemResult): boolean => !r.ok && (r.errorCode === "auth" || r.errorCode === "invalid_model");

function fmtUsd(n: number): string {
  return n.toFixed(6);
}

/** The ledger summary: counts, cost, model id and status words only. */
function ledgerSummaryText(
  provider: string,
  fields: Array<[string, string | number | boolean | null | undefined]>,
): string {
  const kv = fields.filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${k}=${String(v)}`);
  return `${provider}: ${kv.join(" ")}`;
}

function toUsageRecord(model: string, u: DecisionUsage, items: number, ok: number, failed: number): UsageRecord {
  return {
    model,
    calls: u.calls,
    items,
    ok,
    failed,
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    costUsd: u.costUsd,
    ...((u.unknownCalls ?? 0) > 0 ? { unknownCalls: u.unknownCalls } : {}),
    costIsEstimate: true,
  };
}

interface ActiveProvider {
  account?: string;
  poolKey: string;
  provider: DecisionProvider;
  model: string;
  /** Ledger-only daily/monthly headroom at admission; shared holds are counted against it per item. */
  limitUsd: number;
  /** slot → estimated USD per item (unknown price → flat charge per call). */
  perItemUsd: Map<number, number>;
  key: string;
  hold: BudgetHold;
}

/** An item and its position in the request: results are mapped by slot, never by the provider-returned id. */
interface Slot {
  slot: number;
  item: DecisionItem;
}

/**
 * Route, gate and run a batch. Never throws for provider / item failures; a
 * refusal comes back as `{ok: false, code, error}` with zero provider calls.
 */
export async function runDecisionBatch(request: DecisionRequest, opts: DecisionBatchOpts): Promise<DecisionBatchOutcome> {
  const clock = opts.now ?? Date.now;
  const started = clock();
  const providers = opts.providers ?? discoverDecisionProviders();
  const required = requestModalities(request);
  const providerChoice = opts.provider ?? request.provider;
  const sizeOf = opts.sizeOf;
  const ledgerFile = opts.ledgerPath ?? defaultLedgerPath();
  const cooldownPath = opts.cooldownPath ?? defaultCooldownPath();

  if (request.items.length === 0 || request.questions.length === 0) {
    return { ok: false, code: "invalid_request", error: "a decision batch needs at least one item and one question", skipped: [] };
  }

  if (request.account !== undefined && !accountNameSchema.safeParse(request.account).success) {
    return { ok: false, code: "invalid_request", error: "invalid account name", skipped: [] };
  }
  const configPath = opts.accountsConfigPath ?? defaultAccountsConfigPath();
  let accounts: AccountsConfig;
  try {
    accounts = loadAccounts(configPath);
  } catch {
    return { ok: false, code: "not_configured", error: "Cannot read decision accounts configuration", skipped: [] };
  }
  const ledgerCanon = canonical(ledgerFile);
  const forbidden = [ledgerCanon, canonical(cooldownPath), canonical(opts.budgetPath ?? defaultBudgetPath())];

  if (opts.outputPath !== undefined) {
    forbidden.push(canonical(configPath));
    for (const entries of Object.values(accounts.accounts)) {
      for (const entry of Object.values(entries)) {
        if (entry.kind === "env_file") forbidden.push(canonical(entry.envFile));
      }
    }
  }

  // Barricade the output path before any routing or spend.
  let outputPath: string | undefined;
  if (opts.outputPath !== undefined) {
    try {
      outputPath = resolveDecisionOutputPath(opts.outputPath, opts.cwd, opts.allowOutsidePaths === true);
      if (forbidden.includes(canonical(outputPath))) {
        throw new TypeError(`decisions: outputPath must not be the spend ledger, cooldown store, budget file or account file: ${opts.outputPath}`);
      }
    } catch (e) {
      return { ok: false, code: "invalid_output_path", error: e instanceof Error ? e.message : String(e), skipped: [] };
    }
  }

  const slots: Slot[] = request.items.map((item, slot) => ({ slot, item }));
  const estimates = new Map<string, DecisionEstimate>();
  const estimateOn = (p: DecisionProvider, model: string, items: readonly DecisionItem[] = request.items): DecisionEstimate => {
    const key = `${p.name}\u0000${model}`;
    const hit = items === request.items ? estimates.get(key) : undefined;
    if (hit !== undefined) return hit;
    const est = estimateDecisionRequest(
      { ...request, items: [...items] },
      { model, pricing: p.pricing, maxQuestionsPerRequest: p.maxQuestionsPerRequest, ...(sizeOf !== undefined ? { sizeOf } : {}) },
    );
    if (items === request.items) estimates.set(key, est);
    return est;
  };

  const routeOpts = (exclude: string[], items: readonly DecisionItem[], model: string | undefined, capUsd: number, provider: string | undefined): DecisionRouteOpts => ({
    providers,
    accounts,
    account: request.account,
    ...(provider !== undefined ? { provider } : {}),
    ...(opts.preference !== undefined ? { preference: opts.preference } : {}),
    ...(opts.disabled !== undefined ? { disabled: opts.disabled } : {}),
    ...(opts.budgetPath !== undefined ? { budgetPath: opts.budgetPath } : {}),
    ledgerPath: ledgerFile,
    cooldownPath,
    exclude,
    ...(model !== undefined ? { model } : {}),
    requestedCapUsd: capUsd,
    estimateFor: (p, m) => estimateOn(p, m, items).costUsd,
    // The ledger was just read, so only live (unledgered) holds are missing from it.
    reservedFor: (name) => outstandingUsd(budgetKey(ledgerCanon, name)),
    now: clock(),
  });

  const first = routeDecisionProvider(required, routeOpts([], request.items, request.model, request.maxCostUsd, providerChoice));
  if (!first.ok) return first;
  const skipped = [...first.skipped];

  const perItemUsdOf = (p: DecisionProvider, model: string, of: readonly Slot[]): Map<number, number> => {
    const est = estimateOn(p, model, of.length === slots.length ? request.items : of.map((s) => s.item));
    const price = Object.hasOwn(p.pricing, model) ? p.pricing[model] : undefined;
    const callsPerItem = Math.ceil(request.questions.length / p.maxQuestionsPerRequest);
    return new Map(
      of.map((s, i) => {
        const tokens = est.perItem[i]?.inputTokens ?? 0;
        return [s.slot, price === undefined ? callsPerItem * UNKNOWN_COST_CHARGE_USD : (tokens * price.inputPerMTokUsd) / 1_000_000];
      }),
    );
  };

  // ── Dry run: validated + estimated, zero provider calls.
  if (request.dryRun) {
    const est = estimateOn(first.provider, first.model);
    appendLedger(
      {
        ts: clock(),
        jobId: opts.jobId ?? newJobId(),
        adapter: first.provider.name,
        account: first.account,
        kind: DECISION_LEDGER_KIND,
        cwd: resolve(opts.cwd),
        state: "done",
        exitCode: null,
        signal: null,
        durationMs: Math.max(0, clock() - started),
        summary: ledgerSummaryText(first.provider.name, [
          ["model", first.model],
          ["dry_run", true],
          ["items", est.items],
          ["est_input_tokens", est.inputTokens],
          ["est_cost_usd", est.costUsd === null ? "unknown" : fmtUsd(est.costUsd)],
          ["problems", est.problems.length],
        ]),
        usage: toUsageRecord(first.model, ZERO_USAGE, est.items, 0, 0),
      },
      ledgerFile,
    );
    const outcome: DecisionBatchOutcome = { ok: true, dryRun: true, ...(first.account && { account: first.account }), provider: first.provider.name, model: first.model, estimate: est, budget: first.budget, skipped };
    if (outputPath !== undefined) {
      writeArtifact(outputPath, outcome, { cwd: opts.cwd, allowOutside: opts.allowOutsidePaths === true, forbidden });
    }
    return outcome;
  }

  // ── Run. The primary's hold is opened in the same synchronous step as its ledger read.
  const holds: Array<{ key: string; hold: BudgetHold }> = [];
  const admit = (route: Extract<DecisionRouteResult, { ok: true }>, of: readonly Slot[]): ActiveProvider => {
    const { provider, model, budget, account, poolKey } = route;
    const perItemUsd = perItemUsdOf(provider, model, of);
    const key = budgetKey(ledgerCanon, provider.name);
    const hold = openHold(key, new Map(perItemUsd));
    holds.push({ key, hold });
    return { provider, model, account, poolKey, limitUsd: ledgerHeadroomUsd(budget), perItemUsd, key, hold };
  };
  const primary = admit(first, slots);
  try {
    return await runAdmitted(primary);
  } finally {
    for (const { key, hold } of holds) releaseHold(key, hold);
  }

  async function runAdmitted(primaryProvider: ActiveProvider): Promise<DecisionBatchOutcome> {
    const concurrency = clampConcurrency(opts.concurrency ?? Math.min(request.concurrency, DEFAULT_ENGINE_CONCURRENCY));
    const fallbackAllowed = opts.fallback === true;
    const tried: string[] = [primaryProvider.provider.name];
    let active: ActiveProvider | null = primaryProvider;
    const providerRows = new Map<string, DecisionProviderUsage>();
    const rowFor = (a: ActiveProvider): DecisionProviderUsage => {
      let row = providerRows.get(a.provider.name);
      if (row === undefined) {
        row = { provider: a.provider.name, ...(a.account && { account: a.account }), model: a.model, items: 0, ok: 0, failed: 0, usage: { ...ZERO_USAGE } };
        providerRows.set(a.provider.name, row);
      }
      return row;
    };
    rowFor(primaryProvider);
    let inFlight = 0;
    /** Estimated USD of every item in flight, across ALL providers (for maxCostUsd). */
    let inFlightUsd = 0;
    const inFlightSlots = new Set<number>();
    let totalSpent = 0;
    let stopped: DecisionSummary["stopped"];
    const results = new Map<number, DecisionItemResult>();
    const queue: Slot[] = [...slots];
    const servedBy = new Map<number, string>();

    const stop = (why: NonNullable<DecisionSummary["stopped"]>): void => {
      if (stopped === undefined) stopped = why;
      active = null;
    };

    const trip = (from: ActiveProvider, r: DecisionItemResult): void => {
      const code = !r.ok && r.errorCode !== undefined ? r.errorCode : "quota";
      const retryAfter = !r.ok ? r.retryAfterMs : undefined;
      // Fixed reason token: the provider's error text never reaches the cooldown store.
      recordCooldown(from.poolKey, `decisions: ${code} wall`, retryAfter, cooldownPath, clock());
      // Nothing more goes to `from`: drop its estimate hold for the unsent items.
      from.hold.held = 0;
      from.hold.heldSlots.clear();
      if (!fallbackAllowed) return stop("circuit");
      // Items still in flight on `from` are not re-estimated here: they are reserved already.
      const remaining = slots.filter((s) => !results.has(s.slot) && !inFlightSlots.has(s.slot));
      const capLeft = request.maxCostUsd - totalSpent - inFlightUsd;
      if (!(capLeft > 0)) return stop("budget");
      const next = routeDecisionProvider(required, routeOpts(tried, remaining.map((s) => s.item), undefined, capLeft, undefined));
      skipped.push(...next.skipped.filter((s) => s.reason !== "excluded"));
      if (!next.ok) return stop("circuit");
      tried.push(next.provider.name);
      active = admit(next, remaining);
    };

    const worker = async (): Promise<void> => {
      for (;;) {
        if (opts.signal?.aborted === true) stop("fatal");
        const current: ActiveProvider | null = active;
        if (current === null) return;
        const next = queue.shift();
        if (next === undefined) return;
        const { slot, item } = next;
        const name = current.provider.name;
        let itemUsd = current.perItemUsd.get(slot);
        if (itemUsd === undefined) {
          // Requeued from a provider that walled after this one was admitted.
          itemUsd = perItemUsdOf(current.provider, current.model, [next]).get(slot) ?? 0;
          current.perItemUsd.set(slot, itemUsd);
        }
        const hold = current.hold;
        // Others' holds count in full (they were admitted beside ours); our own
        // queued estimate only warns them off, so count our billed + in-flight + this item.
        if (
          overCap(sharedUsedUsd(current.key, hold) - hold.held + itemUsd, current.limitUsd) ||
          overCap(totalSpent + inFlightUsd + itemUsd, request.maxCostUsd)
        ) {
          queue.unshift(next);
          // Wait for in-flight items to settle before deciding the budget is exhausted.
          if (inFlight > 0) return;
          stop("budget");
          return;
        }
        const heldUsd = hold.heldSlots.get(slot);
        if (heldUsd !== undefined) {
          hold.heldSlots.delete(slot);
          hold.held = hold.heldSlots.size === 0 ? 0 : Math.max(0, hold.held - heldUsd);
        }
        hold.inFlight += itemUsd;
        hold.inFlightCount += 1;
        inFlightUsd += itemUsd;
        inFlight += 1;
        inFlightSlots.add(slot);
        let r: DecisionItemResult;
        try {
          r = await current.provider.evaluateItem({
            model: current.model,
            questions: request.questions,
            item,
            ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
          });
        } catch {
          r = { id: item.id, ok: false, error: `${name}: provider error`, errorCode: "transient", retryable: true };
        }
        inFlight -= 1;
        inFlightSlots.delete(slot);
        inFlightUsd = inFlight === 0 ? 0 : Math.max(0, inFlightUsd - itemUsd);
        hold.inFlightCount -= 1;
        hold.inFlight = hold.inFlightCount === 0 ? 0 : Math.max(0, hold.inFlight - itemUsd);
        const u: DecisionUsage | undefined = r.usage;
        const row = rowFor(current);
        if (u !== undefined) {
          const charged = chargedUsage(u).costUsd ?? 0;
          row.usage = addUsage(row.usage, u);
          hold.spent += charged;
          totalSpent += charged;
        }
        if (isWall(r)) {
          const stillActive: ActiveProvider | null = active;
          if (stillActive !== null && stillActive.provider.name === name) trip(current, r);
          const now: ActiveProvider | null = active;
          if (now !== null && now.provider.name !== name) {
            queue.unshift(next); // retry on the fallback provider
            continue;
          }
        } else if (isFatal(r) && active !== null && active.provider.name === name) {
          stop("fatal");
        }
        results.set(slot, r);
        servedBy.set(slot, name);
      }
    };

    // A worker that found the next item over the cap while others were in flight
    // exits; once everything has settled (nothing in flight) the next round either
    // fits the item or stops the batch for budget, so this loop always ends.
    while (queue.length > 0 && active !== null) {
      await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));
    }

    const stopReason: DecisionSummary["stopped"] = stopped;
    const stopText =
      stopReason === "budget"
        ? "skipped: the batch's budget cap was reached"
        : stopReason === "circuit"
          ? "skipped: the provider hit a quota or rate-limit wall"
          : stopReason === "fatal"
            ? "skipped: the batch stopped (cancelled or provider unusable)"
            : "skipped";
    const ordered: DecisionItemResult[] = slots.map(
      ({ slot, item }) =>
        results.get(slot) ?? {
          id: item.id,
          ok: false,
          error: stopText,
          skipped: true,
          ...(opts.signal?.aborted === true ? { errorCode: "cancelled" as const } : {}),
        },
    );
    for (const { slot } of slots) {
      const by = servedBy.get(slot);
      const r = results.get(slot);
      if (by === undefined || r === undefined) continue;
      const row = providerRows.get(by);
      if (row === undefined) continue;
      row.items += 1;
      if (r.ok) row.ok += 1;
      else row.failed += 1;
    }

    const summary: DecisionSummary = {
      items: ordered.length,
      ok: ordered.filter((r) => r.ok).length,
      failed: ordered.filter((r) => !r.ok && r.skipped !== true).length,
      skipped: ordered.filter((r) => !r.ok && r.skipped === true).length,
      ...(stopReason !== undefined ? { stopped: stopReason } : {}),
    };
    const byProvider = [...providerRows.values()];
    const usage = byProvider.reduce<DecisionUsage>((acc, row) => addUsage(acc, row.usage), { ...ZERO_USAGE });
    const response: DecisionResponse = {
      provider: primaryProvider.provider.name,
      ...(primaryProvider.account && { account: primaryProvider.account }),
      model: primaryProvider.model,
      calibration: "native",
      results: ordered,
      summary,
      usage,
    };

    let outputError: string | undefined;
    try {
      if (outputPath !== undefined) {
        try {
          response.artifactPath = outputPath;
          writeArtifact(outputPath, { ...response, byProvider }, { cwd: opts.cwd, allowOutside: opts.allowOutsidePaths === true, forbidden });
        } catch (e) {
          delete response.artifactPath;
          outputError = `could not write ${outputPath}: ${e instanceof Error ? e.message : String(e)}`;
        }
      }
    } finally {
      const jobId = opts.jobId ?? newJobId();
      const ts = clock();
      const primaryName = primaryProvider.provider.name;
      const fellBack = byProvider.length > 1 ? byProvider[byProvider.length - 1]?.provider : undefined;
      for (const row of byProvider) {
        if (row.provider !== primaryName && row.usage.calls === 0 && row.items === 0) continue;
        const rowSkipped = row.provider === primaryName ? summary.skipped : 0;
        appendLedger(
          {
            ts,
            jobId,
            adapter: row.provider,
            account: row.account,
            kind: DECISION_LEDGER_KIND,
            cwd: resolve(opts.cwd),
            state: summary.failed === 0 && summary.skipped === 0 ? "done" : "failed",
            exitCode: null,
            signal: null,
            durationMs: Math.max(0, ts - started),
            summary: ledgerSummaryText(row.provider, [
              ["model", row.model],
              ["items", row.items],
              ["ok", row.ok],
              ["failed", row.failed],
              ["skipped", rowSkipped],
              ["calls", row.usage.calls],
              ["input_tokens", row.usage.inputTokens],
              ["output_tokens", row.usage.outputTokens],
              ["cost_usd", fmtUsd(row.usage.costUsd ?? 0)],
              ["unknown_calls", row.usage.unknownCalls],
              ["stopped", stopReason],
              ["fallback", row.provider === primaryName ? fellBack : undefined],
            ]),
            usage: toUsageRecord(row.model, row.usage, row.items, row.ok, row.failed),
          },
          ledgerFile,
        );
      }
    }

    return { ok: true, dryRun: false, response, byProvider, skipped, ...(outputError !== undefined ? { outputError } : {}) };
  }
}
