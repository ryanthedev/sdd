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
import { z } from "zod";
import type { Adapter } from "../adapters/types.ts";
import { activeCooldown } from "../lib/cooldown.ts";
import {
  type AdapterObservation,
  appendQuotaSample,
  evaluateGate,
  type GateDecision,
  loadRouterConfig,
  readQuotaSamples,
  type TaskKind,
} from "../lib/credit-policy.ts";
import { loadBudget, readLedgerChecked, summarizeSpend } from "../lib/ledger.ts";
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
  adapter: z
    .string()
    .min(1)
    .optional()
    .describe('Preferred adapter to gate (e.g. "claude", "codex", "agy"), or omit / "auto" to route automatically.'),
  task: z
    .enum(["default", "review", "code", "spec"])
    .optional()
    .describe('Task profile used for default route ordering when selecting or shifting adapters. Default "default".'),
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

export async function runGate(
  rt: Runtime,
  args: GateInput & {
    /** Never spawn live quota probes — use in-memory cache + disk cooldowns/ledger only (0ms, for dispatch). */
    cachedOnly?: boolean;
    filterAdapter?: (adapter: Adapter) => boolean;
  } = {},
): Promise<GateDecision> {
  const probeStartMs = Date.now();
  const task: TaskKind = args.task ?? "default";
  const config = loadRouterConfig(rt.routerConfigPath);
  const all = listAdapters(rt);
  const byName = new Map(all.map((a) => [a.name, a]));

  const defaultOrder = config.routeOrder[task] ?? config.routeOrder.default;
  const candidateNames = new Set<string>(
    args.candidates && args.candidates.length > 0 ? args.candidates : defaultOrder,
  );
  if (args.adapter && args.adapter !== "auto") {
    candidateNames.add(args.adapter);
  }

  const budget = loadBudget(rt.budgetPath);
  const ledger = readLedgerChecked({ path: rt.ledgerPath });
  const disabledSet = new Set(config.disabled);

  const discoveredNames = [...candidateNames].filter((n) => {
    const found = byName.get(n);
    if (!found) return false; // Undiscovered adapters are omitted so evaluateGate reports "not discovered"
    if (!args.filterAdapter) return true;
    return n === args.adapter || args.filterAdapter(found);
  });

  // Phase 1: run live (or cached-only) limits probes in parallel.
  const probed = await Promise.all(
    discoveredNames.map(async (adapterName) => {
      const adapter = byName.get(adapterName)!;
      const bin = adapter.binary ?? adapter.name;
      const binaryPresent = Bun.which(bin) !== null;
      const preCooldown = activeCooldown(adapterName, rt.cooldownPath, probeStartMs);

      let snapshot = null;
      let limitsError: string | undefined;
      if (
        binaryPresent &&
        !disabledSet.has(adapterName) &&
        !(preCooldown && preCooldown.untilMs > probeStartMs) &&
        adapter.readLimits &&
        adapter.parseLimits
      ) {
        const lim = args.cachedOnly
          ? readCachedAdapterLimits(adapter)
          : await readAdapterLimits(adapter, { refresh: args.refresh === true });
        if (lim) {
          if (lim.ok) {
            snapshot = lim.snapshot;
            if (!args.cachedOnly) appendQuotaSample(lim.snapshot, rt.quotaSamplesPath);
          } else {
            limitsError = lim.error;
          }
        }
      }

      return { adapterName, adapter, binaryPresent, snapshot, limitsError };
    }),
  );

  // Phase 2: capture evaluation timestamp AFTER probes complete and re-read cooldowns/samples
  // so newly probed snapshots are never treated as future-dated and concurrent cooldowns are seen.
  const evalNowMs = Date.now();
  const observations: AdapterObservation[] = probed.map(({ adapterName, adapter, binaryPresent, snapshot, limitsError }) => {
    const cooldown = activeCooldown(adapterName, rt.cooldownPath, evalNowMs);
    const hasSpendBudget =
      budget[adapterName] !== undefined ||
      Object.values(adapter.capabilities).some((c) => typeof c.parseUsage === "function");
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
      binaryPresent,
      snapshot,
      limitsError,
      cooldown,
      spend,
      visionSpend,
      spendUnavailable,
      apiKeyBilling,
    };
  });

  const samples = readQuotaSamples(rt.quotaSamplesPath);
  return evaluateGate({
    preferredAdapter: args.adapter,
    task,
    model: args.model,
    kind: args.kind,
    observations,
    samples,
    config,
    allowMetered: args.allowMetered,
    nowMs: evalNowMs,
  });
}

export function formatGateDecision(d: GateDecision): string {
  const shiftNote =
    d.recommendedAdapter && d.recommendedAdapter !== d.adapter
      ? ` -> recommend ${d.recommendedAdapter}`
      : "";
  const head = `${d.adapter}: ${d.decision}${shiftNote} (${d.reason})`;
  const rows = d.candidates.map((c) => {
    const hr = c.headroomPct !== null ? `${c.headroomPct}% headroom` : "unmeasured";
    const burst = typeof c.used24hPct === "number" ? `, 24h +${c.used24hPct}%` : "";
    // Lowercase candidate status so a naive text regex for overall "STOP" never trips on another candidate row.
    const statusLabel = c.status.toLowerCase();
    return `  ${c.adapter} [${c.tier}] ${statusLabel} (${hr}${burst}) — ${c.reason}`;
  });
  return [head, ...rows].join("\n");
}

export function createGateTool(rt: Runtime): ToolModule<typeof inputShape> {
  return {
    name,
    title,
    description,
    inputShape,
    handler: async (args: GateInput) => {
      const decision = await runGate(rt, args);
      return ok(formatGateDecision(decision), decision as unknown as Record<string, unknown>);
    },
  };
}
