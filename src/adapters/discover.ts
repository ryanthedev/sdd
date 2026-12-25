/**
 * Directory-scan adapter registry. Adding an adapter = drop a `*.ts` file in
 * this directory that exports the port members — there is no central list to
 * edit. `discoverAdapters` reads the directory, loads each candidate module,
 * validates it against the Adapter port, and returns the valid ones.
 *
 * Robustness contract (a server must never crash because of a bad adapter file):
 *   - missing / unreadable directory            -> []
 *   - empty directory                           -> []
 *   - a candidate that throws on import          -> stderr warning, skipped
 *   - a candidate missing a required export      -> stderr warning, skipped
 *   - infra files (this file, types.ts, …)       -> skipped silently
 * The function never throws.
 *
 * Loading is synchronous (createRequire) so the pinned `Adapter[]` return type
 * holds — Bun's require() resolves ESM/TS modules synchronously.
 */
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { isJsonObject, validateParams } from "../lib/json-schema.ts";
import { log } from "../lib/log.ts";
import { DEFAULT_KIND } from "./types.ts";
import type { Adapter, Capability, LimitsProbe, ModelsProbe } from "./types.ts";
import type { AdapterModalities, ModelInfo } from "../types.ts";

const require = createRequire(import.meta.url);

/**
 * Filenames that live in the adapters directory but are NOT adapters. This set
 * is fixed and adapter-count-independent — adding an adapter never edits it, so
 * the "no central list to edit" invariant holds.
 */
const INFRA_FILES = new Set(["discover.ts", "types.ts"]);

/** Whether a directory entry is a candidate adapter file worth loading. */
function isCandidate(fileName: string): boolean {
  if (!fileName.endsWith(".ts")) return false;
  if (fileName.endsWith(".d.ts") || fileName.endsWith(".test.ts")) return false;
  if (fileName.startsWith(".") || fileName.startsWith("_")) return false;
  return !INFRA_FILES.has(fileName);
}

function capabilityMetadata(raw: Record<string, unknown>): Pick<Capability, "paramSchema" | "estimateCost"> | null {
  const { paramSchema, estimateCost } = raw;
  if (paramSchema !== undefined && (!isJsonObject(paramSchema) || validateParams(paramSchema, {}))) return null;
  if (estimateCost !== undefined && typeof estimateCost !== "function") return null;
  const metadata: Pick<Capability, "paramSchema" | "estimateCost"> = {};
  if (paramSchema !== undefined) metadata.paramSchema = paramSchema;
  if (estimateCost !== undefined) {
    metadata.estimateCost = (prompt, opts) => {
      const result: unknown = estimateCost(prompt, opts);
      const costUsd = isJsonObject(result) ? result.costUsd : undefined;
      if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd < 0) {
        throw new TypeError("estimateCost must return a finite non-negative costUsd");
      }
      return { costUsd };
    };
  }
  return metadata;
}

/**
 * Validate a loaded module against the Adapter port. Returns the assembled
 * Adapter on success, or the list of missing/malformed export names on failure
 * (so the caller can log exactly what was wrong).
 */
