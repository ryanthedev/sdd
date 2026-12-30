/**
 * Task profiles: named, ordered lists of routing targets (adapter + model +
 * effort + kind …) plus deterministic weighted-deficit ranking.
 *
 * PURE MODULE: no child processes, no filesystem I/O, no randomness. Callers
 * read `router.json` and the ledger themselves and pass plain data in; every
 * function here is a deterministic transform of its arguments.
 *
 * Backward compatibility: a router.json that defines only the legacy
 * `routeOrder` block (no `profiles`, no `weights`, no `routingMode`) produces
 * profiles whose adapter order is EXACTLY that `routeOrder` list, and ranking
 * falls back to strict profile order — identical to the pre-profile router.
 *
 * Model IDs verified 2026-12-19: `agy models` on agy 1.6.1 (gemini-4-neon-*,
 * gemini-helium-low, gemini-4-carbon-high), the codex model catalog
 * (gpt-6.3-astra, gpt-6-luna), and the claude CLI aliases (opus/sonnet/haiku).
 *
 * AGY EFFORT RULE: agy model IDs ending in -low/-medium/-high/-xhigh already
 * pin the reasoning tier, so a target with such a model never carries an
 * `effort` field (`normalizeTarget` strips it; `resolveTargetOptions` rejects
 * an explicit caller effort against such a model rather than silently
 * dropping it).
 */

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent";

export const EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];

export interface ProfileTarget {
  account?: string;
  adapter: string;
  model?: string;
  effort?: EffortLevel;
  kind?: string;
  serviceTier?: string;
  /** Non-negative finite routing weight. 0 disables auto-routing for this target. */
  weight?: number;
}

export interface TaskProfile {
  name: string;
  description?: string;
  /** Profile-wide kind default; a target's own `kind` wins. */
  kind?: string;
  targets: ProfileTarget[];
}

export type RoutingMode = "auto" | "priority" | "weighted";

export const ROUTING_MODES: readonly RoutingMode[] = ["auto", "priority", "weighted"];
export const DEFAULT_ROUTING_MODE: RoutingMode = "auto";

/** Profile names whose target order the legacy `routeOrder` block controls. */
export const LEGACY_ROUTE_ORDER_TASKS = ["default", "review", "code", "spec"] as const;

const AGY_TIER_SUFFIX = /-(low|medium|high|xhigh)$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isEffortLevel(v: unknown): v is EffortLevel {
  return EFFORT_LEVELS.some((e) => e === v);
}

function nonEmptyString(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t.length > 0 ? t : undefined;
}

function stringList(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: string[] = [];
  for (const x of v) {
    const s = nonEmptyString(x);
    if (s !== undefined) out.push(s);
  }
  return out;
}

