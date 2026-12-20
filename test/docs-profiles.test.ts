import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_TASK_PROFILES, ROUTING_MODES } from "../src/lib/task-profiles.ts";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

const REF = "docs/reference.md";
const SKILL = "skills/subagent-driven-development/SKILL.md";
const RECIPES = "skills/subagent-driven-development/references/recipes.md";

test("reference documents every built-in profile with its exact models", () => {
  const ref = read(REF);
  for (const p of Object.values(DEFAULT_TASK_PROFILES)) {
    const row = ref.split("\n").find((l) => l.startsWith(`| \`${p.name}\` |`));
    expect(row, `profile row for ${p.name}`).toBeDefined();
    for (const t of p.targets) {
      expect(row!).toContain(t.model !== undefined ? `${t.adapter}:${t.model}` : `\`${t.adapter}\``);
      if (t.effort !== undefined) expect(row!).toContain(`\`${t.effort}\``);
    }
  }
});

test("fast profile's agy target is gemini-helium-low and the docs say so", () => {
  const agy = DEFAULT_TASK_PROFILES.fast?.targets.find((t) => t.adapter === "agy");
  expect(agy?.model).toBe("gemini-helium-low");
  expect(agy?.effort).toBeUndefined();
  for (const p of [REF, SKILL, RECIPES]) expect(read(p)).toContain("gemini-helium-low");
});

test("reference documents routing modes, router.json keys, and CLI flags", () => {
  const ref = read(REF);
  for (const m of ROUTING_MODES) expect(ref).toContain(`\`${m}\``);
  for (const k of ['"profiles"', '"weights"', '"routingMode"', '"routeOrder"', '"pacing"', '"enabled"', '"disabled"', '"billingTier"']) {
    expect(ref).toContain(k);
  }
  for (const f of ["sdd profiles", "--profile", "--exclude", "--panel", "--commit", "route-history.jsonl"]) {
    expect(ref).toContain(f);
  }
});

test("CLAUDE.md, SKILL and recipes cover profile usage on dispatch and ensemble", () => {
  const claude = read("CLAUDE.md");
  expect(claude).toContain("src/lib/task-profiles.ts");
  expect(claude).toContain("route-history.jsonl");
  const skill = read(SKILL);
  expect(skill).toContain('dispatch(adapter:"auto", profile:');
  expect(skill).toContain('ensemble(profile:"review"');
  expect(skill).toContain("exclude?");
  expect(read(RECIPES)).toContain('ensemble(profile:"review"');
});
