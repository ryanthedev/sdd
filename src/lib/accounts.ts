import { randomUUID } from "node:crypto";
import {
  closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync,
  renameSync, rmSync, rmdirSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";

export const accountNameSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
const localPath = z.string().refine(value => isAbsolute(value) && !value.includes("\0"));
const planTierSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);
const positiveUnits = z.number().finite().positive();
/** A single capacity for every window, or per-window capacities keyed like `5h` / `weekly`. */
const capacitySchema = z.union([positiveUnits, z.record(z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/), positiveUnits)]);
const routing = {
  label: z.string().optional(),
  explicitOnly: z.boolean().optional(),
  priority: z.number().optional(),
  planTier: planTierSchema.optional(),
  capacity: capacitySchema.optional(),
  reservePct: z.number().finite().min(0).max(100).optional(),
};
export type AccountCapacity = z.infer<typeof capacitySchema>;
const entrySchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...routing, kind: z.literal("ambient") }),
  z.strictObject({ ...routing, kind: z.enum(["claude_config_dir", "codex_home", "agy_home", "grok_home"]), dir: localPath }),
  z.strictObject({ ...routing, kind: z.literal("env_file"), envFile: localPath }),
]);
const schema = z.strictObject({
  version: z.literal(1),
  active: z.record(accountNameSchema, accountNameSchema),
  accounts: z.record(accountNameSchema, z.record(accountNameSchema, entrySchema)),
});
export type AccountEntry = z.infer<typeof entrySchema>;
export type AccountsConfig = z.infer<typeof schema>;

function checkName(value: string): string {
  if (!accountNameSchema.safeParse(value).success) throw new Error("Invalid adapter or account name");
  return value;
}

function validate(value: unknown): AccountsConfig {
  const result = schema.safeParse(value);
  if (!result.success) throw new Error("Invalid accounts metadata");
  const config = result.data;
  for (const [adapter, account] of Object.entries(config.active)) {
    if (!Object.hasOwn(config.accounts, adapter) || !Object.hasOwn(config.accounts[adapter]!, account)) {
      throw new Error("Unknown active account");
    }
  }
  return config;
}

export function defaultAccountsConfigPath(): string {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "sdd", "accounts.json");
}

export function defaultManagedAccountDir(adapter: string, account: string): string {
  return join(dirname(defaultAccountsConfigPath()), "accounts", checkName(adapter), checkName(account));
}

export function defaultManagedEnvFile(adapter: string, account: string): string {
  return join(defaultManagedAccountDir(adapter, account), ".env");
}

export function loadAccounts(path = defaultAccountsConfigPath()): AccountsConfig {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { version: 1, active: {}, accounts: {} };
    }
    throw error;
  }
  return validate(JSON.parse(raw));
}

