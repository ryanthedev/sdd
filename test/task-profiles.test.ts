import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_ROUTER_CONFIG } from "../src/lib/credit-policy.ts";
import {
  DEFAULT_TASK_PROFILES,
  EFFORT_LEVELS,
  LEGACY_ROUTE_ORDER_TASKS,
  agyModelPinsEffort,
  applyExcludeFilter,
  computeWeightedDeficitRank,
  effectiveWeight,
  getTaskProfile,
  mergeTaskProfiles,
  normalizeTarget,
  parseGlobalWeights,
  parseRoutingMode,
  resolveTargetOptions,
  resolveTaskProfile,
  targetKey,
  type ProfileTarget,
  type TaskProfile,
} from "../src/lib/task-profiles.ts";
import * as claude from "../src/adapters/claude.ts";
import * as codex from "../src/adapters/codex.ts";
import * as agy from "../src/adapters/agy.ts";

const adapterNames = (p: TaskProfile | undefined) => (p ? p.targets.map((t) => t.adapter) : []);
const AGY_SUFFIX = /-(low|medium|high|xhigh)$/;

function assertNoRedundantAgyEffort(profiles: Record<string, TaskProfile>) {
  for (const p of Object.values(profiles)) {
    for (const t of p.targets) {
      if (t.adapter === "agy" && t.model !== undefined && AGY_SUFFIX.test(t.model)) {
        expect(Object.hasOwn(t, "effort")).toBe(false);
      }
    }
  }
}

describe("purity", () => {
  test("module has no I/O, spawning, or randomness", () => {
    const src = readFileSync(join(import.meta.dir, "..", "src", "lib", "task-profiles.ts"), "utf8");
    for (const banned of ["node:fs", "node:child_process", "child_process", "spawn", "Bun.", "Math.random", "readFile", "writeFile", "Date.now"]) {
      expect(src.includes(banned)).toBe(false);
    }
    expect(/^import\s+(?!type)/m.test(src)).toBe(false);
  });
});

describe("DEFAULT_TASK_PROFILES", () => {
  test("defines exactly the built-in profile names", () => {
    expect(Object.keys(DEFAULT_TASK_PROFILES).sort()).toEqual(
      ["audio", "code", "deep", "default", "fast", "image", "review", "spec", "transcribe", "video", "vision", "visual"].sort(),
    );
    for (const [k, p] of Object.entries(DEFAULT_TASK_PROFILES)) {
      expect(p.name).toBe(k);
      expect(p.targets.length).toBeGreaterThan(0);
    }
  });

  test("legacy task profiles keep DEFAULT_ROUTER_CONFIG.routeOrder adapter order", () => {
    for (const task of LEGACY_ROUTE_ORDER_TASKS) {
      expect(adapterNames(DEFAULT_TASK_PROFILES[task])).toEqual(DEFAULT_ROUTER_CONFIG.routeOrder[task]);
    }
  });

  test("uses verified late-2026 model ids", () => {
    const models = new Set<string>();
    for (const p of Object.values(DEFAULT_TASK_PROFILES)) for (const t of p.targets) if (t.model) models.add(`${t.adapter}:${t.model}`);
    const allowed = new Set([
      "claude:opus",
      "claude:sonnet",
      "claude:haiku",
      "codex:gpt-6.3-astra",
      "codex:gpt-6-luna",
      "agy:gemini-4-neon-low",
      "agy:gemini-4-neon-medium",
      "agy:gemini-4-neon-high",
      "agy:gemini-4-neon-xhigh",
      "agy:gemini-helium-low",
      "agy:gemini-4-carbon-high",
    ]);
    for (const m of models) expect(allowed.has(m)).toBe(true);
    expect(DEFAULT_TASK_PROFILES.fast?.targets.map((t) => t.model)).toEqual(["haiku", "gpt-6-luna", "gemini-helium-low"]);
    expect(DEFAULT_TASK_PROFILES.vision?.targets).toEqual([{ adapter: "agy", model: "gemini-4-carbon-high", kind: "vision" }]);
  });

  test("no agy default target carries a redundant effort", () => {
    assertNoRedundantAgyEffort({ ...DEFAULT_TASK_PROFILES });
    for (const p of Object.values(DEFAULT_TASK_PROFILES)) for (const t of p.targets) if (t.adapter === "agy") expect(t.effort).toBeUndefined();
  });

  test("default efforts are within each adapter's own allowlist", () => {
    const allow: Record<string, readonly string[]> = {
      claude: claude.effortLevels,
      codex: codex.effortLevels,
      agy: agy.effortLevels,
    };
    for (const p of Object.values(DEFAULT_TASK_PROFILES)) {
      for (const t of p.targets) {
        if (t.effort === undefined) continue;
        expect(allow[t.adapter]).toBeDefined();
        expect(allow[t.adapter]?.includes(t.effort)).toBe(true);
      }
    }
  });

  test("review is read-only; vision and image set their kinds; image has no readOnly", () => {
    expect(DEFAULT_TASK_PROFILES.review?.readOnly).toBe(true);
    expect(DEFAULT_TASK_PROFILES.vision?.kind).toBe("vision");
    expect(DEFAULT_TASK_PROFILES.image?.kind).toBe("image");
    for (const t of DEFAULT_TASK_PROFILES.image?.targets ?? []) {
      expect(t.kind).toBe("image");
      expect(t.readOnly).toBeUndefined();
    }
    expect(adapterNames(DEFAULT_TASK_PROFILES.image)).toEqual(["codex", "agy"]);
  });

  test("no default target carries an explicit weight", () => {
    for (const p of Object.values(DEFAULT_TASK_PROFILES)) for (const t of p.targets) expect(t.weight).toBeUndefined();
  });
});

