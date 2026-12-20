import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPlugin } from "../src/cli/plugin.ts";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "cli-plugin-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));
async function plugin(...args: string[]) {
  let out = "", err = "";
  const code = await runPlugin(args, { pluginDirs: [root], stdout: s => { out += s; }, stderr: s => { err += s; } });
  return { out, err, code };
}

test("init produces a loadable, protected and inspectable bundle", async () => {
  const name = "sample-A.2";
  expect((await plugin("init", name, "--dir", root, "--json")).code).toBe(0);
  const dir = join(root, name);
  const manifest = join(dir, "sdd-plugin.json");
  const data = JSON.parse(readFileSync(manifest, "utf8"));
  expect(statSync(dir).mode & 0o777).toBe(0o755);
  for (const file of [manifest, join(dir, data.adapters[0])]) expect(statSync(file).mode & 0o777).toBe(0o644);
  expect(JSON.parse((await plugin("list", "--json")).out).plugins).toHaveLength(1);
  expect(JSON.parse((await plugin("inspect", name, "--json")).out)).toMatchObject({
    name, adapters: [{ envAllowlist: [], hasParamSchema: true, hasEstimateCost: true }],
  });
  expect((await plugin("list")).out).toContain(name);
  expect((await plugin("doctor")).code).toBe(0);
  writeFileSync(manifest, "keep");
  expect((await plugin("init", name)).code).toBe(1);
  expect(readFileSync(manifest, "utf8")).toBe("keep");
  expect((await plugin("doctor")).code).toBe(1);
});

test("doctor fails on missing plugin binary or insecure root", async () => {
  await plugin("init", "demo");
  const path = join(root, "demo/sdd-plugin.json");
  writeFileSync(path, JSON.stringify({ name: "demo", preflight: [
    { name: "missing", binary: "sdd-impossible-xyz", installHint: "install demo" },
  ] }));
  const r = await plugin("doctor", "--json");
  expect(r.code).toBe(1);
  expect(JSON.parse(r.out)).toMatchObject({ ok: false, preflight: [{ found: false }] });
  chmodSync(root, 0o777);
  expect((await plugin("doctor")).out).toContain("writable");
  expect((await plugin("init", "unsafe")).code).toBe(1);
});

test("rejects invalid IDs, extra arguments and symlink escapes", async () => {
  for (const name of ["", ".", "..", "../outside", "/absolute", "x/y", "a b", "constructor", "__proto__", "a\n"]) {
    expect((await plugin("init", name)).code).toBe(2);
  }
  for (const args of [[], ["inspect"], ["list", "extra"], ["doctor", "--dir", root], ["init", "a", "--bad"]]) {
    expect((await plugin(...args)).code).toBe(2);
  }
  expect((await plugin("inspect", "missing")).code).toBe(1);
  symlinkSync(root, join(root, "link"));
  expect((await plugin("init", "link")).code).toBe(1);
  expect((await plugin("init", "escape", "--dir", join(root, "link"))).code).toBe(1);
  expect(existsSync(join(root, "escape"))).toBe(false);
});

test("init refuses an intermediate symlink before creating directories", async () => {
  symlinkSync(root, join(root, "alias"));
  expect((await plugin("init", "demo", "--dir", join(root, "alias/nested"))).code).toBe(1);
  expect(existsSync(join(root, "nested"))).toBe(false);
});

test("doctor rejects symlinked roots and insecure files", async () => {
  await plugin("init", "demo");
  chmodSync(join(root, "demo/adapter.ts"), 0o666);
  expect((await plugin("doctor")).code).toBe(1);
  const link = join(root, "alias");
  symlinkSync(root, link);
  let out = "";
  expect(await runPlugin(["doctor"], { pluginDirs: [link], stdout: s => { out += s; } })).toBe(1);
  expect(out).toContain("symlink");
});

test("CLI discovers the scaffold in the default XDG location", () => {
  function run(...args: string[]) {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/sdd.ts"), "plugin", ...args, "--json"], {
      env: { ...process.env, XDG_CONFIG_HOME: root, SDD_PLUGIN_DIRS: "" },
    });
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout.toString());
  }
  expect(run("init", "demo").name).toBe("demo");
  expect(run("inspect", "demo").dir).toBe(join(root, "sdd/plugins/demo"));
  expect(run("doctor").ok).toBe(true);
});

test("doctor reports missing explicit directories and links with trailing slashes", async () => {
  const link = join(root, "alias");
  symlinkSync(root, link);
  for (const dir of [join(root, "missing"), link + "/"]) {
    let out = "";
    expect(await runPlugin(["doctor", "--json"], { pluginDirs: [dir], stdout: s => { out += s; } })).toBe(1);
    expect(JSON.parse(out).skipped).toHaveLength(1);
  }
});
