/**
 * dispatch — spawn a work unit on a named adapter. Thin wrapper: all spawn/
 * lifecycle logic lives in JobStore (Phase 2); this handler only resolves the
 * adapter name, shapes DispatchOpts, and translates JobStore's thrown errors
 * (unknown-adapter is caught earlier here; bad cwd, a malformed adapter argv,
 * etc. are caught from the JobStore call) into a clean MCP result.
 */
import { discoverPlugins, pluginDefaults } from "../lib/plugins.ts";
import { assessSpend, BudgetRefused } from "../lib/spend-guard.ts";
import { dispatchParams } from "./params.ts";
import { z } from "zod";
import { validateDispatchParams } from "../lib/json-schema.ts";
import { missingModalities, requestedModalities, type MediaModality } from "../lib/modalities.ts";
import {
  containsReadOnlyKey,
  READ_ONLY_REMOVED_CODE,
  READ_ONLY_REMOVED_MESSAGE,
  ReadOnlyRemovedError,
  readOnlyProfileError,
} from "../lib/read-only-removed.ts";
import { applyReviewInstruction, isReviewInstructionProfile } from "../lib/review-contract.ts";
import { InvalidParamsError, type DispatchOpts } from "../types.ts";
import { DEFAULT_KIND, resolveWorkUnit, type Adapter, type WorkUnit } from "../adapters/types.ts";
import { IdempotencyConflictError } from "../lib/jobs.ts";
import { loadOptionalAccounts, routingAccounts } from "../lib/accounts.ts";
import { accountRankingFor, appendRouteSelection, defaultRouterConfigPath, loadRouterConfig, rankAccountEvaluations, tierRankOf } from "../lib/credit-policy.ts";
import {
  agyModelPinsEffort,
  applyExcludeFilter,
  getTaskProfile,
  resolveTargetOptions,
  targetKey,
  type ProfileTarget,
  type ResolvedTargetOptions,
  type TaskProfile,
} from "../lib/task-profiles.ts";
import { runGate } from "./gate.ts";
import { WakeError } from "../lib/wake.ts";
import { jobBackendOf } from "./job-backend.ts";
import { findAdapter, listAdapters, type Runtime } from "./runtime.ts";
import { err, friendlyMessage, ok, type ToolModule } from "./shared.ts";

export const name = "dispatch";
export const title = "Dispatch a work unit to an adapter";
export const description =
  "Spawn a scoped work-unit prompt on a named adapter (see list_adapters for available names) as a child " +
  "process in the given cwd. Returns immediately with a jobId — dispatch never blocks; poll with status/result " +
  "or block with wait. Every dispatch runs immediately and concurrently: an agent harness may edit the tree it " +
  "is given, so deciding which jobs can safely share a cwd — and serializing the ones that can't — is YOUR job.";