/** True for a weight that is a non-negative finite number. */
export function isValidWeight(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/** True when `model` is an agy model ID whose suffix already pins the reasoning tier. */
export function agyModelPinsEffort(adapter: string, model: string | undefined): boolean {
  return adapter === "agy" && model !== undefined && AGY_TIER_SUFFIX.test(model);
}

/**
 * Canonical target shape: omits undefined keys and strips a redundant agy
 * effort. Every target this module emits passes through here.
 */
export function normalizeTarget(t: ProfileTarget): ProfileTarget {
  const out: ProfileTarget = { adapter: t.adapter };
  if (t.account !== undefined) out.account = t.account;
  if (t.model !== undefined) out.model = t.model;
  if (t.effort !== undefined && !agyModelPinsEffort(t.adapter, t.model)) out.effort = t.effort;
  if (t.kind !== undefined) out.kind = t.kind;
  if (t.serviceTier !== undefined) out.serviceTier = t.serviceTier;
  if (t.weight !== undefined) out.weight = t.weight;
  return out;
}

function profile(p: TaskProfile): TaskProfile {
  return { ...p, targets: p.targets.map(normalizeTarget) };
}

/**
 * Built-in profiles. `default`/`review`/`code`/`spec` keep the adapter order of
 * `DEFAULT_ROUTER_CONFIG.routeOrder` (review is codex-first).
 */
export const DEFAULT_TASK_PROFILES: Readonly<Record<string, TaskProfile>> = {
  default: profile({
    name: "default",
    description: "Balanced general-purpose work.",
    targets: [
      { adapter: "claude", model: "sonnet", effort: "medium" },
      { adapter: "codex", model: "gpt-6.3-astra", effort: "medium" },
      { adapter: "agy", model: "gemini-4-neon-medium" },
    ],
  }),
  fast: profile({
    name: "fast",
    description: "Cheap, quick spot-checks and small edits.",
    targets: [
      { adapter: "claude", model: "haiku", effort: "low" },
      { adapter: "codex", model: "gpt-6-luna", effort: "low" },
      { adapter: "agy", model: "gemini-helium-low" },
    ],
  }),
  spec: profile({
    name: "spec",
    description: "Specs, plans and design write-ups.",
    targets: [
      { adapter: "claude", model: "opus", effort: "high" },
      { adapter: "codex", model: "gpt-6.3-astra", effort: "high" },
      { adapter: "agy", model: "gemini-4-neon-high" },
    ],
  }),
  code: profile({
    name: "code",
    description: "Implementation work that edits the tree.",
    targets: [
      { adapter: "claude", model: "sonnet", effort: "high" },
      { adapter: "codex", model: "gpt-6.3-astra", effort: "high" },
      { adapter: "agy", model: "gemini-4-neon-high" },
    ],
  }),
  review: profile({
    name: "review",
    description: "Code review and second opinions (advisory review instruction).",
    targets: [
      { adapter: "codex", model: "gpt-6.3-astra", effort: "high" },
      { adapter: "claude", model: "opus", effort: "high" },
      { adapter: "agy", model: "gemini-4-neon-high" },
    ],
  }),
  deep: profile({
    name: "deep",
    description: "Deep analysis, subtle correctness and security-sensitive reasoning.",
    targets: [
      { adapter: "codex", model: "gpt-6.3-astra", effort: "xhigh" },
      { adapter: "claude", model: "opus", effort: "xhigh" },
      { adapter: "agy", model: "gemini-4-neon-xhigh" },
    ],
  }),
  vision: profile({
    name: "vision",
    description: "Fuse a transcript and keyframes into one understanding JSON.",
    kind: "vision",
    targets: [{ adapter: "agy", model: "gemini-4-carbon-high", kind: "vision" }],
  }),
  image: profile({
    name: "image",
    description: "Generate an image (adapter-default image models).",
    kind: "image",
    targets: [
      { adapter: "codex", kind: "image" },
      { adapter: "agy", kind: "image" },
    ],
  }),
  visual: profile({
    name: "visual",
    description: "Understanding of attached images (pass `images`; advisory review instruction).",
    targets: [
      { adapter: "claude", model: "sonnet", effort: "medium" },
      { adapter: "codex", model: "gpt-6.3-astra", effort: "medium" },
      { adapter: "agy", model: "gemini-4-neon-medium" },
    ],
  }),
  audio: profile({
    name: "audio",
    description: "Understanding of attached audio (pass `audio`; advisory review instruction).",
    targets: [{ adapter: "agy", model: "gemini-4-carbon-high" }],
  }),
  video: profile({
    name: "video",
    description: "Understanding of attached video (pass `video`; advisory review instruction).",
    targets: [{ adapter: "agy", model: "gemini-4-carbon-high" }],
  }),
  transcribe: profile({
    name: "transcribe",
    description: "Local speech-to-text transcription of an audio file.",
    targets: [{ adapter: "whisper" }],
  }),
};

function cloneProfile(p: TaskProfile): TaskProfile {
  return { ...p, targets: p.targets.map((t) => ({ ...t })) };
}

function cloneDefaults(): Record<string, TaskProfile> {
  const out: Record<string, TaskProfile> = {};
  for (const [k, p] of Object.entries(DEFAULT_TASK_PROFILES)) out[k] = cloneProfile(p);
  return out;
}

/** Parse one raw target. Returns undefined (with a warning) for anything unusable. */
function parseTarget(raw: unknown, where: string, warnings: string[]): ProfileTarget | undefined {
  if (typeof raw === "string") {
    const adapter = nonEmptyString(raw);
    return adapter === undefined ? undefined : { adapter };
  }
  if (!isRecord(raw)) {
    warnings.push(`${where}: target is not an object or adapter name; skipped`);
    return undefined;
  }
  const adapter = nonEmptyString(raw.adapter);
  if (adapter === undefined) {
    warnings.push(`${where}: target has no adapter; skipped`);
    return undefined;
  }
  const t: ProfileTarget = { adapter };
  const account = nonEmptyString(raw.account);
  if (account !== undefined) t.account = account;
  const model = nonEmptyString(raw.model);
  if (model !== undefined) t.model = model;
  if (raw.effort !== undefined) {
    if (isEffortLevel(raw.effort)) {
      if (agyModelPinsEffort(adapter, model)) {
        warnings.push(`${where}: agy model ${model} already pins its effort tier; effort ${raw.effort} ignored`);
      } else {
        t.effort = raw.effort;
      }
    } else {
      warnings.push(`${where}: invalid effort ${JSON.stringify(raw.effort)}; ignored`);
    }
  }
  const kind = nonEmptyString(raw.kind);
  if (kind !== undefined) t.kind = kind;
  const serviceTier = nonEmptyString(raw.serviceTier);
  if (serviceTier !== undefined) t.serviceTier = serviceTier;
  if (raw.weight !== undefined) {
    if (isValidWeight(raw.weight)) t.weight = raw.weight;
    else warnings.push(`${where}: invalid weight ${JSON.stringify(raw.weight)}; ignored`);
  }
  return normalizeTarget(t);
}

/**
 * Re-order a profile to exactly `order`: adapters the profile already has keep
 * their target defaults (first occurrence), unknown adapters become bare
 * `{adapter}` targets, and adapters not named are dropped.
 */
function applyLegacyOrder(p: TaskProfile | undefined, name: string, order: string[]): TaskProfile {
  const seen = new Set<string>();
  const targets: ProfileTarget[] = [];
  for (const adapter of order) {
    if (seen.has(adapter)) continue;
    seen.add(adapter);
    const existing = p?.targets.find((t) => t.adapter === adapter);
    targets.push(existing ? { ...existing } : { adapter });
  }
  return p ? { ...p, targets } : { name, targets };
}

/**
 * Merge a raw router.json object's `profiles` (and legacy `routeOrder`) over
 * DEFAULT_TASK_PROFILES. Never throws; always returns fresh copies.
 *
 * Precedence per profile name: explicit `profiles.<name>` > legacy
 * `routeOrder.<name>` > plugin or built-in default. Legacy `routeOrder` only applies to
 * `LEGACY_ROUTE_ORDER_TASKS`; it never touches fast/deep/vision/image.
 * A user profile without a usable `targets` list overrides only the scalar
 * fields (description/readOnly/kind) of the profile it is merged onto; a new
 * profile name without targets is skipped.
 */
export function mergeTaskProfiles(
  raw: unknown, warnings: string[] = [], pluginProfiles: Readonly<Record<string, TaskProfile>> = {},
): Record<string, TaskProfile> {
  const out = cloneDefaults();
  for (const [name, profile] of Object.entries(pluginProfiles)) {
    if (!(name in out)) out[name] = cloneProfile(profile);
  }
  if (!isRecord(raw)) return out;

  if (isRecord(raw.routeOrder)) {
    for (const task of LEGACY_ROUTE_ORDER_TASKS) {
      const list = stringList(raw.routeOrder[task]);
      if (list && list.length > 0) out[task] = applyLegacyOrder(out[task], task, list);
    }
  }

  return parseTaskProfiles(raw.profiles, warnings, out);
}

/**
 * Return profile names in a raw `router.json` object that still declare the
 * removed `readOnly` field (on the profile itself or on any target).
 */
export function findObsoleteReadOnlyProfiles(raw: unknown): Set<string> {
  const out = new Set<string>();
  if (!isRecord(raw) || !isRecord(raw.profiles)) return out;
  for (const [name, rp] of Object.entries(raw.profiles)) {
    if (!isRecord(rp)) continue;
    const hasProfileReadOnly = Object.hasOwn(rp, "readOnly");
    const hasTargetReadOnly =
      Array.isArray(rp.targets) && rp.targets.some((t) => isRecord(t) && Object.hasOwn(t, "readOnly"));
    if (hasProfileReadOnly || hasTargetReadOnly) out.add(name);
  }
  return out;
}

/** Parse standalone profile definitions or merge them onto existing defaults. */
export function parseTaskProfiles(
  profiles: unknown,
  warnings: string[],
  defaults: Readonly<Record<string, TaskProfile>> = {},
): Record<string, TaskProfile> {
  const out = { ...defaults };
  if (isRecord(profiles)) {
    for (const [name, rp] of Object.entries(profiles)) {
      const where = `profiles.${name}`;
      if (!isRecord(rp)) {
        warnings.push(`${where}: not an object; skipped`);
        continue;
      }
      let targets: ProfileTarget[] | undefined;
      if (Array.isArray(rp.targets)) {
        const parsed: ProfileTarget[] = [];
        rp.targets.forEach((rt, i) => {
          const t = parseTarget(rt, `${where}.targets[${i}]`, warnings);
          if (t) parsed.push(t);
        });
        if (parsed.length > 0) targets = parsed;
        else warnings.push(`${where}: no valid targets`);
      }
      const base = out[name];
      if (!base && !targets) {
        warnings.push(`${where}: new profile has no valid targets; skipped`);
        continue;
      }
      const merged: TaskProfile = base ? cloneProfile(base) : { name, targets: [] };
      if (targets) merged.targets = targets;
      const description = nonEmptyString(rp.description);
      if (description !== undefined) merged.description = description;
      const kind = nonEmptyString(rp.kind);
      if (kind !== undefined) merged.kind = kind;
      merged.name = name;
      out[name] = merged;
    }
  }
  return out;
}

/** Parse router.json `weights` (adapter or `adapter:model` → weight). Invalid entries are dropped. */
export function parseGlobalWeights(raw: unknown, warnings: string[] = []): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isRecord(raw) || !isRecord(raw.weights)) return out;
  for (const [k, v] of Object.entries(raw.weights)) {
    const key = k.trim();
    if (key.length === 0) continue;
    if (isValidWeight(v)) out[key] = v;
    else warnings.push(`weights.${k}: invalid weight ${JSON.stringify(v)}; ignored`);
  }
  return out;
}