describe("normalizeTarget / agyModelPinsEffort", () => {
  test("strips effort on suffixed agy models only", () => {
    for (const suf of ["low", "medium", "high", "xhigh"]) {
      expect(agyModelPinsEffort("agy", `gemini-4-neon-${suf}`)).toBe(true);
      expect(Object.hasOwn(normalizeTarget({ adapter: "agy", model: `gemini-4-neon-${suf}`, effort: "max" }), "effort")).toBe(false);
    }
    expect(agyModelPinsEffort("agy", "gemini-4-neon")).toBe(false);
    expect(agyModelPinsEffort("agy", undefined)).toBe(false);
    expect(agyModelPinsEffort("codex", "something-high")).toBe(false);
    expect(normalizeTarget({ adapter: "agy", model: "gemini-4-neon", effort: "high" }).effort).toBe("high");
    expect(normalizeTarget({ adapter: "agy", effort: "high" }).effort).toBe("high");
  });

  test("omits undefined keys", () => {
    expect(normalizeTarget({ adapter: "claude", model: undefined })).toEqual({ adapter: "claude" });
    expect(Object.keys(normalizeTarget({ adapter: "claude", model: undefined }))).toEqual(["adapter"]);
  });
});

describe("mergeTaskProfiles", () => {
  test("non-object / empty input returns defaults", () => {
    for (const raw of [null, undefined, 42, "x", [], {}]) {
      expect(mergeTaskProfiles(raw)).toEqual({ ...DEFAULT_TASK_PROFILES });
    }
  });

  test("returns deep copies; mutation never touches defaults", () => {
    const snapshot = JSON.stringify(DEFAULT_TASK_PROFILES);
    const merged = mergeTaskProfiles({});
    merged.default!.targets[0]!.model = "mutated";
    merged.default!.targets.push({ adapter: "grok" });
    merged.review!.readOnly = false;
    expect(JSON.stringify(DEFAULT_TASK_PROFILES)).toBe(snapshot);
    const merged2 = mergeTaskProfiles({ routeOrder: { review: ["claude"] } });
    merged2.review!.targets[0]!.effort = "low";
    expect(JSON.stringify(DEFAULT_TASK_PROFILES)).toBe(snapshot);
  });

  test("legacy routeOrder-only config yields exactly that adapter order", () => {
    const raw = {
      routeOrder: {
        default: ["codex", "claude"],
        review: ["agy", "grok", "codex"],
        code: ["agy"],
        spec: [" claude ", "", "codex", "claude"],
      },
    };
    const merged = mergeTaskProfiles(raw);
    expect(adapterNames(merged.default)).toEqual(["codex", "claude"]);
    expect(adapterNames(merged.review)).toEqual(["agy", "grok", "codex"]);
    expect(adapterNames(merged.code)).toEqual(["agy"]);
    expect(adapterNames(merged.spec)).toEqual(["claude", "codex"]);
    // Known adapters keep their default target options; unknown ones are bare.
    expect(merged.review?.targets[1]).toEqual({ adapter: "grok" });
    expect(merged.review?.targets[2]).toEqual(DEFAULT_TASK_PROFILES.review!.targets[0]!);
    expect(merged.review?.readOnly).toBe(true);
    // Non-legacy profiles are untouched.
    for (const k of ["fast", "deep", "vision", "image"]) expect(merged[k]).toEqual(DEFAULT_TASK_PROFILES[k]!);
    // And ranking is strict profile order (no weights).
    for (const task of LEGACY_ROUTE_ORDER_TASKS) {
      const ranked = computeWeightedDeficitRank({ targets: merged[task]!.targets, globalWeights: parseGlobalWeights(raw), routingMode: parseRoutingMode(raw) });
      expect(ranked.map((r) => r.target.adapter)).toEqual(adapterNames(merged[task]));
    }
  });

  test("legacy routeOrder for non-legacy names and empty lists is ignored", () => {
    const merged = mergeTaskProfiles({ routeOrder: { fast: ["grok"], default: [], review: "codex" } });
    expect(merged.fast).toEqual(DEFAULT_TASK_PROFILES.fast!);
    expect(merged.default).toEqual(DEFAULT_TASK_PROFILES.default!);
    expect(merged.review).toEqual(DEFAULT_TASK_PROFILES.review!);
  });

  test("explicit profiles beat legacy routeOrder", () => {
    const merged = mergeTaskProfiles({
      routeOrder: { review: ["claude", "codex"] },
      profiles: { review: { targets: [{ adapter: "agy", model: "gemini-4-neon-high" }] } },
    });
    expect(merged.review?.targets).toEqual([{ adapter: "agy", model: "gemini-4-neon-high" }]);
    expect(merged.review?.readOnly).toBe(true);
  });

  test("user profiles add new names and override scalars", () => {
    const warnings: string[] = [];
    const merged = mergeTaskProfiles(
      {
        profiles: {
          cheap: { description: "  cheap stuff ", targets: ["kimi", { adapter: "qwen", weight: 2 }] },
          deep: { description: "custom deep", readOnly: true },
          vision: { kind: "vision2" },
          bogus: "nope",
          empty: { targets: [] },
        },
      },
      warnings,
    );
    expect(merged.cheap).toEqual({ name: "cheap", description: "cheap stuff", targets: [{ adapter: "kimi" }, { adapter: "qwen", weight: 2 }] });
    expect(merged.deep?.targets).toEqual(DEFAULT_TASK_PROFILES.deep!.targets);
    expect(merged.deep?.description).toBe("custom deep");
    expect(merged.deep?.readOnly).toBe(true);
    expect(merged.vision?.kind).toBe("vision2");
    expect(merged.bogus).toBeUndefined();
    expect(merged.empty).toBeUndefined();
    expect(warnings.some((w) => w.includes("profiles.bogus"))).toBe(true);
    expect(warnings.some((w) => w.includes("profiles.empty"))).toBe(true);
  });

  test("invalid target fields are dropped with warnings, never thrown", () => {
    const warnings: string[] = [];
    const merged = mergeTaskProfiles(
      {
        profiles: {
          x: {
            targets: [
              42,
              { model: "no-adapter" },
              { adapter: "codex", effort: "turbo", weight: -1, readOnly: "yes", serviceTier: "priority" },
              { adapter: "codex", weight: Number.NaN },
              { adapter: "codex", weight: Number.POSITIVE_INFINITY },
              { adapter: "claude", weight: 0 },
            ],
          },
        },
      },
      warnings,
    );
    expect(merged.x?.targets).toEqual([
      { adapter: "codex", serviceTier: "priority" },
      { adapter: "codex" },
      { adapter: "codex" },
      { adapter: "claude", weight: 0 },
    ]);
    expect(warnings.length).toBeGreaterThanOrEqual(6);
  });

  test("user agy targets never carry a redundant effort", () => {
    const warnings: string[] = [];
    const merged = mergeTaskProfiles(
      {
        profiles: {
          a: {
            targets: [
              { adapter: "agy", model: "gemini-4-neon-low", effort: "high" },
              { adapter: "agy", model: "gemini-4-hydrogen-xhigh", effort: "max" },
              { adapter: "agy", model: "gemini-4-neon", effort: "high" },
            ],
          },
        },
      },
      warnings,
    );
    assertNoRedundantAgyEffort(merged);
    expect(merged.a?.targets[2]?.effort).toBe("high");
    expect(warnings.filter((w) => w.includes("pins its effort")).length).toBe(2);
  });
});

