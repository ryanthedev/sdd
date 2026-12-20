import { chmodSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { discoverAdapters } from "../adapters/discover.ts";
import { defaultPluginDirs, inspectPlugins, pluginId, type PluginBundleReport } from "../lib/plugins.ts";
import { preflight } from "../lib/preflight.ts";
import type { CliIo } from "./sdd.ts";

export interface PluginDeps extends Partial<CliIo> {
  pluginDirs?: readonly string[];
}

function checkDirectory(path: string) {
  // macOS exposes system paths such as /tmp via root-owned links.
  for (let p = dirname(resolve(path)); p !== dirname(p); p = dirname(p)) {
    const ancestor = lstatSync(p, { throwIfNoEntry: false });
    if (ancestor?.isSymbolicLink() && !(ancestor.uid === 0 && dirname(p) === "/")) {
      throw new Error(`symlink in plugin path: ${p}`);
    }
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.isSymbolicLink()) throw new Error(`symlinked plugin directory: ${path}`);
  if (!stat.isDirectory()) throw new Error(`not a directory: ${path}`);
  if (process.getuid && stat.uid !== process.getuid()) throw new Error(`not owned by current user: ${path}`);
  if (stat.mode & 0o022) throw new Error(`group/world writable: ${path}`);
  return true;
}

function scaffold(parent: string, name: string) {
  if (discoverAdapters(join(import.meta.dir, "../adapters")).some(a => a.name === name)) {
    throw new Error(`reserved adapter name: ${name}`);
  }
  const root = resolve(parent);
  if (!checkDirectory(root)) {
    mkdirSync(root, { recursive: true, mode: 0o755 });
    if (!checkDirectory(root)) throw new Error("plugin directory disappeared");
  }
  const dir = join(realpathSync(root), name);
  // Exclusive creation also rejects dangling symlinks and partially populated bundles.
  mkdirSync(dir, { mode: 0o755 });
  chmodSync(dir, 0o755);
  if (dirname(realpathSync(dir)) !== realpathSync(root)) throw new Error("outside plugin directory");
  const manifest = {
    name, version: "0.1.0", adapters: ["adapter.ts"], envAllowlist: [],
    billingTier: { [name]: "metered" },
    preflight: [{ name, binary: "bun", installHint: "Install Bun" }],
  };
  const adapter = `// Local smoke test. Update the probe and cost estimate before calling a paid tool.
export const name = ${JSON.stringify(name)};
export const binary = "bun";
export const envAllowlist: string[] = [];
export const paramSchema = { type: "object", properties: {}, additionalProperties: false };
export function estimateCost() { return { costUsd: 0 }; }
export function injectContract(prompt: string) { return prompt; }
export function buildArgs() { return [binary, "-e", "console.log('Adapter ready')"]; }
export function parseResult(raw: string) {
  return { status: "done", summary: raw.trim(), artifacts: [], raw };
}
`;
  function write(file: string, content: string) {
    const path = join(dir, file);
    writeFileSync(path, content, { flag: "wx", mode: 0o644 });
    chmodSync(path, 0o644);
  }
  write("adapter.ts", adapter);
  write("sdd-plugin.json", JSON.stringify(manifest, null, 2) + "\n");
  return { name, dir };
}

function describe(plugin: PluginBundleReport) {
  return [
    `${plugin.name} ${plugin.version ?? ""}  ${plugin.dir}`,
    ...plugin.adapters.map(a => `  ${a.name} (${a.kinds.join(", ")})  ${plugin.billingTier[a.name]}  schema=${a.hasParamSchema} estimate=${a.hasEstimateCost} env=[${a.envAllowlist.join(", ")}]`),
    `  profiles: ${plugin.profiles.join(", ") || "none"}`,
    `  preflight: ${plugin.preflight.map(p => p.binary).join(", ") || "none"}`,
  ].join("\n");
}

export async function runPlugin(argv: readonly string[], deps: PluginDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? (s => process.stdout.write(s));
  const stderr = deps.stderr ?? (s => process.stderr.write(s));
  let exit = 2;
  try {
    const { values, positionals } = parseArgs({ args: [...argv], allowPositionals: true,
      options: { json: { type: "boolean" }, dir: { type: "string" } } });
    const [cmd, name] = positionals;
    const named = cmd === "inspect" || cmd === "init";
    if ((!named && cmd !== "list" && cmd !== "doctor") || positionals.length !== (named ? 2 : 1)
        || (values.dir !== undefined && (cmd !== "init" || !values.dir.trim()))) {
      throw new Error("usage: sdd plugin list | doctor | inspect <name> | init <name> [--dir <path>] [--json]");
    }
    if (named && !pluginId.safeParse(name).success) throw new Error("invalid plugin name");
    const dirs = deps.pluginDirs ?? defaultPluginDirs();
    const print = (data: unknown, description: string) => stdout((values.json ? JSON.stringify(data, null, 2) : description) + "\n");
    exit = 1;
    if (cmd === "init" && name) {
      const parent = values.dir ?? dirs[0];
      if (!parent) throw new Error("no plugin directory configured");
      const result = scaffold(parent, name);
      print(result, `Created ${result.dir}`);
      return 0;
    }

    const safe: string[] = [];
    const errors = [];
    for (const [index, dir] of dirs.entries()) {
      try {
        const path = resolve(dir);
        if (checkDirectory(path)) safe.push(path);
        else if (deps.pluginDirs || index > 0) errors.push({ dir, error: "plugin directory missing" });
      } catch (error) {
        errors.push({ dir, error: String(error) });
      }
    }
    const { plugins, skipped } = inspectPlugins(safe);
    skipped.push(...errors);
    const warnings = skipped.map(s => `Skipped ${s.dir}: ${s.error}`);
    if (cmd === "inspect") {
      const plugin = plugins.findLast(p => p.name === name);
      if (!plugin) throw new Error([`plugin not found: ${name}`, ...warnings].join("\n"));
      print(plugin, describe(plugin));
      return 0;
    }
    if (cmd === "doctor") {
      const report = await preflight([], { pluginSpecs: plugins.flatMap(p => p.preflight) });
      const checks = report.plugins ?? [];
      const ok = !skipped.length && checks.every(c => c.found && c.hint === undefined);
      print({ ok, dirs, plugins, skipped, preflight: checks }, [
        `Plugin doctor: ${ok ? "OK" : "FAILED"} (${plugins.length} loaded, ${skipped.length} skipped)`,
        ...warnings, ...checks.map(c => `  ${c.name}: ${c.hint ?? c.version ?? "OK"}`),
      ].join("\n"));
      return ok ? 0 : 1;
    }
    print({ dirs, plugins, skipped }, [
      ...plugins.map(p => `${p.name}  ${p.version ?? "-"}  ${p.dir}`),
      ...(!plugins.length ? ["No plugins loaded"] : []), ...warnings,
    ].join("\n"));
    return 0;
  } catch (error) {
    stderr(`sdd plugin: ${String(error)}\n`);
    return exit;
  }
}
