import { buildWorkerLaunchAgentPlist } from "../src/daemon/manager.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createEnsembleTool, inputShape } from "../src/tools/ensemble.ts";
import { createRuntime, listAdapters } from "../src/tools/runtime.ts";
import { discoverPlugins, pluginDefaults } from "../src/lib/plugins.ts";
import { loadRouterConfig } from "../src/lib/credit-policy.ts";
import { preflight } from "../src/lib/preflight.ts";

let root: string, dir: string;
const profile = { targets: [{ adapter: "offline" }] };
function manifest(extra = {}) {
  writeFileSync(join(dir, "sdd-plugin.json"), JSON.stringify({
    name: "sample", adapters: ["unit.ts"], profiles: { smoke: profile },
    preflight: [{ name: "missing", binary: "sdd-no-such-binary", installHint: "install fixture" }],
    ...extra,
  }));
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "plugins-"));
  dir = join(root, "sample");
  mkdirSync(dir);
  manifest();
  writeFileSync(join(dir, "unit.ts"), `
    export const name = "offline", binary = process.execPath;
    export function buildArgs() { return [binary, "-e", "console.log('VERDICT: OK')"]; }
    export function injectContract(p) { return p; }
    export function parseResult(s) { return { status: "done", summary: s.trim(), artifacts: [], raw: s }; }
  `);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("offline plugin routes through ensemble after user elevation and cannot gate video", async () => {
  const plugins = discoverPlugins([root]);
  expect(plugins.adapters[0]?.envAllowlist).toEqual([]);
  expect(loadRouterConfig(undefined, pluginDefaults(plugins)).billingTier.offline).toBe("metered");
  const report = await preflight([], { pluginSpecs: plugins.preflight });
  expect(report).toMatchObject({ ok: true, tools: [], plugins: [{ name: "missing", found: false }] });
  const routerConfigPath = join(root, "router.json");
  writeFileSync(routerConfigPath, JSON.stringify({ billingTier: { offline: "local" } }));
  const rt = createRuntime({ adaptersDir: root, pluginDirs: [root], routerConfigPath, jobStoreOptions: { logDir: join(root, "logs") } });
  try {
    expect(listAdapters(rt).map(a => a.name)).toEqual(["offline"]);
    const result = await createEnsembleTool(rt).handler(z.object(inputShape).parse({ profile: "smoke", prompt: "review" }));
    expect(result.structuredContent?.results).toMatchObject([{ adapter: "offline", verdict: "OK" }]);
  } finally {
    await rt.jobStore.shutdown();
  }
});

for (const file of ["unit.ts", "sdd-plugin.json"]) {
  test(file + " must be contained and protected", () => {
    const path = join(dir, file);
    chmodSync(path, 0o664);
    expect(discoverPlugins([root]).adapters).toEqual([]);
    chmodSync(path, 0o644);
    renameSync(path, join(root, "outside"));
    symlinkSync(join(root, "outside"), path);
    expect(discoverPlugins([root]).adapters).toEqual([]);
  });
}
test("reserved names and self-elevation reject the bundle", () => {
  manifest({ profiles: { review: profile } });
  expect(discoverPlugins([root]).adapters).toEqual([]);
  manifest({ billingTier: { offline: "local" } });
  expect(discoverPlugins([root]).adapters).toEqual([]);
  manifest();
  writeFileSync(join(dir, "core.ts"), 'export * from "./unit.ts"; export const name = "claude";');
  manifest({ adapters: ["core.ts"] });
  expect(discoverPlugins([root]).adapters).toEqual([]);
});

test("CLI ignores local bundles, loads user plugins, then explicit directories", () => {
  const config = join(root, "config");
  const run = (explicit = "") => {
    const proc = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/sdd.ts"), "profiles", "--json"], {
      cwd: dir,
      env: { ...process.env, XDG_CONFIG_HOME: config, SDD_PLUGIN_DIRS: explicit, SDD_ADAPTER_DIRS: "" },
    });
    expect(proc.exitCode).toBe(0);
    return proc.stdout.toString();
  };
  expect(run()).not.toContain('"smoke"');
  const user = join(config, "sdd/plugins/user");
  mkdirSync(user, { recursive: true });
  writeFileSync(join(user, "sdd-plugin.json"), JSON.stringify({
    name: "user", profiles: { smoke: { targets: ["user-adapter"] } },
  }));
  expect(run()).toContain('"user-adapter"');
  const explicit = run(dir);
  expect(explicit).toContain('"offline"');
  expect(explicit).not.toContain('"user-adapter"');
});