function toAdapter(mod: Record<string, unknown>): Adapter | { missing: string[] } {
  const missing: string[] = [];

  const name = mod.name;
  if (typeof name !== "string" || name.length === 0) missing.push("name");

  // Two accepted module shapes (see AdapterModule in types.ts): a `capabilities`
  // record for a harness that does several things, or the three port functions
  // flat for one that does one. Flat is normalized into a single DEFAULT_KIND
  // capability here so the rest of the system only ever sees `capabilities` —
  // one code path downstream, no per-adapter special-casing.
  //
  // When BOTH are present, `capabilities` wins and the flat exports are just
  // ordinary module functions. There is no ambiguity to protect against: the
  // record explicitly names what runs, and a multi-capability adapter naturally
  // wants `export function buildArgs` for its own default kind (agy does) plus
  // the ability to unit-test that function by name.
  const capabilities = toCapabilities(mod.capabilities);

  const flatMetadata = mod.capabilities === undefined ? capabilityMetadata(mod) : undefined;
  if (flatMetadata === null) missing.push("paramSchema/estimateCost");
  if (mod.capabilities !== undefined) {
    if (!capabilities) missing.push("capabilities");
  } else {
    if (typeof mod.buildArgs !== "function") missing.push("buildArgs");
    if (typeof mod.injectContract !== "function") missing.push("injectContract");
    if (typeof mod.parseResult !== "function") missing.push("parseResult");
    if (mod.parseUsage !== undefined && typeof mod.parseUsage !== "function") missing.push("parseUsage");
    if (mod.terminatedNote !== undefined && typeof mod.terminatedNote !== "function") missing.push("terminatedNote");
  }

  // A declared default that names a capability the adapter doesn't have would
  // fail only at dispatch time, on a caller who omitted `kind` — reject at load.
  const defaultKind = mod.defaultKind;
  if (defaultKind !== undefined) {
    if (typeof defaultKind !== "string" || defaultKind.length === 0) missing.push("defaultKind");
    else if (capabilities && !capabilities[defaultKind]) {
      missing.push(`defaultKind ("${defaultKind}" is not one of: ${Object.keys(capabilities).join(", ")})`);
    }
  }

  // `binary` is optional, but if a module exports it, it must be a non-empty
  // string — a malformed override is a bug worth rejecting, not silently ignoring.
  const binary = mod.binary;
  if (binary !== undefined && (typeof binary !== "string" || binary.length === 0)) missing.push("binary");

  // `probeable` is optional, but if a module exports it, it must be a boolean —
  // a malformed live-probe policy is a bug worth rejecting, like `binary`.
  const probeable = mod.probeable;
  if (probeable !== undefined && typeof probeable !== "boolean") missing.push("probeable");

  // The account-limits capability is optional but ALL-OR-NOTHING: a probe
  // without a parser yields an unusable raw blob, and a parser without a probe
  // is dead code. Either both are well-formed or neither is present; anything
  // else is a malformed adapter and the file is skipped with a warning rather
  // than silently half-loaded.
  const readLimits = mod.readLimits;
  const parseLimits = mod.parseLimits;
  if (readLimits !== undefined || parseLimits !== undefined) {
    if (!isLimitsProbe(readLimits)) missing.push("readLimits");
    if (typeof parseLimits !== "function") missing.push("parseLimits");
  }

  const effortLevels = mod.effortLevels;
  if (
    effortLevels !== undefined &&
    (!Array.isArray(effortLevels) || !effortLevels.every((e) => typeof e === "string" && e.length > 0))
  ) {
    missing.push("effortLevels");
  }

  const supportsReadOnly = mod.supportsReadOnly;
  if (supportsReadOnly !== undefined && typeof supportsReadOnly !== "boolean") {
    missing.push("supportsReadOnly");
  }

  // Optional session capability flag; present → must be a boolean, like `supportsReadOnly`.
  const supportsSessions = mod.supportsSessions;
  if (supportsSessions !== undefined && typeof supportsSessions !== "boolean") {
    missing.push("supportsSessions");
  }

  const readOnlyNote = mod.readOnlyNote;
  if (readOnlyNote !== undefined && typeof readOnlyNote !== "string") {
    missing.push("readOnlyNote");
  }

  const models = mod.models;
  if (models !== undefined && !isModelInfoList(models)) {
    missing.push("models");
  }

  const envAllowlist = mod.envAllowlist;
  if (
    envAllowlist !== undefined &&
    (!Array.isArray(envAllowlist) || !envAllowlist.every((k) => typeof k === "string" && k.length > 0))
  ) {
    missing.push("envAllowlist");
  }

  // Live model discovery is all-or-nothing, mirroring readLimits/parseLimits.
  const readModels = mod.readModels;
  const parseModels = mod.parseModels;
  if (readModels !== undefined || parseModels !== undefined) {
    if (!isModelsProbe(readModels)) missing.push("readModels");
    if (typeof parseModels !== "function") missing.push("parseModels");
  }

  // Optional input-modality flags. Present → must be a plain object whose known
  // keys are booleans; anything else is a malformed adapter, like `probeable`.
  const modalities = toModalities(mod.modalities);
  if (mod.modalities !== undefined && !modalities) missing.push("modalities");

  if (missing.length > 0) return { missing };

  const priced = capabilities
    ? Object.values(capabilities).some(cap => cap.estimateCost !== undefined)
    : flatMetadata?.estimateCost !== undefined;

  // Assemble a cohesive Adapter object rather than leaking the raw module
  // namespace, so downstream (Phase 2 JobStore) holds a single well-typed value.
  return {
    name: name as string,
    binary: typeof binary === "string" ? binary : undefined,
    probeable: priced ? false : typeof probeable === "boolean" ? probeable : undefined,
    capabilities: capabilities ?? {
      [DEFAULT_KIND]: {
        ...flatMetadata,
        buildArgs: mod.buildArgs as Capability["buildArgs"],
        injectContract: mod.injectContract as Capability["injectContract"],
        parseResult: mod.parseResult as Capability["parseResult"],
        ...(typeof mod.parseUsage === "function" ? { parseUsage: mod.parseUsage as Capability["parseUsage"] } : {}),
        ...(typeof mod.terminatedNote === "function" ? { terminatedNote: mod.terminatedNote as Capability["terminatedNote"] } : {}),
        // A flat adapter's one capability IS the harness, so the module-level
        // declaration describes exactly what that capability consumes.
        ...(modalities ? { modalities } : {}),
      },
    },
    defaultKind: typeof defaultKind === "string" ? defaultKind : undefined,
    readLimits: isLimitsProbe(readLimits) ? readLimits : undefined,
    parseLimits: typeof parseLimits === "function" ? (parseLimits as Adapter["parseLimits"]) : undefined,
    effortLevels: Array.isArray(effortLevels) ? (effortLevels as readonly string[]) : undefined,
    supportsReadOnly: typeof supportsReadOnly === "boolean" ? supportsReadOnly : undefined,
    readOnlyNote: typeof readOnlyNote === "string" ? readOnlyNote : undefined,
    models: isModelInfoList(models) ? models : undefined,
    envAllowlist: Array.isArray(envAllowlist) ? (envAllowlist as readonly string[]) : undefined,
    readModels: isModelsProbe(readModels) ? readModels : undefined,
    parseModels: typeof parseModels === "function" ? (parseModels as Adapter["parseModels"]) : undefined,
    modalities: modalities ?? undefined,
    supportsSessions: typeof supportsSessions === "boolean" ? supportsSessions : undefined,
  };
}

