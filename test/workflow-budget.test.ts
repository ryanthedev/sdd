import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { workflowStartRequestSchema } from "../src/daemon/http-api.ts";
import { inputShape } from "../src/tools/workflow.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeExecutor } from "../src/daemon/executor.ts";
import { settledCostUsd, settledHarnessCostUsd, turnBudgetError } from "../src/lib/spend-guard.ts";
import { createRuntime } from "../src/tools/runtime.ts";

test("HTTP and MCP expose an optional positive finite maxTotalCostUsd", () => {
  for (const field of [workflowStartRequestSchema.shape.maxTotalCostUsd, inputShape.maxTotalCostUsd]) {
    expect(field.parse(undefined)).toBeUndefined();
    expect(field.parse(0.5)).toBe(0.5);
    for (const invalid of [0, -1, Infinity, NaN, null, "1"]) expect(field.safeParse(invalid).success).toBe(false);
  }
});

const usage = { model: null, calls: 1, items: null, ok: null, failed: null,
  inputTokens: null, outputTokens: null, costUsd: 0.1, costIsEstimate: true as const };

test("unknown settled cost has a floor and exact micro-dollar fits are admitted", () => {
  expect(settledCostUsd({ calls: 0, costUsd: null })).toBe(0.25);
  expect(turnBudgetError(0.3 - 0.1 - 0.1, 0.1)).toBeUndefined();
  expect(turnBudgetError(0.099999, 0.1)).toContain("refused");
});

test("runtime refuses a throwing adapter estimate before dispatch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-estimate-"));
  const runtime = createRuntime({ adaptersDir: dir, jobStoreOptions: { logDir: dir } });
  try {
    writeFileSync(join(dir, "broken.ts"), `
      export const name = "broken";
      export const binary = "bun";
      export const supportsSessions = false;
      export const supportsReadOnly = false;
      export const effortLevels = [];
      export function injectContract(prompt) { return prompt; }
      export function buildArgs() { throw Error("unexpected spawn"); }
      export function parseResult() { throw Error("unexpected parse"); }
      export function estimateCost() { throw Error("estimate failed"); }
    `);
    const exec = createRuntimeExecutor(runtime);
    expect(() => exec.estimateHarnessCost?.({ adapter: "broken", prompt: "x" }))
      .toThrow(expect.objectContaining({ code: "budget_refused", message: expect.stringContaining("estimate failed") }));
  } finally {
    await runtime.jobStore.shutdown();
    rmSync(dir, { recursive: true });
  }
});

test("prepaid and local jobs with unknown-cost usage do not incur the flat metered charge", async () => {
  const unknownCostUsage = {
    model: null,
    calls: 1,
    items: null,
    ok: null,
    failed: null,
    inputTokens: 24435,
    outputTokens: 48,
    costUsd: null,
    costIsEstimate: true as const,
  };

  expect(settledHarnessCostUsd({ status: "done", usage: unknownCostUsage, billingTier: "prepaid" })).toBe(0);
  expect(settledHarnessCostUsd({ status: "done", usage: unknownCostUsage, billingTier: "local" })).toBe(0);
  expect(settledHarnessCostUsd({ status: "done", usage: unknownCostUsage, billingTier: "metered" })).toBe(0.25);
  expect(settledHarnessCostUsd({ status: "done", usage: unknownCostUsage })).toBe(0.25);
  expect(settledHarnessCostUsd({ status: "done", usage, billingTier: "prepaid" })).toBe(0.1);
});