test("plugin adapter supersedes a loose adapter and forwards only opted-in extras", async () => {
  writeFileSync(join(root, "loose.ts"), 'export * from "./sample/unit.ts"; export const binary = "loose";');
  manifest({ envAllowlist: ["FIXTURE_KEY"] });
  const rt = createRuntime({ adaptersDir: root, pluginDirs: [dir], jobStoreOptions: { logDir: join(root, "logs") } });
  try {
    expect(listAdapters({ ...rt, pluginDirs: [] })[0]?.binary).toBe("loose");
    expect(listAdapters(rt)).toMatchObject([{ binary: process.execPath, envAllowlist: ["FIXTURE_KEY"] }]);
  } finally {
    await rt.jobStore.shutdown();
  }
});

test("worker launch agent preserves plugin path lists and XML escaping", () => {
  const plist = buildWorkerLaunchAgentPlist({ workerEntryPath: "/worker", logPath: "/log", pluginDirs: "/one:/two&three" });
  expect(plist).toMatch(/<key>SDD_PLUGIN_DIRS<\/key>\s*<string>\/one:\/two&amp;three<\/string>/);
});

test("preflight reports outdated plugin binaries separately", async () => {
  const report = await preflight([], { pluginSpecs: [
    { name: "fixture", binary: "bun", versionArgs: ["--version"], minVersion: "999.0", installHint: "upgrade" },
  ] });
  expect(report.ok).toBe(true);
  expect(report.plugins?.[0]?.version).toBe(Bun.version);
  expect(report.plugins?.[0]?.hint).toContain("upgrade");
});

test("reject traversal, unsafe helpers and linked bundles before running module code", () => {
  const marker = join(root, "loaded");
  writeFileSync(join(dir, "unit.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "loaded")`);
  manifest({ adapters: ["unit.ts", "../outside.ts"] });
  expect(discoverPlugins([root]).adapters).toEqual([]);
  manifest();
  writeFileSync(join(dir, "helper.ts"), "", { mode: 0o644 });
  chmodSync(join(dir, "helper.ts"), 0o666);
  expect(discoverPlugins([root]).adapters).toEqual([]);
  chmodSync(join(dir, "helper.ts"), 0o644);
  symlinkSync(dir, join(root, "alias"));
  expect(discoverPlugins([join(root, "alias")]).adapters).toEqual([]);
  expect(existsSync(marker)).toBe(false);
});

test("user profile overrides preserve plugin targets and do not mutate defaults", () => {
  const plugins = discoverPlugins([dir]);
  const path = join(root, "router.json");
  writeFileSync(path, JSON.stringify({ profiles: { smoke: { description: "custom desc" } }, billingTier: { offline: "prepaid" } }));
  const config = loadRouterConfig(path, pluginDefaults(plugins));
  expect(config.profiles.smoke).toMatchObject({ ...profile, description: "custom desc" });
  expect(config.billingTier.offline).toBe("prepaid");
  expect(plugins.profiles.smoke?.description).toBeUndefined();
  expect(plugins.billingTier.offline).toBe("metered");
});

test("a trailing slash cannot bypass bundle symlink rejection", () => {
  const alias = join(root, "alias");
  symlinkSync(dir, alias);
  expect(discoverPlugins([dir + "/"]).adapters).toHaveLength(1);
  expect(discoverPlugins([alias + "/"]).adapters).toEqual([]);
});

test("preflight binary allows '+' characters such as clang++ and g++ while still rejecting paths", () => {
  manifest({
    preflight: [{ name: "cxx", binary: "clang++", installHint: "xcode-select --install", versionArgs: ["--version"] }],
  });
  const ok = discoverPlugins([dir]);
  expect(ok.preflight).toMatchObject([{ name: "cxx", binary: "clang++" }]);

  manifest({
    preflight: [{ name: "bad", binary: "/usr/bin/clang++", installHint: "nope" }],
  });
  expect(discoverPlugins([dir]).preflight).toEqual([]);
});
