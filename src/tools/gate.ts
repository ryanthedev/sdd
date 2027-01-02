import { isAuthFailure } from "../lib/error-classify.ts";
/**
 * gate — centralized credit-pool gate and adapter router.
 *
 * Checks live/cached quota limits (Claude, Codex), active cooldowns (AGY,
 * rate-limited harnesses), Gemini spend budgets, binary presence, and router
 * pacing rules (`~/.config/sdd/router.json`) to answer either:
 *   1. "Can I run `<adapter>`, or should I shift to a healthier pool?"
 *   2. "Which adapter has the best headroom for a `spec` / `code` / `review` job?"
 *
 * The structured JSON shape `{ allow, decision, adapter, recommendedAdapter?,
 * reason, ... }` is directly compatible with external control planes such as
 * Omni Floor's `QuotaPort`.
 */
import { loadOptionalAccounts, routingAccounts, type ResolvedAccount } from "../lib/accounts.ts";
import { discoverPlugins, pluginDefaults } from "../lib/plugins.ts";
import { z } from "zod";

import type { UsageSnapshot, UsageWindow } from "../types.ts";
import { assessSpend } from "../lib/spend-guard.ts";
import { resolveWorkUnit, type Adapter } from "../adapters/types.ts";
import { activeCooldown, type CooldownEntry } from "../lib/cooldown.ts";
import {
  type AdapterObservation,
  appendQuotaSample,
  appendRouteSelection,
  evaluateGate,
  type GateDecision,
  loadRouterConfig,
  type RouterConfig,
  readPacingSamples,
  readRecentAdapterCounts,
} from "../lib/credit-policy.ts";
import { defaultRouterConfigPath } from "../lib/credit-policy.ts";
import { readOnlyProfileError } from "../lib/read-only-removed.ts";
import { applyExcludeFilter, getTaskProfile } from "../lib/task-profiles.ts";
import { loadBudget, readLedgerStrict, spendSince, summarizeSpend } from "../lib/ledger.ts";
import { readAdapterLimits, readCachedAdapterLimits } from "../lib/limits.ts";
import { listAdapters, type Runtime } from "./runtime.ts";
import { ok, type ToolModule } from "./shared.ts";

export const name = "gate";
export const title = "Check quota pacing and select the best adapter for a job";
export const description =
  "Evaluate credit-pool health across Claude, Codex, AGY, and metered adapters (live quota windows, " +
  "rolling 24h pacing, active cooldowns, spend caps, and binary presence). Pass `adapter` to gate a specific " +
  "harness (returning allow/STOP and an optional shift recommendation), or omit `adapter` (or pass \"auto\") " +
  "with optional `task` (default|review|code|spec) to pick the best healthy prepaid adapter.";

export const inputShape = {
  account: z.string().min(1).optional(),
  adapter: z
    .string()
    .min(1)
    .optional()
    .describe('Preferred adapter to gate (e.g. "claude", "codex", "agy"), or omit / "auto" to route automatically.'),
  task: z
    .enum(["default", "review", "code", "spec"])
    .optional()
    .describe('Backward-compatible alias for `profile` (default|review|code|spec). Default "default".'),
  profile: z
    .string()
    .min(1)
    .optional()
    .describe('Task profile name (built-in: default, fast, spec, code, review, deep, vision, image, visual, audio, video, transcribe; or router.json `profiles`). Wins over `task`. Unknown names are refused.'),
  exclude: z
    .array(z.string().min(1))
    .optional()
    .describe('Targets to exclude from routing: adapter name, "adapter:model", or full target key.'),
  panel: z
    .number()
    .int()
    .min(1)
    .max(10)
    .optional()
    .describe("Also return the top-N distinct healthy targets as `panel` (for multi-reviewer panels)."),
  model: z
    .string()
    .min(1)
    .optional()
    .describe('Optional target model (e.g. "fable" to enforce Claude Fable pacing limits or a Codex model bucket).'),
  kind: z
    .string()
    .min(1)
    .optional()
    .describe('Optional capability kind (e.g. "vision" to enforce Gemini vision budget pool instead of decision pool).'),
  candidates: z
    .array(z.string().min(1))
    .optional()
    .describe("Optional explicit candidate adapter list to consider instead of the configured task routeOrder."),
  allowMetered: z
    .boolean()
    .optional()
    .describe("Allow automatic routing/shifting into metered API-key adapters (e.g. gemini, grok). Default false (prepaid first)."),
  refresh: z
    .boolean()
    .optional()
    .describe("Bypass the 60s limits cache and force live quota reads. Default false."),
};