// Hold the lock across read/modify/rename. Never break another writer's lock.
function writeLocked(path: string, produce: () => AccountsConfig): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = path + ".lock";
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST") || Date.now() >= deadline) throw error;
      Bun.sleepSync(10);
    }
  }
  const temp = path + "." + randomUUID();
  try {
    const config = validate(produce());
    writeFileSync(temp, JSON.stringify(config, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } finally {
    try { rmSync(temp, { force: true }); } finally { rmdirSync(lock); }
  }
}

/** Accounts config at `path`, or an empty config when no path is wired (hermetic tests, hand-built runtimes). */
export function loadOptionalAccounts(path?: string): AccountsConfig {
  return path ? loadAccounts(path) : { version: 1, active: {}, accounts: {} };
}

export function saveAccounts(config: AccountsConfig, path = defaultAccountsConfigPath()): void {
  writeLocked(path, () => config);
}

export function updateAccounts(path: string, mutate: (config: AccountsConfig) => void): void {
  writeLocked(path, () => {
    const config = loadAccounts(path);
    mutate(config);
    return config;
  });
}

// Validate the same descriptor that supplies the bytes, even if the path changes.
export function readAccountEnvFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600 || stat.uid !== process.getuid?.()) {
      throw new Error("Account env file must be a regular file owned by the current user with mode 0600");
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

export function poolKey(adapter: string, account?: string, entry?: AccountEntry): string {
  checkName(adapter);
  if (account === undefined) return adapter;
  checkName(account);
  return entry?.kind === "ambient" ? adapter : adapter + "@" + account;
}

export function parsePoolKey(key: string): { adapter: string; account?: string } {
  const [adapter, account, extra] = key.split("@");
  if (extra !== undefined) throw new Error("Invalid pool key");
  return { adapter: checkName(adapter!), ...(account !== undefined && { account: checkName(account) }) };
}

export interface AccountEnvironment {
  envOverrides?: Record<string, string>;
  envFile?: string;
  envFileOverridesAmbient?: boolean;
}

export interface ResolvedAccount extends AccountEnvironment {
  adapter: string;
  account?: string;
  kind: AccountEntry["kind"];
  poolKey: string;
  extraArgs: string[];
  explicitOnly?: boolean;
  priority?: number;
  planTier?: string;
  capacity?: AccountCapacity;
  reservePct?: number;
}

function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

export function resolveAccount(config: AccountsConfig, adapter: string, requestedAccount?: string): ResolvedAccount {
  const account = requestedAccount ?? own(config.active, adapter);
  const key = poolKey(adapter, account);
  if (account === undefined) return { adapter, kind: "ambient", poolKey: key, extraArgs: [] };
  const entry = own(own(config.accounts, adapter) ?? {}, account);
  if (!entry) throw new Error("Unknown account " + key);
  if (adapter === "grok5" && entry.kind !== "ambient" && entry.kind !== "grok_home") {
    throw new Error("grok5 requires grok_home or ambient OAuth, refusing " + entry.kind);
  }
  if (entry.kind === "grok_home" && adapter !== "grok5") throw new Error("grok_home requires grok5");
  const result: ResolvedAccount = { adapter, account, kind: entry.kind, poolKey: poolKey(adapter, account, entry), extraArgs: [] };
  if (entry.explicitOnly !== undefined) result.explicitOnly = entry.explicitOnly;
  if (entry.priority !== undefined) result.priority = entry.priority;
  if (entry.planTier !== undefined) result.planTier = entry.planTier;
  if (entry.capacity !== undefined) result.capacity = copyCapacity(entry.capacity);
  if (entry.reservePct !== undefined) result.reservePct = entry.reservePct;
  switch (entry.kind) {
    case "ambient": return result;
    case "env_file": return { ...result, envFile: entry.envFile, envFileOverridesAmbient: true };
    case "claude_config_dir": return { ...result, envOverrides: { CLAUDE_CONFIG_DIR: entry.dir } };
    case "grok_home": return { ...result, envOverrides: { GROK_HOME: entry.dir } };
    case "codex_home": return { ...result, envOverrides: { CODEX_HOME: entry.dir } };
    case "agy_home": {
      const home = homedir();
      const git = join(home, ".gitconfig");
      const envOverrides: Record<string, string> = {
        HOME: entry.dir,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME || join(home, ".config"),
        XDG_STATE_HOME: process.env.XDG_STATE_HOME || join(home, ".local", "state"),
        XDG_CACHE_HOME: process.env.XDG_CACHE_HOME || join(home, ".cache"),
      };
      if (process.env.GIT_CONFIG_GLOBAL || existsSync(git)) envOverrides.GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_GLOBAL || git;
      return { ...result, envOverrides, extraArgs: ["--no-server"] };
    }
  }
}

export function listAdapterAccounts(config: AccountsConfig, adapter: string): ResolvedAccount[] {
  const names = Object.keys(own(config.accounts, checkName(adapter)) ?? {}).sort();
  return names.length ? names.map(name => resolveAccount(config, adapter, name)) : [resolveAccount(config, adapter)];
}

export function accountShellExports(resolved: ResolvedAccount): string[] {
  if (resolved.kind === "env_file" || resolved.kind === "ambient") return [];
  return Object.entries(resolved.envOverrides ?? {})
    .filter(([key]) => isolationKeys.has(key))
    .map(([key, value]) => "export " + key + "='" + value.replaceAll("'", "'\\''") + "'");
}

export const isolationKeys: ReadonlySet<string> = new Set([
  "CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME", "HOME", "GIT_CONFIG_GLOBAL", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME",
]);

function copyCapacity(capacity: AccountCapacity): AccountCapacity {
  return typeof capacity === "number" ? capacity : { ...capacity };
}

/** Routing metadata safe to expose over MCP/HTTP. Never label, dir, envFile or secrets. */
export interface SanitizedAccountEntry {
  kind: AccountEntry["kind"];
  planTier?: string;
  capacity?: AccountCapacity;
  priority?: number;
  explicitOnly?: boolean;
  reservePct?: number;
}

/** Allowlist, not denylist: a field added to the schema later stays private until named here. */
function sanitizeEntry(entry: AccountEntry): SanitizedAccountEntry {
  const out: SanitizedAccountEntry = { kind: entry.kind };
  if (entry.planTier !== undefined) out.planTier = entry.planTier;
  if (entry.capacity !== undefined) out.capacity = copyCapacity(entry.capacity);
  if (entry.priority !== undefined) out.priority = entry.priority;
  if (entry.explicitOnly !== undefined) out.explicitOnly = entry.explicitOnly;
  if (entry.reservePct !== undefined) out.reservePct = entry.reservePct;
  return out;
}

export function sanitizeAccountMetadata(config: AccountsConfig): {
  version: AccountsConfig["version"];
  active: Record<string, string>;
  accounts: Record<string, Record<string, SanitizedAccountEntry>>;
} {
  const { version, active, accounts } = validate(config);
  return {
    version, active,
    accounts: Object.fromEntries(Object.entries(accounts).map(([adapter, entries]) => [
      adapter, Object.fromEntries(Object.entries(entries).map(([name, entry]) => [name, sanitizeEntry(entry)])),
    ])),
  };
}

/** Active first. An implicit ambient account shares the legacy pool with any named ambient entry. */
export function routingAccounts(config: AccountsConfig, adapter: string): ResolvedAccount[] {
  if (!Object.hasOwn(config.accounts, adapter)) return [{ adapter, kind: "ambient", poolKey: adapter, extraArgs: [] }];
  const accounts = listAdapterAccounts(config, adapter);
  const active = resolveAccount(config, adapter);
  const first = accounts.find(a => a.account === active.account) ??
    accounts.find(a => a.poolKey === active.poolKey) ?? active;
  return [first, ...accounts.filter(a => a !== first)];
}
