import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseLimits } from "../src/adapters/agy.ts";
import { DAEMON_SERVICE_NAMES } from "../src/daemon/client.ts";
import {
  DAEMON_QUOTA_ADAPTERS,
  RESTATE_LAUNCH_AGENT_LABEL,
  WORKER_LAUNCH_AGENT_LABEL,
} from "../src/daemon/manager.ts";
import { DEFAULT_DAEMON_CONFIG } from "../src/daemon/types.ts";
import { stepSchema } from "../src/tools/workflow.ts";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

const REF = "docs/reference.md";
const SKILL = "skills/subagent-driven-development/SKILL.md";
const RECIPES = "skills/subagent-driven-development/references/recipes.md";
const DAEMON_SUBCOMMANDS = ["start", "stop", "status", "install", "uninstall"] as const;
const ADMIN_UI = `http://${DEFAULT_DAEMON_CONFIG.host}:${DEFAULT_DAEMON_CONFIG.restateAdminPort}`;

test("reference documents the daemon architecture from the source constants", () => {
  const ref = read(REF);
  expect(ref).toContain("## Durable daemon (Restate)");
  expect(ref).toContain(DEFAULT_DAEMON_CONFIG.host);
  for (const port of [DEFAULT_DAEMON_CONFIG.workerPort, DEFAULT_DAEMON_CONFIG.restateIngressPort, DEFAULT_DAEMON_CONFIG.restateAdminPort]) {
    expect(ref).toContain(`\`${port}\``);
  }
  expect(ref).toContain(ADMIN_UI);
  for (const svc of DAEMON_SERVICE_NAMES) expect(ref, `service ${svc}`).toContain(`| \`${svc}\` |`);
  for (const sub of DAEMON_SUBCOMMANDS) expect(ref, `daemon ${sub}`).toContain(`\`sdd daemon ${sub}\``);
  for (const label of [RESTATE_LAUNCH_AGENT_LABEL, WORKER_LAUNCH_AGENT_LABEL]) expect(ref).toContain(label);
  for (const a of DAEMON_QUOTA_ADAPTERS) expect(ref).toContain(`\`${a}\``);
  for (const v of ["SDD_DAEMON_HOST", "SDD_WORKER_PORT", "SDD_RESTATE_URL", "SDD_RESTATE_ADMIN_URL"]) expect(ref).toContain(v);
});

test("reference documents session and workflow surfaces, CLI included", () => {
  const ref = read(REF);
  for (const t of ["sdd session turn", "sdd session status", "sdd session close", "sdd workflow status", "sdd signal <runId> <signalName> [jsonPayload]",
    "`mode: \"standalone\"`", "`daemon_unavailable`", "`waiting_signal`", "`waiting_quota`", "{{steps.<key>.summary}}", "{{signals.<name>}}"]) {
    expect(ref, t).toContain(t);
  }
  for (const option of stepSchema.options) {
    const kind = option.shape.kind.value;
    expect(ref, `workflow step kind ${kind}`).toContain(`| \`${kind}\` |`);
  }
});

test("agy live quota windows are documented wherever routing guidance lives", () => {
  const fixture = [
    "Gemini Models\tWeekly Limit Remaining\t60%\t2026-12-26T00:00:00Z",
    "Gemini Models\tFive Hour Limit Remaining\t80%\t2026-12-20T05:00:00Z",
    "Claude and GPT models\tWeekly Limit Remaining\t40%\t2026-12-26T00:00:00Z",
    "Claude and GPT models\tFive Hour Limit Remaining\t90%\t2026-12-20T05:00:00Z",
  ].join("\n");
  const names = parseLimits(fixture).windows.map((w) => w.name).sort();
  expect(names).toEqual(["gemini-5h", "gemini-weekly", "third-party-5h", "third-party-weekly"]);
  for (const p of [REF, SKILL, RECIPES, "CLAUDE.md"]) {
    const text = read(p);
    for (const n of names) expect(text, `${p} names ${n}`).toContain(n);
  }
  expect(read(RECIPES)).not.toContain("agy has no meter");
  expect(read(RECIPES)).toContain('usage(adapter:"agy")');
});

test("CLAUDE.md, SKILL and recipes cover the daemon, sessions, workflows and signals", () => {
  const claude = read("CLAUDE.md");
  for (const t of ["src/daemon/", ...DAEMON_SERVICE_NAMES, ADMIN_UI, "ctx.run"]) expect(claude, t).toContain(t);
  for (const p of [SKILL, RECIPES]) {
    const text = read(p);
    for (const t of ["sdd daemon start", ADMIN_UI, 'session(action:"turn"', 'workflow(action:"start"', 'workflow(action:"signal"', "sdd signal", 'onQuota:"wait"']) {
      expect(text, `${p}: ${t}`).toContain(t);
    }
  }
  expect(read(RECIPES)).toContain("## 4. Durable sessions and workflows");
  expect(read(SKILL)).toContain("references/recipes.md#4-durable-sessions-and-workflows");
});