export type GateInput = z.output<z.ZodObject<typeof inputShape>>;

export interface QuotaReader {
  getQuotaPoolState(adapter: string, signal?: AbortSignal): Promise<import("../daemon/types.ts").QuotaProbeRecord>;
}

export async function localDaemon(rt: Runtime): Promise<QuotaReader | undefined> {
  if (!rt.quotaSamplesPath) return undefined;
  const { quotaReader } = await import("../daemon/local-state.ts");
  return quotaReader(rt.quotaSamplesPath);
}

export async function warmSnapshot(
  client: QuotaReader,
  { adapter, account, poolKey }: ResolvedAccount,
  onAuthFailure?: () => void,
): Promise<{ snapshot: UsageSnapshot; daemonCooldown: CooldownEntry | null } | null> {
  const controller = new AbortController();
  // Bound even injected clients that ignore cancellation. The read doubles as the health probe.
  const timer = setTimeout(() => controller.abort(), 200);
  try {
    const state = await Promise.race([
      client.getQuotaPoolState(poolKey, controller.signal),
      new Promise<null>((resolve) => controller.signal.addEventListener("abort", () => resolve(null), { once: true })),
    ]);
    const pool = state?.snapshot;
    if (state?.adapter === poolKey && state.lastRefreshedAt !== null &&
        isAuthFailure(state.limitsError || pool?.error || "")) {
      const age = Date.now() - state.lastRefreshedAt;
      if (age >= 0 && age <= state.pollIntervalMs) onAuthFailure?.();
      return null;
    }
    if (!pool || state.adapter !== poolKey || (pool.adapter !== poolKey && pool.adapter !== adapter) || state.limitsError || pool.error ||
        !pool.windows.length || !pool.windows.every((w) => typeof w.name === "string" &&
          Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100)) {
      return null;
    }
    if (!Number.isFinite(state.pollIntervalMs) || state.pollIntervalMs <= 0) return null;
    const age = Date.now() - pool.probedAtMs;
    if (!Number.isFinite(age) || age < 0 || age > state.pollIntervalMs) return null;
    const snapshot: UsageSnapshot = {
      adapter,
      ...(account && { account }),
      fetchedAt: pool.probedAtMs,
      plan: pool.gate?.plan ?? null,
      spendControlReached: pool.gate?.spendControlReached ?? null,
      limitReached: pool.limitReached,
      windows: pool.windows.map((w, i) => {
        const window: UsageWindow = {
          name: w.name,
          usedPercent: w.usedPercent,
          resetsAt: w.resetsAtMs === null ? null : Math.floor(w.resetsAtMs / 1000),
          windowMinutes: pool.gate?.windowMinutes[i] ?? null,
        };
        const bucketId = pool.gate?.bucketIds?.[i];
        if (typeof bucketId === "string") window.bucketId = bucketId;
        const slot = pool.gate?.slots?.[i];
        if (slot === "primary" || slot === "secondary") window.slot = slot;
        return window;
      }),
      credits: null,
      individualLimit: null,
      resetCredits: null,
    };
    // Carried only when the journal holds a well-formed assertion; anything else stays "not asserted".
    const absent = pool.gate?.confirmedAbsent;
    if (Array.isArray(absent) && absent.every((name) => typeof name === "string")) snapshot.confirmedAbsent = [...absent];
    // The snapshot may retain a cleared cooldown or a model-specific window reset.
    return { snapshot, daemonCooldown: state.cooldown };
  } catch {
    // An unavailable or unreadable pool is a cache miss.
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function gateContext(rt: Runtime, plugins = discoverPlugins(rt.pluginDirs)) {
  return {
    config: loadRouterConfig(rt.routerConfigPath, pluginDefaults(plugins)),
    all: listAdapters(rt, plugins.adapters),
  };
}

/** Options for {@link observePools}. */
export interface ObservePoolsOptions {
  /** Epoch ms the probes started (cooldowns active at this instant skip the probe). */
  probeStartMs?: number;
  daemon?: QuotaReader;
  /** Never spawn live quota probes — use in-memory cache + disk cooldowns/ledger only. */
  cachedOnly?: boolean;
  refresh?: boolean;
  kind?: string;
  /** Limits reader seam (tests); defaults to the shared cached reader. */
  readLimits?: typeof readAdapterLimits;
  /** Binary lookup seam (tests); defaults to `Bun.which`. */
  which?: (bin: string) => string | null;
}

/**
 * Probe every pool and build the `AdapterObservation`s the pure evaluator
 * judges. The gate and `sdd account status` both read quota through this one
 * function, so they can never disagree about a pool's state.
 */
export async function observePools(
  rt: Runtime,
  pools: readonly ResolvedAccount[],
  byName: ReadonlyMap<string, Adapter>,
  config: RouterConfig,
  opts: ObservePoolsOptions = {},
): Promise<{ observations: AdapterObservation[]; evalNowMs: number }> {
  const probeStartMs = opts.probeStartMs ?? Date.now();
  const daemon = opts.daemon;
  const budget = loadBudget(rt.budgetPath);
  const disabledSet = new Set(config.disabled);

  // Phase 1: run live (or cached-only) limits probes in parallel.
  const probed = await Promise.all(
    pools.map(async (pool) => {
      const adapterName = pool.adapter;
      const adapter = byName.get(adapterName)!;
      const bin = adapter.binary ?? adapter.name;
      const binaryPresent = (opts.which ?? Bun.which)(bin) !== null;
      const preCooldown = activeCooldown(pool.poolKey, rt.cooldownPath, probeStartMs);

      let snapshot = null;
      let limitsError: string | undefined;
      if (
        binaryPresent &&
        !disabledSet.has(adapterName) &&
        !(preCooldown && preCooldown.untilMs > probeStartMs) &&
        adapter.readLimits &&
        adapter.parseLimits
      ) {
        if (daemon) {
          const warm = await warmSnapshot(daemon, pool, () => { limitsError = "auth_required"; });
          if (limitsError) return { pool, adapterName, adapter, binaryPresent, snapshot, limitsError, daemonCooldown: null };
          if (warm) {
            if (!opts.cachedOnly) appendQuotaSample(warm.snapshot, rt.quotaSamplesPath, pool.poolKey);
            return { pool, adapterName, adapter, binaryPresent, ...warm, limitsError };
          }
        }
        const lim = opts.cachedOnly
          ? readCachedAdapterLimits(adapter, pool)
          : await (opts.readLimits ?? readAdapterLimits)(adapter, { ...pool, refresh: opts.refresh === true });
        if (lim) {
          if (lim.ok) {
            snapshot = lim.snapshot;
            if (!opts.cachedOnly) appendQuotaSample(lim.snapshot, rt.quotaSamplesPath, pool.poolKey);
          } else {
            limitsError = lim.error;
          }
        }
      }

      return { pool, adapterName, adapter, binaryPresent, snapshot, limitsError, daemonCooldown: null };
    }),
  );

  // Phase 2: capture evaluation timestamp AFTER probes complete and re-read cooldowns/samples
  // so newly probed snapshots are never treated as future-dated and concurrent cooldowns are seen.
  const evalNowMs = Date.now();
  const observations: AdapterObservation[] = probed.map(({ pool, adapterName, adapter, binaryPresent, snapshot, limitsError, daemonCooldown }) => {
    const local = activeCooldown(pool.poolKey, rt.cooldownPath, evalNowMs);
    const cooldown = daemonCooldown && daemonCooldown.untilMs > (local?.untilMs ?? evalNowMs)
      ? daemonCooldown
      : local;
    const unit = resolveWorkUnit(adapter, opts.kind);
    const admission = "error" in unit ? null : assessSpend(rt, unit, undefined, {}).budget;
    const hasSpendBudget = admission !== null || Object.hasOwn(budget, adapterName);
    const ledger = hasSpendBudget
      ? readLedgerStrict({ path: rt.ledgerPath, adapter: adapterName, since: spendSince(evalNowMs) })
      : { error: null, entries: [] };
    const spendUnavailable = hasSpendBudget && ledger.error !== null ? ledger.error : undefined;
    const spend =
      hasSpendBudget && ledger.error === null
        ? summarizeSpend(ledger.entries, {
            now: evalNowMs,
            adapter: adapterName,
            budget,
            pool: budget[adapterName]?.vision ? "decision" : undefined,
          })
        : null;
    const visionSpend =
      budget[adapterName]?.vision && ledger.error === null
        ? summarizeSpend(ledger.entries, { now: evalNowMs, adapter: adapterName, budget, pool: "vision" })
        : null;
    const apiKeyBilling =
      adapterName === "claude" && Boolean(process.env.ANTHROPIC_API_KEY) && snapshot?.plan !== "subscription";

    return {
      adapter: adapterName,
      ...(pool.account && { account: pool.account, poolKey: pool.poolKey, explicitOnly: pool.explicitOnly, priority: pool.priority }),
      ...(pool.planTier !== undefined && { planTier: pool.planTier }),
      ...(pool.capacity !== undefined && { capacity: pool.capacity }),
      ...(pool.reservePct !== undefined && { reservePct: pool.reservePct }),
      binaryPresent,
      snapshot,
      limitsError,
      cooldown,
      spend,
      visionSpend,
      spendUnavailable,
      budgetRefusal: admission?.reason ?? undefined,
      apiKeyBilling,
    };
  });

  return { observations, evalNowMs };
}

export async function runGate(
  rt: Runtime,
  args: Omit<GateInput, "panel"> & {
    /** Internal callers can request all distinct healthy adapters. */
    panel?: number | true;
    /** Never spawn live quota probes — use in-memory cache + disk cooldowns/ledger only (0ms, for dispatch). */
    cachedOnly?: boolean;
    warmDaemon?: boolean;
    /** Pool keys, including bare ambient pools that share an adapter with named accounts. */
    excludePools?: readonly string[];
    daemonClient?: QuotaReader;
    filterAdapter?: (adapter: Adapter) => boolean;
    /** Record the selected route in route-history.jsonl. Only programmatic callers set this; the MCP tool never does. */
    commit?: boolean;
  } & Pick<ObservePoolsOptions, "readLimits" | "which"> = {},
  { config, all } = gateContext(rt),
): Promise<GateDecision> {
  const probeStartMs = Date.now();
  const explicitProfile = args.profile ?? args.task;
  const profileName = explicitProfile ?? "default";
  const selectsProfile = explicitProfile !== undefined || !args.adapter || args.adapter === "auto";
  if (selectsProfile && config.obsoleteReadOnlyProfiles?.has(profileName)) {
    const cfgPath = config.configPath ?? rt.routerConfigPath ?? defaultRouterConfigPath();
    const task = profileName === "review" || profileName === "code" || profileName === "spec" ? profileName : "default";
    return {
      allow: false,
      decision: "STOP",
      policyRefusal: true,
      adapter: args.adapter ?? "auto",
      profile: profileName,
      task,
      tier: "prepaid",
      reason: readOnlyProfileError(profileName, cfgPath),
      headroomPct: null,
      candidates: [],
    };
  }
  const byName = new Map(all.map((a) => [a.name, a]));

  const profile = getTaskProfile(config.profiles, profileName);
  const defaultOrder = profile ? applyExcludeFilter(profile.targets, args.exclude).map((t) => t.adapter) : [];
  const candidateNames = new Set<string>(
    args.candidates && args.candidates.length > 0 ? args.candidates : defaultOrder,
  );
  if (args.adapter && args.adapter !== "auto") {
    candidateNames.add(args.adapter);
  }

  const discoveredNames = [...candidateNames].filter((n) => {
    const found = byName.get(n);
    if (!found) return false; // Undiscovered adapters are omitted so evaluateGate reports "not discovered"
    if (!args.filterAdapter) return true;
    return n === args.adapter || args.filterAdapter(found);
  });

  const accounts = loadOptionalAccounts(rt.accountsConfigPath);
  // A cached dispatch may read the local SQLite snapshot without doing I/O
  // over the network or spawning a probe.
  const cacheOnly = args.cachedOnly && !args.warmDaemon;
  const daemon = args.refresh ? undefined : cacheOnly
    ? await localDaemon(rt)
    : args.daemonClient ?? await localDaemon(rt);
  const pools = discoveredNames.flatMap(name => routingAccounts(accounts, name))
    .filter(pool => !args.excludePools?.includes(pool.poolKey) && !args.exclude?.includes(pool.poolKey));
  const { observations, evalNowMs } = await observePools(rt, pools, byName, config, {
    probeStartMs, daemon, cachedOnly: args.cachedOnly, refresh: args.refresh, kind: args.kind,
    readLimits: args.readLimits, which: args.which,
  });

  // Only Claude pacing uses historical windows. Include the last point
  // before the boundary for each window so straddling rises still count.
  const keys = pools.filter(pool => pool.adapter === "claude").map(pool => pool.poolKey);
  const samples = readPacingSamples(rt.quotaSamplesPath, keys, Math.floor(evalNowMs / 1000) - config.pacing.windowSeconds);
  const recentCounts = readRecentAdapterCounts(rt.routeHistoryPath, config.pacing.windowSeconds, evalNowMs);
  const decision = evaluateGate({
    preferredAdapter: args.adapter,
    account: args.account,
    profile: profileName,
    exclude: args.exclude,
    panel: args.panel === true ? observations.length : args.panel,
    recentCounts,
    model: args.model,
    kind: args.kind,
    observations,
    samples,
    config,
    allowMetered: args.allowMetered,
    nowMs: evalNowMs,
  });
  if (args.commit === true && decision.allow) {
    const chosen = decision.recommendedAdapter ?? decision.adapter;
    const target = decision.target && decision.target.adapter === chosen ? decision.target : { adapter: chosen };
    appendRouteSelection({ profile: decision.profile ?? profileName, target }, rt.routeHistoryPath, evalNowMs);
  }
  return decision;
}

export function formatGateDecision(d: GateDecision): string {
  const label = (adapter: string, account?: string) => account ? adapter + "@" + account : adapter;
  const shiftNote =
    d.recommendedAdapter && (d.recommendedAdapter !== d.adapter || d.recommendedAccount !== d.account)
      ? ` -> recommend ${label(d.recommendedAdapter, d.recommendedAccount)}`
      : "";
  const head = `${label(d.adapter, d.account)}: ${d.decision}${shiftNote} (${d.reason})`;
  const meta: string[] = [];
  if (d.profile) meta.push(`profile ${d.profile}`);
  if (d.target) {
    const t = d.target;
    meta.push(`target ${label(t.adapter, t.account)}${t.model ? `:${t.model}` : ""}${t.effort ? ` effort ${t.effort}` : ""}${t.kind ? ` kind ${t.kind}` : ""}`);
  }
  if (typeof d.effectiveWeight === "number") {
    const pct = (x: number | undefined) => (typeof x === "number" ? `${Math.round(x * 100)}%` : "?");
    meta.push(`weight ${d.effectiveWeight} (target ${pct(d.targetShare)}, actual ${pct(d.actualShare)})`);
  }
  if (d.accountNote) meta.push(`accounts ${d.accountNote}`);
  else if (d.accountStrategy) meta.push(`accounts ${d.accountStrategy}`);
  if (d.panel) meta.push(`panel ${d.panel.map((p) => label(p.adapter, p.account) + (p.model ? ":" + p.model : "")).join(", ")}`);
  const metaLine = meta.length > 0 ? [`  ${meta.join(" · ")}`] : [];
  const rows = d.candidates.map((c) => {
    const hr = c.headroomPct !== null ? `${c.headroomPct}% headroom` : "unmeasured";
    const unit = typeof c.usableUnits === "number" ? `, ${c.usableUnits.toFixed(2)}u usable` : "";
    const burst = typeof c.used24hPct === "number" ? `, 24h +${c.used24hPct}%` : "";
    // Lowercase candidate status so a naive text regex for overall "STOP" never trips on another candidate row.
    const statusLabel = c.status.toLowerCase();
    return `  ${label(c.adapter, c.account)} [${c.tier}] ${statusLabel} (${hr}${unit}${burst}) — ${c.reason}`;
  });
  return [head, ...metaLine, ...rows].join("\n");
}

export function createGateTool(rt: Runtime): ToolModule<typeof inputShape> {
  return {
    name,
    title,
    description,
    inputShape,
    handler: async (args: GateInput) => {
      // Read-only: the MCP tool never commits a route selection.
      const decision = await runGate(rt, { ...args, commit: false });
      return ok(formatGateDecision(decision), { ...decision });
    },
  };
}
