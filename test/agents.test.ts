import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

function frontmatter(file: string): { fm: Record<string, string>; body: string } {
  const text = readFileSync(join(root, "agents", file), "utf8");
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!m) throw new Error(`${file}: no frontmatter`);
  const fm: Record<string, string> = {};
  for (const line of m[1]!.split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) fm[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { fm, body: m[2]! };
}

for (const [file, name] of [
  ["codex-builder.md", "codex-builder"],
  ["codex-reviewer.md", "codex-reviewer"],
] as const) {
  test(`agent ${name} has valid frontmatter and the sdd procedure`, () => {
    const { fm, body } = frontmatter(file);
    expect(fm.name).toBe(name);
    expect(fm.description!.length).toBeGreaterThan(40);
    expect(fm.model).toBe("sonnet");
    expect(fm.tools).toBeUndefined(); // inherit all, incl. mcp__plugin_sdd_sdd__*
    for (const tool of ["usage", "dispatch", "wait", "result"]) {
      expect(body).toContain(`mcp__plugin_sdd_sdd__${tool}`);
    }
    expect(body).toContain("git rev-parse HEAD");
    expect(body).toContain("git status --porcelain");
  });
}

test("plugin.json version is 0.24.0", () => {
  const v = JSON.parse(readFileSync(join(root, ".claude-plugin/plugin.json"), "utf8")).version;
  expect(v).toBe("0.24.0");
});

for (const file of ["codex-builder.md", "codex-reviewer.md"]) {
  test(`agent ${file} compares HEAD, covers untracked files, and gates on spend control`, () => {
    const { body } = frontmatter(file);
    expect(body).toContain("baselineHEAD");
    expect(body).toContain("git log");
    expect(body).toContain("--untracked-files=all");
    expect(body).toContain("git diff --stat <baselineHEAD>");
    expect(body).toContain("spendControlReached");
    expect(body).toContain("10080");
  });
}

test("agent decision-judge uses decide with a dry-run cost check across both decision providers", () => {
  const { fm, body } = frontmatter("decision-judge.md");
  expect(fm.name).toBe("decision-judge");
  expect(fm.description!.length).toBeGreaterThan(40);
  expect(fm.model).toBe("sonnet");
  expect(fm.tools).toBeUndefined();
  expect(body).toContain("mcp__plugin_sdd_sdd__decide");
  expect(body).toContain("dryRun: true");
  for (const t of ["gemini-decision-2", "gpt-6-luna", "gemini-decisions", "openai-decisions", "allowFallback", "requestPath", "maxCostUsd"]) {
    expect(body, t).toContain(t);
  }
  // decide is in-process: the judge must not wait on a job id.
  expect(body).not.toContain("mcp__plugin_sdd_sdd__wait");
  expect(body).toContain("never cut at a fixed probability");
});

test("agent spend-watch covers agy windows, warm QuotaPool state, and per-provider decision budgets", () => {
  const { fm, body } = frontmatter("spend-watch.md");
  expect(fm.name).toBe("spend-watch");
  expect(fm.model).toBe("haiku");
  for (const t of ["gemini-5h", "gemini-weekly", "third-party-5h", "third-party-weekly", "QuotaPool/<adapter>/getState", "/healthz",
    "gemini-decisions", "openai-decisions", "dryRun: true", "budget.limits", "budget.spend", "pollIntervalMs"]) {
    expect(body, t).toContain(t);
  }
});

test("no doc or agent still points at the removed gemini adapter scripts or gemini-judge", () => {
  for (const p of ["agents/spend-watch.md", "agents/decision-judge.md", "docs/usage-contract.md", "docs/reference.md", "README.md", "CLAUDE.md"]) {
    const text = readFileSync(join(root, p), "utf8");
    expect(text, p).not.toContain("gemini-judge");
    expect(text, p).not.toContain("SDD_GEMINI_USAGE:{");
    expect(text, p).not.toMatch(/Enforced by `gemini-(decide|vision)\.ts`/);
  }
});
