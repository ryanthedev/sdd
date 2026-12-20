import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

let cwd: string;
const request = {
  questions: [{ id: "q", type: "boolean", instructions: "Valid?" }],
  items: [{ id: "i", parts: [{ type: "text", text: "example" }] }],
};

beforeEach(() => {
  cwd = mkdtempSync(join(realpathSync(tmpdir()), "cli-decide-"));
  writeFileSync(join(cwd, "request.json"), JSON.stringify(request));
  writeFileSync(join(cwd, "mock.js"), `
    globalThis.fetch = async (_, { signal }) => {
      if (process.env.MODE === "timeout") {
        await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      }
      const answers = process.env.MODE === "success" ? [{ name: "q", type: "predicate", probability: 0.5 }] : [];
      return Response.json({ answers, usage: { input_tokens: 100, output_tokens: 0 } });
    };
  `);
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

function run(args: string[], mode = "success", sdd = false) {
  const entry = resolve("src/cli", sdd ? "sdd.ts" : "decide.ts");
  const result = Bun.spawnSync([process.execPath, "--preload", "./mock.js", entry, ...(sdd ? ["decide"] : []), ...args], {
    cwd, env: { HOME: cwd, XDG_CONFIG_HOME: cwd, XDG_STATE_HOME: cwd, SDD_LEDGER_PATH: join(cwd, "ledger"),
      OPENAI_API_KEY: "fake", MODE: mode },
  });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

test("sdd decide honors overrides, writes a dry run estimate and records zero calls", () => {
  const result = run(["--provider", "openai", "--model", "gpt-6-luna", "--dry-run", "--timeout-ms", "5000",
    "--json", "--", "request.json", "out.json"], "success", true);
  expect(result.code).toBe(0);
  const out = JSON.parse(result.stdout);
  expect(out).toMatchObject({ dryRun: true, provider: "openai-decisions", model: "gpt-6-luna", estimate: { items: 1 } });
  expect(JSON.parse(readFileSync(join(cwd, "out.json"), "utf8"))).toMatchObject(out);
  expect(JSON.parse(readFileSync(join(cwd, "ledger"), "utf8")).usage.calls).toBe(0);
});

test("default output is an absolute path to the batch results", () => {
  const result = run(["--provider", "auto", "request.json"]);
  expect(result.code).toBe(0);
  expect(result.stdout.startsWith(cwd + "/")).toBe(true);
  expect(JSON.parse(readFileSync(result.stdout.trim(), "utf8")).summary.ok).toBe(1);
});

test("usage and request validation errors exit 2", () => {
  writeFileSync(join(cwd, "bad.json"), "{}");
  for (const args of [[], ["--unknown"], ["bad.json"], ["missing.json"], ["--provider", "bad", "request.json"],
    ["--timeout-ms", "0", "request.json"], ["--model", "invalid", "request.json"], ["request.json", "../out"]]) {
    const result = run(args);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("decide:");
  }
});

test("budget refusal exits 1", () => {
  writeFileSync(join(cwd, "request.json"), JSON.stringify({ ...request, maxCostUsd: 1e-12 }));
  const result = run(["--provider", "openai", "request.json"]);
  expect(result.code).toBe(1);
  expect(result.stderr).toMatch(/budget|estimate/i);
});

for (const mode of ["failure", "timeout"]) {
  test(`all items failed or aborted (${mode}) exits 1`, () => {
    const result = run(["--provider", "openai", "--timeout-ms", "100", "request.json"], mode);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(mode === "timeout" ? /timed out/ : /failed/);
  });
}
