import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

const DOC_FILES = [
  "CLAUDE.md",
  "README.md",
  "docs/reference.md",
  "docs/code-standards.md",
  "agents/codex-reviewer.md",
  "skills/subagent-driven-development/SKILL.md",
  "skills/subagent-driven-development/references/harnesses.md",
  "skills/subagent-driven-development/references/recipes.md",
] as const;

test("updated docs explain native permissions and read_only_removed", () => {
  for (const file of [
    "CLAUDE.md",
    "README.md",
    "docs/reference.md",
    "agents/codex-reviewer.md",
    "skills/subagent-driven-development/SKILL.md",
    "skills/subagent-driven-development/references/harnesses.md",
  ]) {
    const content = read(file);
    expect(content, `${file} should mention read_only_removed`).toContain("read_only_removed");
    expect(content, `${file} should describe native permissions or sandbox`).toMatch(/native|sandbox/i);
  }
});

test("review instruction is documented as an advisory instruction, not enforcement", () => {
  for (const file of [
    "docs/reference.md",
    "agents/codex-reviewer.md",
    "skills/subagent-driven-development/SKILL.md",
    "skills/subagent-driven-development/references/harnesses.md",
    "skills/subagent-driven-development/references/recipes.md",
  ]) {
    expect(read(file), `${file} should call review prompt an instruction, not enforcement`).toMatch(
      /instruction,\s*not enforcement/i,
    );
  }
});

test("denial reporting is documented in reference and skill docs", () => {
  expect(read("docs/reference.md")).toContain("read_file");
  expect(read("skills/subagent-driven-development/SKILL.md")).toContain("permission denied for");
  expect(read("skills/subagent-driven-development/SKILL.md")).toContain("available paths:");
  expect(read("skills/subagent-driven-development/references/harnesses.md")).toContain("permission denied for");
});

test("no prompt-pasting advice remains in code or SDD docs", () => {
  for (const file of [...DOC_FILES, "src/adapters/agy.ts", "src/tools/dispatch.ts"]) {
    expect(read(file), `${file} must not advise pasting diffs/files into prompts`).not.toMatch(
      /paste the diff|paste.*into the prompt|or paste/i,
    );
  }
});

test("no active doc advises using readOnly: true or --read-only as a working feature", () => {
  for (const file of DOC_FILES) {
    const content = read(file);
    expect(content, `${file} must not recommend readOnly: true`).not.toMatch(/pass `readOnly:\s*true`|readOnly:\s*true/i);
    expect(content, `${file} must not show --read-only in a runnable example`).not.toMatch(
      /sdd session turn[^\n]*--read-only/,
    );
  }
});