/**
 * Structural check for a `capabilities` export. Every value must carry all
 * three port functions — a half-declared capability would pass discovery and
 * then throw inside the JobStore, turning an authoring mistake into a runtime
 * crash on a caller's dispatch. Returns null when the export is present but
 * malformed, so `toAdapter` can report it as missing.
 */
function toCapabilities(value: unknown): Record<string, Capability> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return null;

  const out: Record<string, Capability> = {};
  for (const [kind, raw] of entries) {
    if (kind.length === 0 || kind === "__proto__") return null;
    if (typeof raw !== "object" || raw === null) return null;
    const cap = raw as Record<string, unknown>;
    if (typeof cap.buildArgs !== "function") return null;
    if (typeof cap.injectContract !== "function") return null;
    if (typeof cap.parseResult !== "function") return null;
    if (cap.parseUsage !== undefined && typeof cap.parseUsage !== "function") return null;
    if (cap.terminatedNote !== undefined && typeof cap.terminatedNote !== "function") return null;
    const capModalities = cap.modalities === undefined ? undefined : toModalities(cap.modalities);
    if (capModalities === null) return null;
    const metadata = capabilityMetadata(cap);
    if (!metadata) return null;
    out[kind] = {
      ...metadata,
      buildArgs: cap.buildArgs as Capability["buildArgs"],
      injectContract: cap.injectContract as Capability["injectContract"],
      parseResult: cap.parseResult as Capability["parseResult"],
      ...(typeof cap.parseUsage === "function" ? { parseUsage: cap.parseUsage as Capability["parseUsage"] } : {}),
      ...(typeof cap.terminatedNote === "function" ? { terminatedNote: cap.terminatedNote as Capability["terminatedNote"] } : {}),
      ...(capModalities !== undefined ? { modalities: capModalities } : {}),
    };
  }
  return out;
}

const MODALITY_KEYS = ["image", "pdf", "audio", "video"] as const;

/**
 * Validate a `modalities` export and return a defensive shallow clone holding
 * only the known boolean flags, so a later mutation of the adapter module's
 * object can never change what discovery reported. Returns null when the export
 * is present but malformed (non-object, array, or a known flag that is not a
 * boolean); unknown keys are dropped.
 */
function toModalities(value: unknown): AdapterModalities | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  const out: AdapterModalities = {};
  for (const key of MODALITY_KEYS) {
    const flag = rec[key];
    if (flag === undefined) continue;
    if (typeof flag !== "boolean") return null;
    out[key] = flag;
  }
  return out;
}

/**
 * Structural check for the LimitsProbe literal. Validated here rather than
 * trusted because `limits.ts` spawns `binary` with `args`: a malformed literal
 * must be rejected at load time, not discovered at spawn time.
 */
function isLimitsProbe(value: unknown): value is LimitsProbe {
  if (typeof value !== "object" || value === null) return false;
  const probe = value as Record<string, unknown>;
  if (typeof probe.binary !== "string" || probe.binary.length === 0) return false;
  if (!Array.isArray(probe.args) || !probe.args.every((a) => typeof a === "string")) return false;
  if (probe.transport === "app-server-jsonrpc") {
    return typeof probe.method === "string" && probe.method.length > 0;
  }
  return probe.transport === "cli-stdout";
}