export const inputShape = {
  wakeOrigin: z.boolean().optional().describe("Start a paid Omni turn in the verified native origin when this daemon job ends."),
  account: z.string().min(1).optional(),
  adapter: z
    .string()
    .min(1)
    .describe('Adapter name as reported by list_adapters (e.g. "codex"), or "auto" to pick the healthiest prepaid adapter via the credit router.'),
  dryRun: z.boolean().optional().describe("Preview the estimate and budget without reserving funds or starting a job."),
  maxCostUsd: z.number().finite().positive().optional().describe("Maximum estimated USD for a budgeted job."),
  params: dispatchParams,
  prompt: z.string().min(1).describe("The work-unit prompt sent to the harness."),
  kind: z
    .string()
    .min(1)
    .optional()
    .describe(
      "What to ask this harness for, when it can do more than one thing — e.g. \"image\" to generate a PNG " +
        '(pair it with outputPath). Omit for the harness\'s normal job. Use list_adapters to see each ' +
        "harness's kinds; asking for one it doesn't have is an error, never a silent fallback.",
    ),
  cwd: z.string().optional().describe("Working directory for the child process. Defaults to the server's cwd."),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .max(24 * 60 * 60 * 1000)
    .optional()
    .describe("Hard wall-clock timeout in ms (max 24h). JobStore terminates the process group if exceeded."),
  model: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Adapter-specific: model to run for adapters that support model selection (claude, codex, agy, grok, grok5, kimi), e.g. "gpt-6.3-astra", "opus", "fable", "gemini-4-neon-high". ' +
        "Call list_models to see live model ids. Ignored by adapters that don't read it.",
    ),
  effort: z
    .enum(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"])
    .optional()
    .describe(
      "Adapter-specific: reasoning-effort level. Accepted values vary by harness (codex: low..persistent; agy and claude: low..max) — " +
        "each adapter enforces its own allowlist and rejects unsupported values loudly. Ignored by adapters that don't read it.",
    ),
  serviceTier: z
    .enum(["fast", "flex", "priority"])
    .optional()
    .describe(
      'Adapter-specific: codex service tier override (-c service_tier=<tier>), e.g. "priority" or "fast". Ignored by adapters that don\'t read it.',
    ),
  outputPath: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Adapter-specific: absolute or cwd-relative artifact path (image, JSON, or Markdown depending on the " +
        "adapter) for output-producing adapters to save to. Required by those adapters; ignored by others.",
    ),
  outputDir: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Adapter-specific: output directory for fetch/frame-extraction adapters to land media outside the source " +
        "tree. Ignored by adapters that don't read it.",
    ),
  cookies: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Adapter-specific: path to a cookies file for auth-gated fetch adapters (yt-dlp-backed). Ignored by " +
        "adapters that don't read it.",
    ),
  subLangs: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Adapter-specific: subtitle language selector string, e.g. "en,en-US", for transcript-fetching adapters. ' +
        "Ignored by adapters that don't read it.",
    ),
  frameCount: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Adapter-specific: number of frames to extract (integer >= 1). Ignored by adapters that don't read it."),
  sceneThreshold: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe(
      "Adapter-specific: scene-change detection threshold in [0, 1] for frame-extraction adapters. Ignored by " +
        "adapters that don't read it.",
    ),
  addDir: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Adapter-specific: directory to grant a sandboxed analysis adapter read access to (--add-dir). Ignored by " +
        "adapters that don't read it.",
    ),
  sleepRequests: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Adapter-specific: --sleep-requests throttle (integer >= 1) for fetch adapters, to avoid platform rate-limits. " +
        "Ignored by adapters that don't read it.",
    ),
  images: z
    .array(z.string().min(1))
    .optional()
    .describe(
      "Input image file paths (absolute or cwd-relative) attached to the prompt. Only adapters whose list_adapters " +
        "modalities include image accept them; auto/fallback routing skips the rest, an explicit adapter without image support is refused.",
    ),
  audio: z
    .array(z.string().min(1))
    .optional()
    .describe(
      "Input audio file paths (absolute or cwd-relative) attached to the prompt. Only adapters whose modalities include " +
        "audio accept them; auto/fallback routing skips the rest, an explicit adapter without audio support is refused.",
    ),
  video: z
    .array(z.string().min(1))
    .optional()
    .describe(
      "Input video file paths (absolute or cwd-relative) attached to the prompt. Only adapters whose modalities include " +
        "video accept them; auto/fallback routing skips the rest, an explicit adapter without video support is refused.",
    ),
  isolation: z
    .enum(["worktree"])
    .optional()
    .describe(
      'Optional execution isolation. "worktree" creates a disposable detached git worktree at HEAD, runs the job inside it, captures any diff as a .patch artifact, and removes the worktree on settle.',
    ),
  fallback: z
    .array(z.string().min(1))
    .optional()
    .describe(
      "Optional ordered fallback adapter names to route to if the primary adapter is stopped by pacing/quota limits, in cooldown, disabled, or missing from PATH.",
    ),
  task: z
    .enum(["default", "review", "code", "spec"])
    .optional()
    .describe('Backward-compatible alias for `profile` ("default"|"review"|"code"|"spec").'),
  profile: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Task profile name (built-in: default, fast, spec, code, review, deep, vision, image, visual, audio, video, transcribe; or router.json `profiles`). Wins over `task`. ' +
        'With adapter "auto" the winning target supplies model/effort/kind/serviceTier defaults; with an explicit adapter, ' +
        "that adapter's target in the profile fills unset options. Explicit args always win for the primary choice. Unknown names are refused.",
    ),
  exclude: z
    .array(z.string().min(1))
    .optional()
    .describe('Targets to exclude from auto-routing: adapter name, "adapter:model", or full target key.'),
  allowMetered: z
    .boolean()
    .optional()
    .describe('When adapter is "auto", allow routing to metered API-key adapters if no prepaid adapter is healthy. Default false.'),
  contract: z.enum(["default", "none"]).optional()
    .describe('Use the adapter contract by default. Set "none" for Claude or Codex text output without review markers.'),
  strictMcpConfig: z.boolean().optional()
    .describe("Run Claude with an empty MCP configuration and ignore ambient MCP servers."),
  outputSchema: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "Optional JSON Schema object. When provided, SDD instructs the harness to emit JSON inside SDD_JSON_BEGIN...SDD_JSON_END fences, validates the parsed JSON, and attaches `structuredOutput` to the result.",
    ),
};

