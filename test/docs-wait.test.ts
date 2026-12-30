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
const OUTCOMES = ["done", "failed", "timeout", "unknown_job", "daemon_unavailable", "daemon_restarted", "invalid_request"];

test("every wake-pattern doc names the exit codes, the job plane and the event stream", () => {
  for (const p of [REF, SKILL, RECIPES, "CLAUDE.md"]) {
    const text = read(p);
    expect(text, `${p} exit ${WAIT_EXIT_TIMEOUT}`).toContain(`\`${WAIT_EXIT_TIMEOUT}\``);
    for (const t of ["sdd wait", "SDD_JOB_PLANE=daemon", "/v1/events"]) expect(text, `${p}: ${t}`).toContain(t);
  }
});

test("reference sentence and recipe table pin each exit code to its meaning", () => {
  expect(read(REF)).toContain(
    `Exit codes: \`${WAIT_EXIT_DONE}\` all returned jobs done, \`${WAIT_EXIT_FAILED}\` at least one failed, ` +
      `\`${WAIT_EXIT_USAGE}\` usage error, unknown job id, or daemon unavailable or restarted, \`${WAIT_EXIT_TIMEOUT}\` overall timeout`,
  );
  const recipes = read(RECIPES);
  for (const [code, outcome] of [[WAIT_EXIT_DONE, "done"], [WAIT_EXIT_FAILED, "failed"], [WAIT_EXIT_USAGE, "unknown_job"], [WAIT_EXIT_TIMEOUT, "timeout"]] as const) {
    expect(recipes, `row ${code}`).toContain(`| \`${code}\` | \`${outcome}\``);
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

test("Omni native wakes are explicit, verified and recoverable", () => {
  for (const p of [REF, SKILL, RECIPES, "CLAUDE.md"]) {
    for (const term of ["Omni native threads do not wake when a background `sdd wait` exits", "LaunchAgent",
      "wakeOrigin: true", "paid turn", "sdd wake add", "sdd wake list", "sdd wake retry"]) {
      expect(read(p), p).toContain(term);
    }
  }
  for (const term of ["wake_unavailable", "local_plane", "missing_token", "invalid_token", "omni_unreachable",
    "storage_failure", "worker_unavailable", "origin_conflict", "unknown_notification", "X-Omni-Conv-Token",
    "pending", "sent", "confirmed", "failed", "expired", "interrupted", "24 hours"]) {
    expect(read(REF)).toContain(term);
  }
});