function isModelsProbe(value: unknown): value is ModelsProbe {
  if (typeof value !== "object" || value === null) return false;
  const probe = value as Record<string, unknown>;
  if (typeof probe.binary !== "string" || probe.binary.length === 0) return false;
  if (!Array.isArray(probe.args) || !probe.args.every((a) => typeof a === "string")) return false;
  if (probe.transport === "app-server-jsonrpc") {
    return typeof probe.method === "string" && probe.method.length > 0;
  }
  return probe.transport === "cli-stdout";
}

function isModelInfoList(value: unknown): value is readonly ModelInfo[] {
  return (
    Array.isArray(value) &&
    value.every((item) => {
      if (typeof item !== "object" || item === null) return false;
      const rec = item as Record<string, unknown>;
      if (typeof rec.id !== "string" || rec.id.length === 0) return false;
      if (
        rec.effortLevels !== undefined &&
        (!Array.isArray(rec.effortLevels) || !rec.effortLevels.every((e) => typeof e === "string"))
      ) {
        return false;
      }
      if (
        rec.serviceTiers !== undefined &&
        (!Array.isArray(rec.serviceTiers) || !rec.serviceTiers.every((t) => typeof t === "string"))
      ) {
        return false;
      }
      return true;
    })
  );
}

/**
 * Scan `dir` for adapter modules and return the valid ones. Never throws;
 * problems are reported to stderr and the offending file is skipped.
 */
export function discoverAdapters(dir: string): Adapter[] {
  const absDir = isAbsolute(dir) ? dir : resolve(dir);

  let entries: string[];
  try {
    entries = readdirSync(absDir);
  } catch (e) {
    log(`adapter discovery: cannot read directory ${absDir} — ${errMessage(e)}`);
    return [];
  }

  const adapters: Adapter[] = [];
  const seen = new Set<string>();

  for (const fileName of entries.sort()) {
    if (!isCandidate(fileName)) continue;

    const filePath = join(absDir, fileName);
    let mod: Record<string, unknown>;
    try {
      mod = require(filePath) as Record<string, unknown>;
    } catch (e) {
      log(`adapter discovery: skipping ${fileName} — failed to load: ${errMessage(e)}`);
      continue;
    }

    const result = toAdapter(mod);
    if ("missing" in result) {
      log(`adapter discovery: skipping ${fileName} — missing/invalid export(s): ${result.missing.join(", ")}`);
      continue;
    }

    if (seen.has(result.name)) {
      log(`adapter discovery: skipping ${fileName} — duplicate adapter name "${result.name}"`);
      continue;
    }
    seen.add(result.name);
    adapters.push(result);
  }

  return adapters;
}

/**
 * Resolve optional user-defined adapter directories from `SDD_ADAPTER_DIRS`
 * (PATH-style delimiter) plus `${XDG_CONFIG_HOME:-~/.config}/sdd/adapters`
 * when present on disk.
 */
export function extraAdapterDirs(): string[] {
  const dirs: string[] = [];
  const raw = process.env.SDD_ADAPTER_DIRS;
  if (typeof raw === "string" && raw.trim().length > 0) {
    for (const part of raw.split(delimiter)) {
      const trimmed = part.trim();
      if (trimmed.length > 0 && existsSync(trimmed)) dirs.push(trimmed);
    }
  }
  const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  const userDir = join(configHome, "sdd", "adapters");
  if (existsSync(userDir) && !dirs.includes(userDir)) dirs.push(userDir);
  return dirs;
}

function canonicalDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    // Discovery handles missing or unreadable directories.
    return resolve(dir);
  }
}

/**
 * Built-in names are reserved. Later external directories may override earlier external ones.
 */
export function discoverAdaptersFromDirs(dirs: string[]): Adapter[] {
  const byName = new Map<string, Adapter>();
  const builtinDir = canonicalDir(import.meta.dir);
  const reserved = new Set<string>();
  for (const dir of dirs) {
    const builtin = canonicalDir(dir) === builtinDir;
    // Load built-ins from their real location so relative imports resolve through directory aliases.
    for (const adapter of discoverAdapters(builtin ? builtinDir : dir)) {
      if (!builtin && reserved.has(adapter.name)) {
        log(`adapter discovery: skipping "${adapter.name}" from ${dir} — reserved built-in name`);
        continue;
      }
      if (builtin) reserved.add(adapter.name);
      if (byName.has(adapter.name)) {
        log(`adapter discovery: overriding "${adapter.name}" from ${dir}`);
      }
      byName.set(adapter.name, adapter);
    }
  }
  return [...byName.values()];
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Load only the entry point verified by the plugin loader. */
export function loadAdapterFile(path: string): Adapter {
  const result = toAdapter(require(path));
  if ("missing" in result) throw new Error(`${path}: invalid exports: ${result.missing.join(", ")}`);
  return result;
}