function isRoutingMode(v: unknown): v is RoutingMode {
  return v === "auto" || v === "priority" || v === "weighted";
}

/** Parse router.json `routingMode`, defaulting to "auto". */
export function parseRoutingMode(raw: unknown): RoutingMode {
  if (!isRecord(raw)) return DEFAULT_ROUTING_MODE;
  const m = raw.routingMode;
  return isRoutingMode(m) ? m : DEFAULT_ROUTING_MODE;
}

/**
 * Stable identity of a target for recent-count lookups and exclude filters:
 * `adapter`, plus `#kind` for a non-default kind, plus `:model` when set.
 */
export function targetKey(t: ProfileTarget): string {
  const kind = t.kind !== undefined && t.kind !== "default" ? `#${t.kind}` : "";
  const model = t.model !== undefined ? `:${t.model}` : "";
  return `${t.adapter}${kind}${model}`;
}

function globalWeightFor(target: ProfileTarget, globalWeights: Readonly<Record<string, number>> | undefined): number | undefined {
  if (!globalWeights) return undefined;
  const candidates = target.model !== undefined ? [`${target.adapter}:${target.model}`, target.adapter] : [target.adapter];
  for (const k of candidates) {
    const w = globalWeights[k];
    if (isValidWeight(w)) return w;
  }
  return undefined;
}

