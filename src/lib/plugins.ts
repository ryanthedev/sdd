import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";
import { z } from "zod";
import { discoverAdapters, loadAdapterFile } from "../adapters/discover.ts";
import type { Adapter } from "../adapters/types.ts";
import { log } from "./log.ts";
import type { PluginPreflightSpec } from "./preflight.ts";
import { DEFAULT_TASK_PROFILES, parseTaskProfiles, type TaskProfile } from "./task-profiles.ts";

export const pluginId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/).refine(s => !(s in Object.prototype));
const preflightBinary = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.+-]*$/).refine(s => !(s in Object.prototype));
const manifest = z.strictObject({
  name: pluginId,
  version: z.string().optional(),
  adapters: z.array(z.string().min(1)).default([]),
  envAllowlist: z.array(z.string().min(1)).optional(),
  profiles: z.record(pluginId, z.unknown()).default({}),
  billingTier: z.record(pluginId, z.literal("metered")).default({}),
  preflight: z.array(z.strictObject({
    name: pluginId, binary: preflightBinary, installHint: z.string().min(1),
    versionArgs: z.array(z.string()).optional(),
    minVersion: z.string().regex(/^\d+(\.\d+)*$/).optional(),
  })).default([]),
});

export interface Plugins {
  adapters: Adapter[];
  profiles: Record<string, TaskProfile>;
  billingTier: Record<string, "metered">;
  preflight: PluginPreflightSpec[];
}

/** Only production entry points opt in. Never search the working directory. */
export function defaultPluginDirs(): string[] {
  const xdg = process.env.XDG_CONFIG_HOME;
  const config = xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config");
  const explicit = (process.env.SDD_PLUGIN_DIRS ?? "").split(delimiter).map(s => s.trim()).filter(Boolean);
  return [join(config, "sdd", "plugins"), ...explicit.map(p => resolve(p))];
}

const filename = "sdd-plugin.json";

function checkPath(root: string, path: string): string {
  const real = realpathSync(resolve(path));
  if (real !== root && !real.startsWith(root + sep)) throw new Error(`outside bundle: ${path}`);
  const stat = statSync(real);
  if (process.getuid && stat.uid !== process.getuid()) throw new Error(`not owned by current user: ${path}`);
  if (stat.mode & 0o022) throw new Error(`group/world writable: ${path}`);
  if (!stat.isDirectory() && !stat.isFile()) throw new Error(`invalid file: ${path}`);
  return real;
}

// Validate helpers as well as entry points before evaluating any bundle code.
// Internal symlinks point into this same walk, so never recurse through them.
function checkTree(root: string, path = root): void {
  checkPath(root, path);
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) checkTree(root, child);
    else checkPath(root, child);
  }
}

function loadBundle(dir: string, reserved: Set<string>) {
  const normalized = resolve(dir);
  if (lstatSync(normalized).isSymbolicLink()) throw new Error("bundle directory is a symlink");
  const root = realpathSync(normalized);
  checkTree(root);
  const data = manifest.parse(JSON.parse(readFileSync(checkPath(root, join(root, filename)), "utf8")));
  for (const name of Object.keys(data.profiles)) {
    if (name in DEFAULT_TASK_PROFILES) throw new Error(`reserved profile: ${name}`);
  }
  const warnings: string[] = [];
  const profiles = parseTaskProfiles(data.profiles, warnings);
  if (warnings.length) throw new Error(warnings.join(", "));

  const paths = data.adapters.map(file => {
    if (isAbsolute(file) || file.split(sep).includes("..")) throw new Error(`invalid adapter path: ${file}`);
    const path = checkPath(root, join(root, file));
    if (!statSync(path).isFile() || !/\.[cm]?[jt]s$/.test(path)) throw new Error(`invalid module: ${file}`);
    return path;
  });
  const billingTier: Plugins["billingTier"] = {};
  const adapters = paths.map(path => {
    const adapter = loadAdapterFile(path);
    const name = pluginId.parse(adapter.name);
    if (reserved.has(name) || name in billingTier) throw new Error(`reserved or duplicate adapter: ${name}`);
    billingTier[name] = "metered";
    return { ...adapter, envAllowlist: data.envAllowlist ?? adapter.envAllowlist ?? [] };
  });
  for (const name of Object.keys(data.billingTier)) {
    if (!Object.hasOwn(billingTier, name)) throw new Error(`unknown adapter: ${name}`);
  }
  return { name: data.name, version: data.version, adapters, billingTier, profiles, preflight: data.preflight };
}

