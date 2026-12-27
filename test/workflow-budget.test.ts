import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { workflowStartRequestSchema } from "../src/daemon/http-api.ts";
import { inputShape } from "../src/tools/workflow.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeExecutor } from "../src/daemon/executor.ts";
import { createRunWorkflowHandlers, type RunWorkflowInput } from "../src/daemon/run-workflow.ts";
import { createSessionHandlers } from "../src/daemon/session.ts";
import { settledCostUsd, settledHarnessCostUsd, workflowBudgetError } from "../src/lib/spend-guard.ts";
import { createRuntime } from "../src/tools/runtime.ts";
import { FakeWorkflowHarness, createMockExecutor, makeOutput } from "./workflow-harness.ts";

test("HTTP and MCP expose an optional positive finite maxTotalCostUsd", () => {
  for (const field of [workflowStartRequestSchema.shape.maxTotalCostUsd, inputShape.maxTotalCostUsd]) {
    expect(field.parse(undefined)).toBeUndefined();
    expect(field.parse(0.5)).toBe(0.5);
    for (const invalid of [0, -1, Infinity, NaN, null, "1"]) expect(field.safeParse(invalid).success).toBe(false);
  }
});

test("workflow reference documents both budget fields and the unknown charge", () => {
  const docs = readFileSync(new URL("../docs/reference.md", import.meta.url), "utf8");
  expect(docs).toContain("maxTotalCostUsd?");
  expect(docs).toMatch(/`maxTotalCostUsd`.*positive/);
  expect(docs).toMatch(/`totalCostUsd`.*replay/);
  expect(docs).toContain("inherits the remaining workflow budget");
  expect(docs).toMatch(/unknown.*\$0\.25/i);
});

const usage = { model: null, calls: 1, items: null, ok: null, failed: null,
  inputTokens: null, outputTokens: null, costUsd: 0.1, costIsEstimate: true as const };

test("unknown settled cost has a floor and exact micro-dollar fits are admitted", () => {
  expect(settledCostUsd({ calls: 0, costUsd: null })).toBe(0.25);
  expect(workflowBudgetError(0.3 - 0.1 - 0.1, 0.1)).toBeUndefined();
  expect(workflowBudgetError(0.099999, 0.1)).toContain("refused");
});

test("decide inherits remaining budget and replays settled spend once", async () => {
  const { exec } = createMockExecutor({ executeHarness: async () => makeOutput({ usage }) });
  const caps: number[] = [];
  exec.evaluateDecision = async request => {
    caps.push(request.maxCostUsd);
    return { ok: true, dryRun: false, skipped: [], byProvider: [], response: {
      provider: "gemini-decisions", model: "flash", calibration: "native", results: [],
      summary: { items: 1, ok: 1, failed: 0, skipped: 0 },
      usage: { calls: 1, inputTokens: 1, outputTokens: 1, costUsd: 0.05 },
    } };
  };
  const harness = new FakeWorkflowHarness();
  const workflow = createRunWorkflowHandlers(exec);
  const input: RunWorkflowInput = { maxTotalCostUsd: 0.3, steps: [
    { kind: "dispatch", key: "first", prompt: "a", maxCostUsd: 0.1 },
    { kind: "decide", key: "judge", questions: [{ id: "q", type: "boolean", instructions: "ok?" }],
      items: [{ id: "one", parts: [{ type: "text", text: "a" }] }] },
  ] };
  for (let i = 0; i < 2; i++) {
    const status = await workflow.run(harness.createContext(), input);
    expect(status.status).toBe("done");
    expect(status.totalCostUsd).toBeCloseTo(0.15);
  }
  expect(caps).toEqual([0.2]);
});

for (const maxTotalCostUsd of [0.2, undefined]) {
  test(`session and dispatch accumulate with workflow cap ${maxTotalCostUsd}`, async () => {
    const { exec, dispatches } = createMockExecutor({ executeHarness: async () => makeOutput({ usage }) });
    exec.estimateHarnessCost = () => 0.1;
    const session = createSessionHandlers(exec);
    const harness = new FakeWorkflowHarness({
      onSessionTurn: (key, request) => session.turn({
        key, get: async () => null, set() {}, date: { now: async () => 1 }, rand: { uuidv4: () => "id" },
        run: (_, action) => action(), sleep: async () => {},
      }, request),
    });
    const result = await createRunWorkflowHandlers(exec).run(harness.createContext(), {
      maxTotalCostUsd, steps: [
        { kind: "dispatch", key: "one", prompt: "x" },
        { kind: "session_turn", key: "two", sessionId: "s", prompt: "y" },
      ],
    });
    expect(result.status).toBe("done");
    expect(result.totalCostUsd).toBe(0.2);
    expect(dispatches).toHaveLength(2);
  });
}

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

test("exhaustion blocks even a prepaid route that could report usage", async () => {
  const { exec, dispatches } = createMockExecutor({ executeHarness: async () => makeOutput({ usage }) });
  const result = await createRunWorkflowHandlers(exec).run(new FakeWorkflowHarness().createContext(), {
    maxTotalCostUsd: 0.1, steps: [
      { kind: "dispatch", key: "first", prompt: "x" },
      { kind: "dispatch", key: "second", prompt: "y" },
    ],
  });
  expect(result.error).toContain("maxTotalCostUsd");
  expect(result.totalCostUsd).toBe(0.1);
  expect(dispatches).toHaveLength(1);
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

  // End-to-end budgeted workflow: prepaid steps reporting usage with costUsd: null
  // must not consume maxTotalCostUsd at $0.25/call and stop the workflow early.
  const { exec, dispatches } = createMockExecutor({
    executeHarness: async () => makeOutput({ usage: unknownCostUsage }),
  });
  const result = await createRunWorkflowHandlers(exec).run(new FakeWorkflowHarness().createContext(), {
    maxTotalCostUsd: 0.1,
    steps: [
      { kind: "dispatch", key: "first", prompt: "a" },
      { kind: "dispatch", key: "second", prompt: "b" },
      { kind: "dispatch", key: "third", prompt: "c" },
    ],
  });
  expect(result.status).toBe("done");
  expect(result.totalCostUsd).toBe(0);
  expect(dispatches).toHaveLength(3);
});