describe("parseGlobalWeights / parseRoutingMode", () => {
  test("weights keep only non-negative finite numbers", () => {
    const warnings: string[] = [];
    expect(parseGlobalWeights({ weights: { claude: 2, codex: 0, agy: -1, grok: "3", kimi: Number.NaN, " ": 1, "codex:gpt-6-luna": 0.5 } }, warnings)).toEqual({
      claude: 2,
      codex: 0,
      "codex:gpt-6-luna": 0.5,
    });
    expect(warnings.length).toBe(3);
    expect(parseGlobalWeights(null)).toEqual({});
    expect(parseGlobalWeights({ weights: [1] })).toEqual({});
  });

  test("routingMode defaults to auto", () => {
    expect(parseRoutingMode({})).toBe("auto");
    expect(parseRoutingMode(null)).toBe("auto");
    expect(parseRoutingMode({ routingMode: "bogus" })).toBe("auto");
    expect(parseRoutingMode({ routingMode: "priority" })).toBe("priority");
    expect(parseRoutingMode({ routingMode: "weighted" })).toBe("weighted");
  });
});

describe("effectiveWeight", () => {
  test("precedence: target > adapter:model > adapter > 1", () => {
    const g = { codex: 3, "codex:gpt-6-luna": 5 };
    expect(effectiveWeight({ adapter: "codex", model: "gpt-6-luna", weight: 7 }, g)).toBe(7);
    expect(effectiveWeight({ adapter: "codex", model: "gpt-6-luna" }, g)).toBe(5);
    expect(effectiveWeight({ adapter: "codex", model: "gpt-6.3-astra" }, g)).toBe(3);
    expect(effectiveWeight({ adapter: "codex" }, g)).toBe(3);
    expect(effectiveWeight({ adapter: "claude" }, g)).toBe(1);
    expect(effectiveWeight({ adapter: "claude" })).toBe(1);
  });

  test("0 is honored; invalid values fall through instead of becoming 0", () => {
    expect(effectiveWeight({ adapter: "claude", weight: 0 }, { claude: 4 })).toBe(0);
    expect(effectiveWeight({ adapter: "claude" }, { claude: 0 })).toBe(0);
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(effectiveWeight({ adapter: "claude", weight: bad }, { claude: 4 })).toBe(4);
      expect(effectiveWeight({ adapter: "claude", weight: bad })).toBe(1);
      expect(effectiveWeight({ adapter: "claude" }, { claude: bad })).toBe(1);
    }
  });
});