/**
 * Effective routing weight: the target's own valid weight, else
 * `globalWeights["adapter:model"]`, else `globalWeights[adapter]`, else 1.
 * Invalid values (negative, NaN, ±Infinity) fall through — they never become 0,
 * because 0 means "disabled for auto-routing".
 */
export function effectiveWeight(target: ProfileTarget, globalWeights?: Readonly<Record<string, number>>): number {
  if (isValidWeight(target.weight)) return target.weight;
  return globalWeightFor(target, globalWeights) ?? 1;
}

function hasExplicitWeight(target: ProfileTarget, globalWeights: Readonly<Record<string, number>> | undefined): boolean {
  return isValidWeight(target.weight) || globalWeightFor(target, globalWeights) !== undefined;
}

export interface RankedTarget {
  target: ProfileTarget;
  /** Position in the original profile target list. */
  index: number;
  weight: number;
  targetShare: number;
  actualShare: number;
  /** targetShare − actualShare; positive = under-served. */
  deficit: number;
}

export interface WeightedRankInput {
  targets: readonly ProfileTarget[];
  /** Recent dispatch counts keyed by `targetKey(target)`. Missing = 0. */
  recentCounts?: Readonly<Record<string, number>>;
  globalWeights?: Readonly<Record<string, number>>;
  routingMode?: RoutingMode;
}

/**
 * Deterministic weighted-deficit ordering. Targets with effective weight 0 are
 * excluded in every mode. In `priority` mode, or `auto` with no explicit
 * weight on any target, the result is strict profile order. Otherwise targets
 * are sorted by deficit (targetShare − actualShare) descending, ties broken by
 * higher weight, then profile order. The comparison is done in exact
 * cross-multiplied form so float noise can never reorder true ties.
 */
