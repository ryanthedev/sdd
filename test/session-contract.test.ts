/**
 * Session contract: optional session fields on the core types
 * (`AdapterResult.vendorSessionId`, `DispatchOpts.stateful` / `sessionId` /
 * `resumeSessionId` / `forkSession`) and the `supportsSessions` adapter flag
 * threaded through discovery. Every field is optional, so existing stateless
 * adapters and callers are unaffected.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverAdapters } from "../src/adapters/discover.ts";
import type { Adapter, FlatAdapterModule, MultiAdapterModule } from "../src/adapters/types.ts";
import type { AdapterResult, DispatchOpts } from "../src/types.ts";

const tmpDirs: string[] = [];
function freshDir(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "sdd-session-adapters-")));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function captureStderr<T>(fn: () => T): { value: T; lines: string[] } {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => {
    lines.push(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
  };
  try {
    return { value: fn(), lines };
  } finally {
    console.error = original;
  }
}

const PORT_FNS = `
export function buildArgs(prompt) { return ["exec", prompt]; }
export function injectContract(prompt) { return prompt + "\\nVERDICT:"; }
export function parseResult(stdout, stderr, exitCode) {
  return { status: exitCode === 0 ? "done" : "failed", summary: stdout, artifacts: [], raw: stdout };
}
`;

const MULTI_BODY = `
const cap = {
  buildArgs: (prompt) => ["exec", prompt],
  injectContract: (prompt) => prompt + "\\nVERDICT:",
  parseResult: (stdout, stderr, exitCode) => ({ status: exitCode === 0 ? "done" : "failed", summary: stdout, artifacts: [], raw: stdout }),
};
export const capabilities = { default: cap, image: cap };
`;

function discoverOne(
  supportsSessionsSrc: string | undefined,
  shape: "flat" | "multi" = "flat",
): { adapters: Adapter[]; lines: string[] } {
  const dir = freshDir();
  const decl = supportsSessionsSrc === undefined ? "" : `export const supportsSessions = ${supportsSessionsSrc};\n`;
  const body = shape === "flat" ? PORT_FNS : MULTI_BODY;
  writeFileSync(join(dir, "fixture.ts"), `export const name = "fixture";\n${decl}${body}`, "utf8");
  const { value, lines } = captureStderr(() => discoverAdapters(dir));
  return { adapters: value, lines };
}

// ---------------------------------------------------------------- types

test("types: session fields are optional on AdapterResult and DispatchOpts", () => {
  const stateless: AdapterResult = { status: "done", summary: "ok", artifacts: [], raw: "" };
  const stateful: AdapterResult = { ...stateless, vendorSessionId: "sess-123" };
  const bare: DispatchOpts = {};
  const fresh: DispatchOpts = { cwd: "/tmp", stateful: true, sessionId: "mine-1" };
  const resume: DispatchOpts = { resumeSessionId: "sess-123", forkSession: true };
  expect(stateless.vendorSessionId).toBeUndefined();
  expect(stateful.vendorSessionId).toBe("sess-123");
  expect(bare.stateful).toBeUndefined();
  expect(bare.sessionId).toBeUndefined();
  expect(bare.resumeSessionId).toBeUndefined();
  expect(bare.forkSession).toBeUndefined();
  expect(fresh.stateful).toBe(true);
  expect(fresh.sessionId).toBe("mine-1");
  expect(resume.resumeSessionId).toBe("sess-123");
  expect(resume.forkSession).toBe(true);
});

test("types: supportsSessions is optional on every port shape", () => {
  const flat: Pick<FlatAdapterModule, "supportsSessions"> = { supportsSessions: true };
  const multi: Pick<MultiAdapterModule, "supportsSessions"> = {};
  const adapter: Pick<Adapter, "supportsSessions"> = { supportsSessions: false };
  expect(flat.supportsSessions).toBe(true);
  expect(multi.supportsSessions).toBeUndefined();
  expect(adapter.supportsSessions).toBe(false);
});

// ---------------------------------------------------------------- discovery

test("discover: stateless adapter without supportsSessions loads with it undefined", () => {
  const { adapters, lines } = discoverOne(undefined);
  expect(lines).toEqual([]);
  expect(adapters).toHaveLength(1);
  expect(adapters[0]?.supportsSessions).toBeUndefined();
});

test("discover: flat adapter threads supportsSessions true and false", () => {
  for (const flag of [true, false]) {
    const { adapters, lines } = discoverOne(String(flag));
    expect(lines).toEqual([]);
    expect(adapters).toHaveLength(1);
    expect(adapters[0]?.supportsSessions).toBe(flag);
  }
});

test("discover: multi-capability adapter threads supportsSessions", () => {
  const { adapters, lines } = discoverOne("true", "multi");
  expect(lines).toEqual([]);
  expect(adapters).toHaveLength(1);
  expect(adapters[0]?.supportsSessions).toBe(true);
  expect(Object.keys(adapters[0]?.capabilities ?? {}).sort()).toEqual(["default", "image"]);
});

test("discover: non-boolean supportsSessions is a malformed adapter and is skipped", () => {
  for (const bad of [`"yes"`, "1", "null", "{}"]) {
    const { adapters, lines } = discoverOne(bad);
    expect(adapters).toHaveLength(0);
    expect(lines.some((l) => l.includes("supportsSessions"))).toBe(true);
  }
});

test("discover: shipped adapters all load and carry a well-formed supportsSessions", () => {
  const { value: shipped, lines } = captureStderr(() => discoverAdapters(join(import.meta.dir, "..", "src", "adapters")));
  expect(lines.filter((l) => l.includes("skipping"))).toEqual([]);
  expect(shipped.length).toBeGreaterThan(0);
  for (const a of shipped) {
    expect(a.supportsSessions === undefined || typeof a.supportsSessions === "boolean").toBe(true);
  }
});