describe("computeWeightedDeficitRank", () => {
  const T: ProfileTarget[] = [{ adapter: "claude" }, { adapter: "codex" }, { adapter: "agy" }];
  const order = (r: ReturnType<typeof computeWeightedDeficitRank>) => r.map((x) => x.target.adapter);

  test("unweighted auto keeps strict profile order regardless of counts", () => {
    expect(order(computeWeightedDeficitRank({ targets: T, recentCounts: { claude: 100, codex: 0, agy: 5 } }))).toEqual(["claude", "codex", "agy"]);
  });

  test("priority mode keeps strict order even with weights", () => {
    const r = computeWeightedDeficitRank({
      targets: T,
      recentCounts: { claude: 100 },
      globalWeights: { agy: 10 },
      routingMode: "priority",
    });
    expect(order(r)).toEqual(["claude", "codex", "agy"]);
  });

  test("weighted mode with equal weights round-robins by deficit", () => {
    const r = computeWeightedDeficitRank({ targets: T, recentCounts: { claude: 2, codex: 1, agy: 0 }, routingMode: "weighted" });
    expect(order(r)).toEqual(["agy", "codex", "claude"]);
    const first = r[0]!;
    expect(first.targetShare).toBeCloseTo(1 / 3);
    expect(first.actualShare).toBe(0);
    expect(first.deficit).toBeCloseTo(1 / 3);
  });

  test("auto with explicit weights ranks by deficit", () => {
    // weights 3:1:1 → target 60/20/20; counts 6/1/3 → actual 60/10/30.
    const r = computeWeightedDeficitRank({ targets: T, recentCounts: { claude: 6, codex: 1, agy: 3 }, globalWeights: { claude: 3 } });
    expect(order(r)).toEqual(["codex", "claude", "agy"]);
  });

  test("zero counts: higher weight first, then profile order", () => {
    const r = computeWeightedDeficitRank({ targets: T, globalWeights: { agy: 2 } });
    expect(order(r)).toEqual(["agy", "claude", "codex"]);
  });

  test("exact ties fall back to profile order (no float noise)", () => {
    // weights 0.1/0.2 with counts 1/2 → identical deficits (0).
    const targets: ProfileTarget[] = [
      { adapter: "a", weight: 0.1 },
      { adapter: "b", weight: 0.2 },
      { adapter: "c", weight: 0.3 },
    ];
    const r = computeWeightedDeficitRank({ targets, recentCounts: { a: 1, b: 2, c: 3 } });
    // All deficits zero → higher weight first.
    expect(order(r)).toEqual(["c", "b", "a"]);
    const same: ProfileTarget[] = [
      { adapter: "x", weight: 0.1 },
      { adapter: "y", weight: 0.1 },
    ];
    expect(order(computeWeightedDeficitRank({ targets: same, recentCounts: { x: 3, y: 3 } }))).toEqual(["x", "y"]);
  });

  test("weight 0 excludes a target in every mode", () => {
    const targets: ProfileTarget[] = [{ adapter: "claude", weight: 0 }, { adapter: "codex" }, { adapter: "agy" }];
    for (const routingMode of ["auto", "priority", "weighted"] as const) {
      expect(order(computeWeightedDeficitRank({ targets, routingMode }))).not.toContain("claude");
    }
    expect(order(computeWeightedDeficitRank({ targets: T, globalWeights: { codex: 0 }, routingMode: "priority" }))).toEqual(["claude", "agy"]);
  });

  test("all-zero weights return [] without NaN", () => {
    expect(computeWeightedDeficitRank({ targets: T, globalWeights: { claude: 0, codex: 0, agy: 0 }, recentCounts: { claude: 1 } })).toEqual([]);
    expect(computeWeightedDeficitRank({ targets: [] })).toEqual([]);
  });

  test("counts of excluded targets don't affect shares; invalid counts read as 0", () => {
    const r = computeWeightedDeficitRank({
      targets: T,
      globalWeights: { claude: 0 },
      recentCounts: { claude: 1000, codex: 1, agy: Number.NaN },
      routingMode: "weighted",
    });
    expect(order(r)).toEqual(["agy", "codex"]);
    const codexR = r.find((x) => x.target.adapter === "codex")!;
    expect(codexR.actualShare).toBe(1);
    for (const x of r) {
      expect(Number.isFinite(x.deficit)).toBe(true);
      expect(Number.isFinite(x.targetShare)).toBe(true);
    }
  });

  test("counts are keyed by targetKey so same-adapter targets are distinct", () => {
    const targets: ProfileTarget[] = [
      { adapter: "codex", model: "gpt-6.3-astra" },
      { adapter: "codex", model: "gpt-6-luna" },
    ];
    const r = computeWeightedDeficitRank({ targets, recentCounts: { "codex:gpt-6.3-astra": 4, "codex:gpt-6-luna": 1 }, routingMode: "weighted" });
    expect(r.map((x) => x.target.model)).toEqual(["gpt-6-luna", "gpt-6.3-astra"]);
    expect(r.map((x) => x.index)).toEqual([1, 0]);
  });

  test("deterministic: repeated calls return identical output and never mutate input", () => {
    const targets: ProfileTarget[] = [
      { adapter: "claude", weight: 2 },
      { adapter: "codex", weight: 1 },
      { adapter: "agy", weight: 1 },
    ];
    const counts = { claude: 3, codex: 2, agy: 1 };
    const before = JSON.stringify(targets);
    const first = JSON.stringify(computeWeightedDeficitRank({ targets, recentCounts: counts }));
    for (let i = 0; i < 50; i++) expect(JSON.stringify(computeWeightedDeficitRank({ targets, recentCounts: counts }))).toBe(first);
    expect(JSON.stringify(targets)).toBe(before);
  });

  test("simulated routing converges to target shares", () => {
    const targets: ProfileTarget[] = [
      { adapter: "claude", weight: 3 },
      { adapter: "codex", weight: 1 },
    ];
    const counts: Record<string, number> = { claude: 0, codex: 0 };
    for (let i = 0; i < 400; i++) {
      const pick = computeWeightedDeficitRank({ targets, recentCounts: counts })[0]!;
      const key = targetKey(pick.target);
      counts[key] = (counts[key] ?? 0) + 1;
    }
    expect(counts.claude).toBe(300);
    expect(counts.codex).toBe(100);
  });
});

