import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { workflowStartRequestSchema } from "../src/daemon/http-api.ts";
import { inputShape } from "../src/tools/workflow.ts";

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
  expect(docs).toMatch(/unknown.*\$0\.25/i);
});