export type DispatchInput = z.output<z.ZodObject<typeof inputShape>>;
type Input = DispatchInput;

/** `adapter` or `adapter#kind` for every capability that consumes all of `wanted`. */
function supportingTargets(adapters: readonly Adapter[], wanted: readonly MediaModality[]): string[] {
  const out: string[] = [];
  for (const a of adapters) {
    const defaultUnit = resolveWorkUnit(a);
    const defaultKind = "error" in defaultUnit ? undefined : defaultUnit.kind;
    for (const kind of Object.keys(a.capabilities)) {
      const unit = resolveWorkUnit(a, kind);
      if ("error" in unit || missingModalities(unit, wanted).length > 0) continue;
      out.push(kind === defaultKind ? a.name : `${a.name}#${kind}`);
    }
  }
  return out;
}

export function createDispatchTool(
  rt: Runtime,
  { callerDepth, idempotencyKey, durableKey }: Pick<DispatchOpts, "callerDepth" | "idempotencyKey" | "durableKey"> = {},
): ToolModule<typeof inputShape> {
  return {
    name,
    title,
    description,
    inputShape,
    handler: async (args: Input) => {
      if (containsReadOnlyKey(args)) {
        return err(READ_ONLY_REMOVED_MESSAGE, { code: READ_ONLY_REMOVED_CODE });
      }
      const backend = jobBackendOf(rt);
      // Daemon plane: the daemon runs this same handler (routing, gate, route-history
      // commit) against its own JobStore. Hand the raw args over before any local
      // routing so nothing is gated or committed twice.
      if (backend.plane === "daemon") return backend.dispatch(args, { callerDepth, idempotencyKey });
      if (args.wakeOrigin && !args.dryRun && !rt.prepareWake) {
        return err("wake unavailable (local_plane)", { code: "wake_unavailable", reason: "local_plane" });
      }
      const wantedModalities = requestedModalities(args);
      const refuseModality = (unit: WorkUnit, missing: readonly MediaModality[]) => {
        const supporting = supportingTargets(listAdapters(rt), wantedModalities);
        const kindNote = unit.kind !== undefined && unit.kind !== DEFAULT_KIND ? ` kind "${unit.kind}"` : "";
        return err(
          `adapter "${unit.name}"${kindNote} does not accept ${missing.join(", ")} input — adapters supporting ` +
            `${wantedModalities.join(" + ")}: ${supporting.length > 0 ? supporting.join(", ") : "none"}.`,
          {
            code: "unsupported_modality",
            adapter: unit.name,
            ...(unit.kind !== undefined ? { kind: unit.kind } : {}),
            missing,
            supporting,
          },
        );
      };
      // Profile resolution: `profile` wins over the legacy `task` alias. An
      // explicitly named profile that doesn't exist is refused, never guessed.
      const explicitProfile = args.profile ?? args.task;
      const profileName = explicitProfile ?? "default";
      const selectsProfile = explicitProfile !== undefined || args.adapter === "auto";
      const routerConfig = loadRouterConfig(rt.routerConfigPath, pluginDefaults(discoverPlugins(rt.pluginDirs)));
      if (selectsProfile && routerConfig.obsoleteReadOnlyProfiles?.has(profileName)) {
        const cfgPath = routerConfig.configPath ?? rt.routerConfigPath ?? defaultRouterConfigPath();
        return err(readOnlyProfileError(profileName, cfgPath), { code: READ_ONLY_REMOVED_CODE });
      }
      const profiles = routerConfig.profiles;
      const profile: TaskProfile | undefined = getTaskProfile(profiles, profileName);
      if (explicitProfile !== undefined && !profile) {
        return err(`unknown profile "${explicitProfile}" — built-ins: ${Object.keys(profiles).join(", ")}.`, {
          code: "unknown_profile",
        });
      }
      const targetFor = (adapterName: string): ProfileTarget | undefined =>
        profile && explicitProfile !== undefined
          ? applyExcludeFilter(profile.targets, args.exclude).find((t) => t.adapter === adapterName)
          : undefined;
      // Every target the gate evaluates for `adapterName` (same profile and
      // exclude filter), in profile order; a bare target when the profile
      // doesn't name the adapter — exactly the gate's own target list.
      const gateTargetsFor = (adapterName: string): ProfileTarget[] => {
        const named = profile
          ? applyExcludeFilter(profile.targets, args.exclude).filter((t) => t.adapter === adapterName)
          : [];
        return named.length > 0 ? named : [{ adapter: adapterName }];
      };
      // Without an explicit profile, a target's options apply only when it
      // pins a model/effort (built-in or router.json default profile) — the
      // exact options the gate judged; a bare target keeps caller-only opts.
      const targetPinsOptions = (t: ProfileTarget): boolean =>
        explicitProfile !== undefined || t.model !== undefined || t.effort !== undefined;
      // The kind a candidate would actually run — same precedence as
      // resolveTargetOptions (caller > target > profile) — so the modality
      // filter judges the capability that will really receive the media.
      const kindFor = (adapterName: string): string | undefined =>
        args.kind ?? (explicitProfile !== undefined ? (targetFor(adapterName)?.kind ?? profile?.kind) : undefined);
      const compatible = (candidate: Adapter): boolean => {
        const unit = resolveWorkUnit(candidate, kindFor(candidate.name));
        if ("error" in unit) return false;
        if (missingModalities(unit, wantedModalities).length > 0) return false;
        if (args.effort !== undefined && candidate.effortLevels && !candidate.effortLevels.includes(args.effort)) {
          return false;
        }
        return true;
      };

      const callerOverrides = {
        ...(args.account && { account: args.account }),
        ...(args.model !== undefined ? { model: args.model } : {}),
        ...(args.effort !== undefined ? { effort: args.effort } : {}),
        ...(args.kind !== undefined ? { kind: args.kind } : {}),
        ...(args.serviceTier !== undefined ? { serviceTier: args.serviceTier } : {}),
      };
      // Options applied to the final dispatch. Without a profile this stays the
      // caller's own args (pre-profile behavior).
      let resolved: Omit<ResolvedTargetOptions, "adapter"> = callerOverrides;
      const applyTarget = (target: ProfileTarget): string | undefined => {
        try {
          const { adapter: _a, ...rest } = resolveTargetOptions(target, callerOverrides, profile);
          resolved = rest;
          return undefined;
        } catch (e) {
          return friendlyMessage(e);
        }
      };

      let chosenName = args.adapter;
      let adapter: Adapter | undefined;
      let routedFrom: string | undefined;
      let routeReason: string | undefined;
      let commitTarget: ProfileTarget | undefined;

      if (chosenName === "auto") {
        // Non-blocking: uses cached limits + on-disk cooldowns/ledger/config (0ms, zero probe spawns).
        // The route-history commit is deferred until jobStore.dispatch succeeds.
        const decision = await runGate(rt, {
          adapter: "auto",
          account: args.account,
          profile: profileName,
          ...(args.exclude !== undefined ? { exclude: args.exclude } : {}),
          model: args.model,
          kind: args.kind,
          candidates: args.fallback && args.fallback.length > 0 ? args.fallback : undefined,
          allowMetered: args.allowMetered,
          cachedOnly: true,
          commit: false,
          filterAdapter: compatible,
        });
        if (!decision.allow || !decision.recommendedAdapter) {
          return err(`auto-route failed: ${decision.reason}`, { code: "no_healthy_adapter", decision });
        }
        routedFrom = "auto";
        routeReason = decision.reason;
        chosenName = decision.recommendedAdapter;
        adapter = findAdapter(rt, chosenName);
        if (!adapter) {
          return err(`auto-route selected unknown adapter "${chosenName}".`, { code: "unknown_adapter" });
        }
        const winner: ProfileTarget =
          decision.target && decision.target.adapter === chosenName
            ? decision.target
            : (targetFor(chosenName) ?? { adapter: chosenName });
        commitTarget = winner;
        if (winner.account) resolved = { ...resolved, account: winner.account };
        // Run the exact target the gate evaluated (model-specific windows
        // included), so gate and dispatch never disagree on the model.
        if (targetPinsOptions(winner)) {
          const bad = applyTarget(winner);
          if (bad) return err(`auto-route target invalid: ${bad}`, { code: "invalid_target" });
        }
      } else {
        adapter = findAdapter(rt, chosenName);
        if (!adapter) {
          return err(`unknown adapter "${args.adapter}" — call list_adapters to see available adapters.`, {
            code: "unknown_adapter",
          });
        }
        if (explicitProfile !== undefined) {
          const own = targetFor(chosenName);
          if (own) {
            const bad = applyTarget(own);
            if (bad) return err(`profile target invalid: ${bad}`, { code: "invalid_target" });
          }
        }
        // Explicit adapter: refuse up front (before any fallback) when the kind
        // it would run cannot take the attached media.
        const explicitUnit = resolveWorkUnit(adapter, resolved.kind);
        if (!("error" in explicitUnit)) {
          const error = validateDispatchParams(args.params, explicitUnit.paramSchema);
          if (error) return err(error, { code: "invalid_params" });
          const missing = missingModalities(explicitUnit, wantedModalities);
          if (missing.length > 0) return refuseModality(explicitUnit, missing);
        }
      }

      if (routedFrom === undefined) {
        const pools = routingAccounts(loadOptionalAccounts(rt.accountsConfigPath), chosenName);
        const fallback = args.fallback ?? [];
        const pinned = resolved.account !== undefined || pools[0]?.explicitOnly;
        if (resolved.account && !pools.some(p => p.account === resolved.account)) {
          return err(`unknown account ${chosenName}@${resolved.account}`, { code: "unknown_account" });
        }
        if (fallback.length || pools.length > 1) {
          const check = await runGate(rt, {
            adapter: chosenName,
            account: resolved.account,
            profile: profileName,
            ...(args.exclude !== undefined ? { exclude: args.exclude } : {}),
            model: resolved.model,
            kind: resolved.kind,
            candidates: [chosenName, ...fallback],
            allowMetered: true,
            cachedOnly: true,
            filterAdapter: compatible,
          });
          if (check.allow) {
            if (check.account) resolved = { ...resolved, account: check.account };
          } else {
            let pickedAccount: string | undefined;
            let pickedTarget: ProfileTarget | undefined;
            let picked: Adapter | undefined;
            for (const candidateName of pinned ? [] : fallback) {
              if (candidateName === chosenName) continue;
              const candidate = findAdapter(rt, candidateName);
              if (!candidate || !compatible(candidate)) continue;
              // Same group-wide account ranking the gate uses (one basis per
              // evaluated target, active tie-break). Each healthy evaluation
              // carries the key of the exact target (model) it judged.
              const fallbackPools = routingAccounts(loadOptionalAccounts(rt.accountsConfigPath), candidateName);
              const activePool = fallbackPools[0];
              // Billing tier first (prepaid < local < metered), and one account
              // group per (target, tier): a quota-less metered key can never
              // force prepaid accounts onto the percentage basis nor outrank a
              // healthy (even tight) prepaid account.
              const healthy = check.candidates
                .filter(c => c.adapter === candidateName && c.healthy && !c.explicitOnly)
                .sort((a, b) => tierRankOf(a.tier) - tierRankOf(b.tier));
              const groupKey = (c: { targetKey?: string; adapter: string; tier: string }) => `${c.targetKey ?? c.adapter}\u0000${c.tier}`;
              const ranked = rankAccountEvaluations(
                healthy,
                accountRankingFor(routerConfig, profileName, Date.now(),
                  (c) => activePool !== undefined && c.account === activePool.account),
                groupKey,
              );
              // Cheapest tier first; within it, the first target in profile order
              // with a healthy account: a STOPped model (e.g. fable) never
              // launches when a sibling (sonnet) is healthy.
              // Several targets may share one key (same adapter+model, different
              // pinned accounts / efforts): the winning account takes the target
              // pinned to IT, else the unpinned one — never another account's.
              let hit: { target: ProfileTarget; account: string | undefined } | undefined;
              const fallbackTargets = gateTargetsFor(candidateName);
              const tiers = [...new Set(healthy.map(c => c.tier))];
              const keys = [...new Set(fallbackTargets.map(t => targetKey(t)))];
              for (const tier of tiers) {
                for (const key of keys) {
                  for (const r of ranked) {
                    if (r.group !== `${key}\u0000${tier}`) continue;
                    const account = r.candidate.account;
                    const sameKey = fallbackTargets.filter(t => targetKey(t) === key);
                    const t = sameKey.find(t => t.account !== undefined && t.account === account)
                      ?? sameKey.find(t => t.account === undefined);
                    if (t) {
                      hit = { target: t, account };
                      break;
                    }
                  }
                  if (hit) break;
                }
                if (hit) break;
              }
              if (!hit) continue;
              pickedAccount = hit.account;
              pickedTarget = hit.target;
              routedFrom = chosenName;
              routeReason = check.reason;
              chosenName = candidateName;
              picked = candidate;
              break;
            }
            if (!picked || !pickedTarget) {
              return err(
                `dispatch blocked: primary "${chosenName}" unavailable (${check.reason}) and no healthy compatible fallback in [${fallback.join(", ")}]`,
                { code: "no_healthy_adapter", decision: check },
              );
            }
            adapter = picked;
            // Switch to the fallback's OWN spec — the exact healthy target the
            // gate evaluated: the primary's model / serviceTier never cross
            // harnesses. kind is a caller requirement and carries over;
            // a caller effort carries over only when the fallback accepts
            // it (compatible() checked) and its model doesn't pin a tier.
            const own = targetPinsOptions(pickedTarget) ? pickedTarget : { adapter: chosenName };
            const { adapter: _a, ...spec } = resolveTargetOptions(
              own,
              {
                ...(args.kind !== undefined ? { kind: args.kind } : {}),
              },
              explicitProfile !== undefined ? profile : undefined,
            );
            if (args.effort !== undefined && !agyModelPinsEffort(chosenName, spec.model)) spec.effort = args.effort;
            resolved = { ...spec, account: pickedAccount };
          }
        } else if (pools[0]?.account && !resolved.account) {
          resolved = { ...resolved, account: pools[0].account };
        }
      }

      const account = resolved.account ? { account: resolved.account } : {};
      const opts: DispatchOpts = {
        ...account,
        ...(args.maxCostUsd !== undefined ? { maxCostUsd: args.maxCostUsd } : {}),
        ...(args.params !== undefined ? { params: args.params } : {}),
        ...(callerDepth !== undefined ? { callerDepth } : {}),
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        ...(durableKey !== undefined ? { durableKey } : {}),
        ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        ...(resolved.model !== undefined ? { model: resolved.model } : {}),
        ...(resolved.effort !== undefined ? { effort: resolved.effort } : {}),
        ...(resolved.serviceTier !== undefined ? { serviceTier: resolved.serviceTier } : {}),
        ...(args.outputPath !== undefined ? { outputPath: args.outputPath } : {}),
        ...(args.outputDir !== undefined ? { outputDir: args.outputDir } : {}),
        ...(args.cookies !== undefined ? { cookies: args.cookies } : {}),
        ...(args.subLangs !== undefined ? { subLangs: args.subLangs } : {}),
        ...(args.frameCount !== undefined ? { frameCount: args.frameCount } : {}),
        ...(args.sceneThreshold !== undefined ? { sceneThreshold: args.sceneThreshold } : {}),
        ...(args.addDir !== undefined ? { addDir: args.addDir } : {}),
        ...(args.sleepRequests !== undefined ? { sleepRequests: args.sleepRequests } : {}),
        ...(args.isolation !== undefined ? { isolation: args.isolation } : {}),
        ...(args.contract !== undefined ? { contract: args.contract } : {}),
        ...(args.strictMcpConfig !== undefined ? { strictMcpConfig: args.strictMcpConfig } : {}),
        ...(args.outputSchema !== undefined ? { outputSchema: args.outputSchema } : {}),
        ...(args.images !== undefined ? { images: args.images } : {}),
        ...(args.audio !== undefined ? { audio: args.audio } : {}),
        ...(args.video !== undefined ? { video: args.video } : {}),
      };

      // Capability resolution happens HERE and nowhere else: the JobStore
      // receives an already-resolved WorkUnit and has no notion of `kind`, so
      // the one component that spawns processes stays exactly as narrow as it
      // was before capabilities existed.
      const unit = resolveWorkUnit(adapter, resolved.kind);
      if ("error" in unit) return err(unit.error, { code: "unknown_kind" });
      // Backstop on the unit that will actually run: no route may hand media to
      // a capability that would drop it.
      const paramsError = validateDispatchParams(args.params, unit.paramSchema);
      if (paramsError) return err(paramsError, { code: "invalid_params" });
      if (resolved.effort !== undefined && adapter.effortLevels?.length === 0) {
        return err(adapter.name + ": effort unsupported", { code: "unsupported_effort" });
      }
      const unitMissing = missingModalities(unit, wantedModalities);
      if (unitMissing.length > 0) return refuseModality(unit, unitMissing);

      const effectivePrompt = isReviewInstructionProfile(explicitProfile)
        ? applyReviewInstruction(args.prompt)
        : args.prompt;

      try {
        if (args.dryRun) {
          const preview = assessSpend(rt, unit, effectivePrompt, opts);
          return ok(`dry run for "${adapter.name}"`, { dryRun: true, ...account, adapter: adapter.name, kind: unit.kind, ...preview });
        }
        const binding = args.wakeOrigin ? await rt.prepareWake?.() : undefined;
        const jobId = backend.spawn(unit, effectivePrompt, opts, binding);
        // Route-history commit only after a successful spawn of an auto-routed target.
        if (commitTarget) appendRouteSelection({ profile: profileName, target: commitTarget }, rt.routeHistoryPath);
        const note = routedFrom ? ` (routed from ${routedFrom}: ${routeReason})` : "";
        return ok(`dispatched "${adapter.name}" as ${jobId}${note}`, {
          jobId,
          ...binding?.receipt(jobId),
          ...account,
          adapter: adapter.name,
          ...(explicitProfile !== undefined ? { profile: profileName } : {}),
          ...(resolved.model !== undefined ? { model: resolved.model } : {}),
          ...(resolved.effort !== undefined ? { effort: resolved.effort } : {}),
          ...(resolved.kind !== undefined ? { kind: resolved.kind } : {}),
          ...(routedFrom ? { routedFrom, routeReason } : {}),
        });
      } catch (e) {
        if (e instanceof WakeError) return err(e.message, { code: "wake_unavailable", reason: e.reason });
        const code =
          e instanceof ReadOnlyRemovedError || e instanceof BudgetRefused || e instanceof InvalidParamsError
            ? e.code
            : e instanceof IdempotencyConflictError
              ? "idempotency_conflict"
              : "dispatch_failed";
        return err(`dispatch failed: ${friendlyMessage(e)}`, { code });
      }
    },
  };
}