describe("lookup, exclude and override helpers", () => {
  test("targetKey", () => {
    expect(targetKey({ adapter: "codex" })).toBe("codex");
    expect(targetKey({ adapter: "codex", model: "gpt-6-luna" })).toBe("codex:gpt-6-luna");
    expect(targetKey({ adapter: "agy", kind: "image" })).toBe("agy#image");
    expect(targetKey({ adapter: "agy", kind: "default", model: "m" })).toBe("agy:m");
    expect(targetKey({ adapter: "agy", kind: "vision", model: "gemini-4-carbon-high" })).toBe("agy#vision:gemini-4-carbon-high");
  });

  test("getTaskProfile / resolveTaskProfile", () => {
    const profiles = mergeTaskProfiles({});
    expect(getTaskProfile(profiles, "review")?.name).toBe("review");
    expect(getTaskProfile(profiles, "nope")).toBeUndefined();
    expect(getTaskProfile(profiles, "toString")).toBeUndefined();
    expect(resolveTaskProfile(profiles, "nope")?.name).toBe("default");
    expect(resolveTaskProfile(profiles, undefined)?.name).toBe("default");
    expect(resolveTaskProfile(profiles, "deep")?.name).toBe("deep");
    expect(resolveTaskProfile({}, "deep")).toBeUndefined();
  });

  test("applyExcludeFilter matches adapter, adapter:model, and targetKey", () => {
    const targets: ProfileTarget[] = [
      { adapter: "claude", model: "opus" },
      { adapter: "codex", model: "gpt-6-luna" },
      { adapter: "codex", model: "gpt-6.3-astra" },
      { adapter: "agy", kind: "image" },
    ];
    expect(applyExcludeFilter(targets, ["claude"]).map(targetKey)).toEqual(["codex:gpt-6-luna", "codex:gpt-6.3-astra", "agy#image"]);
    expect(applyExcludeFilter(targets, ["codex:gpt-6-luna", " agy#image "]).map(targetKey)).toEqual(["claude:opus", "codex:gpt-6.3-astra"]);
    expect(applyExcludeFilter(targets, []).length).toBe(4);
    expect(applyExcludeFilter(targets, undefined)).toEqual(targets);
    const copy = applyExcludeFilter(targets, undefined);
    copy[0]!.model = "x";
    expect(targets[0]!.model).toBe("opus");
  });

  test("resolveTargetOptions: caller > target > profile; undefined never clobbers", () => {
    const review = DEFAULT_TASK_PROFILES.review!;
    const t = review.targets[0]!;
    expect(resolveTargetOptions(t, {}, review)).toEqual({ adapter: "codex", model: "gpt-6.3-astra", effort: "high", readOnly: true });
    expect(resolveTargetOptions(t, { model: undefined, effort: undefined, readOnly: undefined }, review)).toEqual({
      adapter: "codex",
      model: "gpt-6.3-astra",
      effort: "high",
      readOnly: true,
    });
    expect(resolveTargetOptions(t, { effort: "persistent", readOnly: false, serviceTier: "priority" }, review)).toEqual({
      adapter: "codex",
      model: "gpt-6.3-astra",
      effort: "persistent",
      readOnly: false,
      serviceTier: "priority",
    });
    expect(resolveTargetOptions({ adapter: "agy", kind: "vision", readOnly: false }, { kind: "image" }, { kind: "x", readOnly: true })).toEqual({
      adapter: "agy",
      kind: "image",
      readOnly: false,
    });
    expect(resolveTargetOptions({ adapter: "claude", weight: 3 })).toEqual({ adapter: "claude" });
  });

  test("resolveTargetOptions: agy effort invariant in both directions", () => {
    // Defaulted effort + caller overrides to a suffixed model → effort dropped.
    const r1 = resolveTargetOptions({ adapter: "agy", model: "gemini-4-neon", effort: "high" }, { model: "gemini-4-neon-low" });
    expect(r1).toEqual({ adapter: "agy", model: "gemini-4-neon-low" });
    expect(Object.hasOwn(r1, "effort")).toBe(false);
    // Suffixed default model + caller overrides to an unsuffixed one → caller effort applies.
    expect(resolveTargetOptions({ adapter: "agy", model: "gemini-4-neon-high" }, { model: "gemini-4-neon", effort: "max" })).toEqual({
      adapter: "agy",
      model: "gemini-4-neon",
      effort: "max",
    });
    // Explicit caller effort against a suffixed model is rejected loudly, not silently dropped.
    expect(() => resolveTargetOptions({ adapter: "agy", model: "gemini-4-neon-high" }, { effort: "low" })).toThrow(/pins its effort tier/);
    // Every default target, resolved with no overrides, still satisfies the invariant.
    for (const p of Object.values(DEFAULT_TASK_PROFILES)) {
      for (const t of p.targets) {
        const r = resolveTargetOptions(t, {}, p);
        if (r.adapter === "agy" && r.model && AGY_SUFFIX.test(r.model)) expect(Object.hasOwn(r, "effort")).toBe(false);
      }
    }
  });

  test("EFFORT_LEVELS mirrors the dispatch tool enum", () => {
    expect([...EFFORT_LEVELS]).toEqual(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
  });
});
