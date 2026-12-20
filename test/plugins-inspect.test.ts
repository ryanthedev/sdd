import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverPlugins, inspectPlugins } from "../src/lib/plugins.ts";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "inspect-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

function bundle(name: string) {
  const dir = join(root, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "sdd-plugin.json"), JSON.stringify({
    name, version: "1.2", adapters: ["unit.ts"], envAllowlist: ["TEST_TOKEN"],
    profiles: { smoke: { targets: [{ adapter: "fixture" }] } },
    preflight: [{ name: "check", binary: "fixture", installHint: "install" }],
  }));
  writeFileSync(join(dir, "unit.ts"), `
    export const name = "fixture", modalities = { image: true }, paramSchema = { type: "object" };
    export function estimateCost() { throw Error("must not run"); }
    export function buildArgs() { return ["echo"]; }
    export function injectContract(p) { return p; }
    export function parseResult() { throw Error("must not run"); }
  `);
  return dir;
}

test("inspection reports each bundle while discovery retains last-wins merging", () => {
  bundle("second");
  const dir = bundle("first");
  const report = inspectPlugins([root]);
  expect(report.dirs).toEqual([root]);
  expect(report.skipped).toEqual([]);
  expect(report.plugins.map(p => p.name)).toEqual(["first", "second"]);
  expect(report.plugins[0]).toEqual({
    name: "first", version: "1.2", dir, profiles: ["smoke"], billingTier: { fixture: "metered" },
    preflight: [{ name: "check", binary: "fixture", installHint: "install" }],
    adapters: [{ name: "fixture", modalities: { image: true }, kinds: ["default"],
      hasParamSchema: true, hasEstimateCost: true, envAllowlist: ["TEST_TOKEN"] }],
  });
  expect(discoverPlugins([root]).adapters).toHaveLength(1);
});

test("inspection explains trust, manifest and reserved-name failures independently", () => {
  const bad = bundle("bad"), locked = bundle("locked"), valid = bundle("valid");
  writeFileSync(join(bad, "sdd-plugin.json"), "{");
  chmodSync(join(locked, "unit.ts"), 0o666);
  const report = inspectPlugins([join(root, "missing"), root], new Set(["fixture"]));
  expect(report.plugins).toEqual([]);
  expect(report.skipped.map(s => s.dir)).toEqual([bad, locked, valid]);
  expect(report.skipped[0]?.error).toContain("SyntaxError");
  expect(report.skipped[1]?.error).toContain("group/world writable");
  expect(report.skipped[2]?.error).toContain("reserved or duplicate adapter: fixture");
  expect(inspectPlugins([valid]).plugins).toHaveLength(1);
  chmodSync(root, 0o777);
  expect(inspectPlugins([root]).skipped[0]?.error).toContain("writable plugin directory");
});

test("capability metadata is aggregated across kinds and absent values are explicit", () => {
  const dir = bundle("multi");
  writeFileSync(join(dir, "sdd-plugin.json"), JSON.stringify({ name: "multi", adapters: ["unit.ts"] }));
  writeFileSync(join(dir, "unit.ts"), `
    export const name = "fixture";
    const core = { buildArgs() {}, injectContract() {}, parseResult() {} };
    export const capabilities = {
      render: { ...core, paramSchema: { type: "object" } },
      edit: { ...core, estimateCost() { throw Error("unexpected call"); } },
    };
  `);
  const report = inspectPlugins([dir]);
  expect(report.plugins[0]).toMatchObject({
    version: null, profiles: [], preflight: [],
    adapters: [{ kinds: ["render", "edit"], hasParamSchema: true, hasEstimateCost: true, envAllowlist: [] }],
  });
});
