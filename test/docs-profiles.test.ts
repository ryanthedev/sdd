import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { discoverAdapters } from "../src/adapters/discover.ts";
import { resolveWorkUnit } from "../src/adapters/types.ts";
import { DEFAULT_TASK_PROFILES, ROUTING_MODES } from "../src/lib/task-profiles.ts";
import type { AdapterModalities } from "../src/types.ts";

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

const MODALITY_KEYS: readonly (keyof AdapterModalities)[] = ["image", "pdf", "audio", "video"];

test("reference documents AdapterModalities, media inputs, and the per-kind modality table", () => {
  const ref = read(REF);
  expect(ref).toContain("### Input modalities (`AdapterModalities`)");
  for (const m of MODALITY_KEYS) expect(ref).toContain(`\`${m}\``);
  for (const k of ["`images[]`", "`audio[]`", "`video[]`", "`unsupported_modality`", "`supporting`", "adapter#kind"]) {
    expect(ref).toContain(k);
  }
  // Parse the modality table: first cell names `adapter`, `adapter#kind`, or
  // `adapter` (`kindA` and `kindB`) / (both kinds); a bare adapter means its
  // default kind. Every capability must map to a row whose flags cell lists
  // exactly what it declares (none → the row says "refused").
  const section = ref.slice(ref.indexOf("### Input modalities"), ref.indexOf("### What pays for what"));
  const cells = new Map<string, string>();
  for (const line of section.split("\n").filter((l) => l.startsWith("| `"))) {
    const [, first = "", flagsCell = ""] = line.split("|");
    const [head = "", paren = ""] = first.split("(");
    const kinds = [...paren.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? "");
    for (const tok of [...head.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? "")) {
      if (tok.includes("#")) cells.set(tok, flagsCell);
      else if (paren.includes("both kinds")) cells.set(`${tok}#*`, flagsCell);
      else if (kinds.length > 0) for (const k of kinds) cells.set(`${tok}#${k}`, flagsCell);
      else cells.set(`${tok}#default`, flagsCell);
    }
  }
  for (const a of discoverAdapters(join(root, "src/adapters"))) {
    for (const kind of Object.keys(a.capabilities)) {
      const unit = resolveWorkUnit(a, kind);
      if ("error" in unit) continue;
      const flags = MODALITY_KEYS.filter((m) => unit.modalities?.[m] === true);
      const cell = cells.get(`${a.name}#${kind}`) ?? cells.get(`${a.name}#*`);
      if (flags.length === 0) {
        if (cell !== undefined) expect(cell, `${a.name}#${kind} declares no modalities`).toContain("none");
        continue;
      }
      expect(cell, `modality row for ${a.name}#${kind}`).toBeDefined();
      for (const m of MODALITY_KEYS) {
        if (flags.includes(m)) expect(cell!, `${a.name}#${kind} declares ${m}`).toContain(`\`${m}\``);
        else expect(cell!, `${a.name}#${kind} does not declare ${m}`).not.toContain(`\`${m}\``);
      }
    }
  }
});

test("reference documents the list_adapters modality output", () => {
  const ref = read(REF);
  expect(ref).toContain("`list_adapters` reports each adapter's harness-level `modalities`");
  expect(ref).toContain(`modalities: ${MODALITY_KEYS.join(", ")}`);
  const toolRow = ref.split("\n").find((l) => l.startsWith("| `list_adapters` |"));
  expect(toolRow).toContain("`modalities`");
});

test("CLAUDE.md, SKILL and recipes cover modalities, media inputs, and multimodal profiles", () => {
  const claude = read("CLAUDE.md");
  for (const k of ["AdapterModalities", "`images[]`/`audio[]`/`video[]`", "unsupported_modality", "list_adapters", "`visual`", "`transcribe`"]) {
    expect(claude).toContain(k);
  }
  const skill = read(SKILL);
  expect(skill).toContain("images?, audio?, video?");
  expect(skill).toContain("AdapterModalities");
  expect(skill).toContain("unsupported_modality");
  const recipes = read(RECIPES);
  expect(recipes).toContain("AdapterModalities");
  expect(recipes).toContain("unsupported_modality");
  for (const name of ["visual", "audio", "video", "transcribe"]) {
    expect(DEFAULT_TASK_PROFILES[name], `built-in profile ${name}`).toBeDefined();
    for (const doc of [skill, recipes]) expect(doc).toContain(`profile:"${name}"`);
  }
  expect(skill).toContain('images:["');
  expect(recipes).toContain('audio:["');
  expect(recipes).toContain('video:["');
});