/** Keep executable adapter modules outside the router's configuration input. */
export function pluginDefaults({ profiles, billingTier }: Plugins) {
  return { profiles, billingTier };
}

export interface PluginBundleReport {
  name: string;
  version: string | null;
  dir: string;
  adapters: {
    name: string;
    kinds: string[];
    modalities: NonNullable<Adapter["modalities"]>;
    hasParamSchema: boolean;
    hasEstimateCost: boolean;
    envAllowlist: readonly string[];
  }[];
  profiles: string[];
  billingTier: Plugins["billingTier"];
  preflight: PluginPreflightSpec[];
}

export interface PluginRejection {
  dir: string;
  error: string;
}

function scanPlugins(
  dirs: readonly string[],
  accept: (dir: string, plugin: ReturnType<typeof loadBundle>) => void,
  reject: (dir: string, error: string) => void,
  reserved?: Set<string>,
): void {
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let bundles: string[];
    try {
      if (existsSync(join(dir, filename))) bundles = [dir];
      else {
        if (statSync(dir).mode & 0o022) throw new Error("group/world writable plugin directory");
        bundles = readdirSync(dir).sort().map(name => join(dir, name)).filter(d => existsSync(join(d, filename)));
      }
    } catch (error) {
      reject(dir, String(error));
      continue;
    }
    for (const bundle of bundles) {
      try {
        reserved ??= new Set(discoverAdapters(join(import.meta.dir, "../adapters")).map(a => a.name));
        accept(bundle, loadBundle(bundle, reserved));
      } catch (error) {
        reject(bundle, String(error));
      }
    }
  }
}

/** Uses the same trust checks and executes the same modules as discovery. */
export function inspectPlugins(dirs: readonly string[], reserved?: Set<string>) {
  const plugins: PluginBundleReport[] = [];
  const skipped: PluginRejection[] = [];
  scanPlugins(dirs, (dir, plugin) => {
    plugins.push({
      dir, name: plugin.name, version: plugin.version ?? null,
      profiles: Object.keys(plugin.profiles), billingTier: plugin.billingTier, preflight: plugin.preflight,
      adapters: plugin.adapters.map(adapter => {
        const capabilities = Object.values(adapter.capabilities);
        return {
          name: adapter.name, kinds: Object.keys(adapter.capabilities),
          modalities: adapter.modalities ?? {},
          hasParamSchema: capabilities.some(cap => cap.paramSchema !== undefined),
          hasEstimateCost: capabilities.some(cap => cap.estimateCost !== undefined),
          envAllowlist: adapter.envAllowlist ?? [],
        };
      }),
    });
  }, (dir, error) => skipped.push({ dir, error }), reserved);
  return { dirs: [...dirs], plugins, skipped };
}

export function discoverPlugins(dirs: readonly string[] = []): Plugins {
  return discoverPluginsWithCounts(dirs).plugins;
}

export function discoverPluginsWithCounts(dirs: readonly string[]) {
  const counts = { loaded: 0, skipped: 0 };
  const adapters = new Map<string, Adapter>();
  const probes = new Map<string, PluginPreflightSpec>();
  const profiles: Plugins["profiles"] = {};
  const billingTier: Plugins["billingTier"] = {};
  scanPlugins(dirs, (_, plugin) => {
    for (const adapter of plugin.adapters) adapters.set(adapter.name, adapter);
    for (const probe of plugin.preflight) probes.set(probe.name, probe);
    Object.assign(profiles, plugin.profiles);
    Object.assign(billingTier, plugin.billingTier);
    counts.loaded++;
  }, (dir, error) => {
    counts.skipped++;
    log("plugins: skipping", dir, error);
  });
  return { counts, plugins: { profiles, billingTier, adapters: [...adapters.values()], preflight: [...probes.values()] } };
}
