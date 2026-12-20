import { expect, test } from "bun:test";
import { validateJsonSchema, validateParams } from "../src/lib/json-schema.ts";

test("validate nested constraints and reject undeclared properties", () => {
  const schema = { properties: { n: { type: "integer", minimum: 1 } }, additionalProperties: false };
  expect(validateJsonSchema({ n: 2 }, schema)).toBeNull();
  expect(validateJsonSchema({ n: 0 }, schema)).toContain("$.n");
  expect(validateJsonSchema({ extra: 1 }, { additionalProperties: false })).toContain("unexpected");
});

test("safety checks cover unconstrained subtrees without invoking getters", () => {
  const cycle: unknown[] = [];
  cycle.push(cycle);
  let read = false;
  for (const value of [
    cycle,
    new Date(),
    new Map(),
    NaN,
    Infinity,
    undefined,
    1n,
    Symbol(),
    () => 1,
    Array(3),
    {
      get x() {
        read = true;
        return 1;
      },
    },
    "a\0b",
    { "a\0": 1 },
    ...["__proto__", "prototype", "constructor"].map((key) => ({ [key]: 1 })),
  ]) {
    expect(validateParams({ nested: [value] }, {})).toBeTruthy();
  }
  expect(read).toBe(false);
  expect(validateParams("😀".repeat(17000), {})).toContain("bytes");
});