export function computeWeightedDeficitRank(input: WeightedRankInput): RankedTarget[] {
  const mode = input.routingMode ?? DEFAULT_ROUTING_MODE;
  const counts = input.recentCounts ?? {};
  const eligible = input.targets
    .map((target, index) => {
      const raw = counts[targetKey(target)];
      const count = typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 0;
      return { target, index, weight: effectiveWeight(target, input.globalWeights), count };
    })
    .filter((e) => e.weight > 0);

  const totalWeight = eligible.reduce((s, e) => s + e.weight, 0);
  const totalCount = eligible.reduce((s, e) => s + e.count, 0);

  const ranked: Array<RankedTarget & { count: number }> = eligible.map((e) => {
    const targetShare = totalWeight > 0 ? e.weight / totalWeight : 0;
    const actualShare = totalCount > 0 ? e.count / totalCount : 0;
    return { ...e, targetShare, actualShare, deficit: targetShare - actualShare };
  });

  const weighted =
    mode === "weighted" || (mode === "auto" && input.targets.some((t) => hasExplicitWeight(t, input.globalWeights)));

  if (weighted) {
    // deficit_a > deficit_b  <=>  w_a*C - c_a*W > w_b*C - c_b*W  (W, C ≥ 0).
    // Differences within a scale-relative epsilon are treated as exact ties so
    // binary float noise (0.1 + 0.2 ≠ 0.3) never reorders mathematically equal
    // deficits; the tie-break chain below stays fully deterministic.
    const tieEpsilon = 1e-9 * Math.max(1, totalWeight * totalCount);
    ranked.sort((a, b) => {
      const sa = a.weight * totalCount - a.count * totalWeight;
      const sb = b.weight * totalCount - b.count * totalWeight;
      if (Math.abs(sa - sb) > tieEpsilon) return sb - sa;
      if (a.weight !== b.weight) return b.weight - a.weight;
      return a.index - b.index;
    });
  }

  return ranked.map(({ count: _count, ...r }) => r);
}

/** Look up a profile by name. */
export function getTaskProfile(profiles: Readonly<Record<string, TaskProfile>>, name: string): TaskProfile | undefined {
  return Object.hasOwn(profiles, name) ? profiles[name] : undefined;
}

/** Look up a profile by name, falling back to `default`. */
export function resolveTaskProfile(profiles: Readonly<Record<string, TaskProfile>>, name: string | undefined): TaskProfile | undefined {
  return (name !== undefined ? getTaskProfile(profiles, name) : undefined) ?? getTaskProfile(profiles, "default");
}

/**
 * Drop targets matching any exclude entry. An entry matches a target by bare
 * adapter name, `adapter:model`, or full `targetKey`.
 */
export function applyExcludeFilter(targets: readonly ProfileTarget[], exclude: readonly string[] | undefined): ProfileTarget[] {
  if (!exclude || exclude.length === 0) return targets.map((t) => ({ ...t }));
  const ex = new Set(exclude.map((e) => e.trim()).filter((e) => e.length > 0));
  return targets
    .filter((t) => {
      if (ex.has(t.adapter) || ex.has(targetKey(t))) return false;
      if (t.model !== undefined && ex.has(`${t.adapter}:${t.model}`)) return false;
      return true;
    })
    .map((t) => ({ ...t }));
}

export interface TargetOverrides {
  account?: string;
  model?: string;
  effort?: EffortLevel;
  kind?: string;
  serviceTier?: string;
}

/** Dispatch-ready options for one target (no routing weight). */
export interface ResolvedTargetOptions {
  account?: string;
  adapter: string;
  model?: string;
  effort?: EffortLevel;
  kind?: string;
  serviceTier?: string;
}

/**
 * Merge target defaults with explicit caller overrides. Precedence: caller >
 * target > profile. An `undefined` override never clobbers a default.
 *
 * A defaulted effort is dropped when the final agy model already pins its
 * tier (e.g. caller overrides `model: "gemini-4-neon-low"`). An EXPLICIT
 * caller effort against such a model throws instead of being silently
 * dropped.
 */
export function resolveTargetOptions(
  target: ProfileTarget,
  overrides: TargetOverrides = {},
  profile?: Pick<TaskProfile, "kind">,
): ResolvedTargetOptions {
  const model = overrides.model ?? target.model;
  if (overrides.effort !== undefined && agyModelPinsEffort(target.adapter, model)) {
    throw new TypeError(
      `agy model ${JSON.stringify(model)} already pins its effort tier; pass a model with the wanted tier instead of effort ${JSON.stringify(overrides.effort)}`,
    );
  }
  const t: ProfileTarget = { adapter: target.adapter };
  const account = overrides.account ?? target.account;
  if (account !== undefined) t.account = account;
  if (model !== undefined) t.model = model;
  const effort = overrides.effort ?? target.effort;
  if (effort !== undefined) t.effort = effort;
  const kind = overrides.kind ?? target.kind ?? profile?.kind;
  if (kind !== undefined) t.kind = kind;
  const serviceTier = overrides.serviceTier ?? target.serviceTier;
  if (serviceTier !== undefined) t.serviceTier = serviceTier;
  const merged = normalizeTarget(t);
  const { weight: _weight, ...opts } = merged;
  return opts;
}
