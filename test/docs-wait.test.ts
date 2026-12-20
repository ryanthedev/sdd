/**
 * Doc contract for the non-blocking wake pattern: the `sdd wait` exit codes
 * documented in the reference, CLAUDE.md, SKILL and recipes match the CLI's
 * constants, and the docs name the job-plane opt-in and the event stream.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WAIT_EXIT_DONE, WAIT_EXIT_FAILED, WAIT_EXIT_TIMEOUT, WAIT_EXIT_USAGE } from "../src/cli/wait.ts";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const REF = "docs/reference.md";
const SKILL = "skills/subagent-driven-development/SKILL.md";
const RECIPES = "skills/subagent-driven-development/references/recipes.md";
const CODES = [WAIT_EXIT_DONE, WAIT_EXIT_FAILED, WAIT_EXIT_USAGE, WAIT_EXIT_TIMEOUT];
const OUTCOMES = ["done", "failed", "timeout", "unknown_job", "daemon_unavailable", "daemon_restarted", "invalid_request"];

test("every wake-pattern doc names the exit codes, the job plane and the event stream", () => {
  for (const p of [REF, SKILL, RECIPES, "CLAUDE.md"]) {
    const text = read(p);
    for (const c of CODES) expect(text, `${p} exit ${c}`).toContain(`\`${c}\``);
    for (const t of ["sdd wait", "SDD_JOB_PLANE=daemon", "/v1/events"]) expect(text, `${p}: ${t}`).toContain(t);
  }
});

test("reference and recipe list every sdd wait --json outcome", () => {
  for (const p of [REF, RECIPES]) {
    const text = read(p);
    for (const o of OUTCOMES) expect(text, `${p} outcome ${o}`).toContain(`\`${o}\``);
  }
});

test("SKILL teaches the background wake and links recipe 6", () => {
  const skill = read(SKILL);
  expect(skill).toContain("sdd wait --json");
  expect(skill).toContain("End your turn");
  expect(skill).toContain("references/recipes.md#6-wake-dont-block");
  expect(read(RECIPES)).toContain("## 6. Wake, don't block");
});

test("CLAUDE.md documents the Host/Origin guard and no fallback after send", () => {
  const claude = read("CLAUDE.md");
  for (const t of ["Host/Origin", "forbidden_remote_client", "never falls back after send", "dispatch_outcome_unknown"]) {
    expect(claude, t).toContain(t);
  }
});
