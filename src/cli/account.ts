import { lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { createSddHttpClient, type SddHttpClientOptions } from "../daemon/http-client.ts";
import {
  accountNameSchema,
  accountShellExports,
  defaultAccountsConfigPath,
  loadAccounts,
  readAccountEnvFile,
  resolveAccount,
  updateAccounts,
  type AccountEntry,
  type ResolvedAccount,
} from "../lib/accounts.ts";
import { clearLimitsCache, readAdapterLimits } from "../lib/limits.ts";
import { useAccount } from "../tools/accounts.ts";
import { findAdapter } from "../tools/runtime.ts";
import { createCliRuntime } from "./runtime.ts";
import type { CliIo } from "./sdd.ts";

export interface AccountDeps extends Partial<CliIo> {
  accountsConfigPath?: string;
  fetch?: SddHttpClientOptions["fetch"];
  run?: typeof runAuth;
  limits?: typeof readAdapterLimits;
}

function directoryKind(adapter: string) {
  switch (adapter) {
    case "claude":
      return "claude_config_dir";
    case "codex":
      return "codex_home";
    case "agy":
      return "agy_home";
  }
}

function keyName(adapter: string) {
  if (adapter.startsWith("openai") || adapter.startsWith("gpt-")) return "OPENAI_API_KEY";
  if (adapter === "claude") return "ANTHROPIC_API_KEY";
  if (adapter === "codex") return "OPENAI_API_KEY";
  if (adapter.startsWith("gemini")) return "GEMINI_API_KEY";
  return adapter.toUpperCase().replace(/[^A-Z0-9]/g, "_") + "_API_KEY";
}

// Reject redirected parents as well as a redirected leaf. A sibling account is
// never an acceptable purge target, even if it lives below the managed root.
function managedHome(path: string, adapter: string, name: string, create: boolean) {
  const base = dirname(path);
  if (create) mkdirSync(base, { recursive: true, mode: 0o700 });
  let dir = realpathSync(base);
  for (const part of ["accounts", adapter, name]) {
    dir = join(dir, part);
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) {
      throw new Error("Refusing redirected managed account directory");
    }
  }
  return dir;
}

function purge(path: string, adapter: string, name: string, entry: AccountEntry) {
  if (entry.kind === "ambient") return;
  const target = entry.kind === "env_file" ? entry.envFile : entry.dir;
  const root = join(realpathSync(dirname(path)), "accounts");
  if (!realpathSync(target).startsWith(root + "/")) {
    throw new Error("Refusing to purge an external account path");
  }
  const dir = managedHome(path, adapter, name, false);
  const file = entry.kind === "env_file";
  const expected = file ? join(dir, ".env") : dir;
  if (
    lstatSync(target).isSymbolicLink() ||
    realpathSync(target) !== expected ||
    (file && !lstatSync(expected).isFile())
  ) {
    throw new Error("Refusing to purge a path outside this managed account");
  }
  rmSync(expected, { recursive: !file });
}

function createEntry(path: string, adapter: string, name: string, ambient: boolean, dir?: string, file?: string) {
  const kind = directoryKind(adapter);
  let entry: AccountEntry;
  if (ambient) entry = { kind: "ambient" };
  else if (file) entry = { kind: "env_file", envFile: resolve(file) };
  else if (kind) entry = { kind, dir: dir ? resolve(dir) : managedHome(path, adapter, name, true) };
  else {
    const envFile = join(managedHome(path, adapter, name, true), ".env");
    if (!lstatSync(envFile, { throwIfNoEntry: false })) {
      writeFileSync(envFile, `# Set the credential below\n${keyName(adapter)}=\n`, { flag: "wx", mode: 0o600 });
    }
    readAccountEnvFile(envFile);
    entry = { kind: "env_file", envFile };
  }
  return entry;
}

async function runAuth(cmd: string[], env: NodeJS.ProcessEnv, interactive: boolean) {
  if (interactive) {
    const proc = Bun.spawn(cmd, { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    return { code: await proc.exited, text: "" };
  }
  const result = Bun.spawnSync(cmd, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 15000 });
  return { code: result.exitCode, text: result.stdout.toString() + "\n" + result.stderr.toString() };
}

async function auth(pool: ResolvedAccount, login: boolean, run = runAuth) {
  const { adapter, envOverrides, envFile } = pool;
  if (envFile) {
    const vars = parseEnv(readAccountEnvFile(envFile));
    return { authenticated: !!vars[keyName(adapter)]?.trim() };
  }
  const cmd =
    adapter === "claude"
      ? ["claude", "auth", login ? "login" : "status"]
      : adapter === "codex"
        ? ["codex", "login", ...(login ? [] : ["status"])]
        : adapter === "agy"
          ? ["agy", "--no-server", "login", ...(login ? [] : ["--status"])]
          : undefined;
  if (!cmd) {
    if (login) throw new Error("No interactive login for this adapter");
    return { authenticated: !!process.env[keyName(adapter)]?.trim() };
  }
  const env = { ...process.env, ...envOverrides };
  if (envOverrides) {
    for (const key of [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
    ])
      delete env[key];
  }
  const { code, text } = await run(cmd, env, login).catch(() => {
    throw new Error("Unable to run " + adapter + " authentication command");
  });
  if (login && code !== 0) throw new Error("Interactive login failed");
  // Vendor output can include credentials. Extract only an email identity.
  const authenticated = code === 0 && !/not (?:logged|signed) in|logged out|"loggedIn"\s*:\s*false/i.test(text);
  const identity = authenticated
    ? text.match(/(?:^|["']?email["']?\s*[:=]|(?:logged|signed) in as)\s*["']?([\w.+-]+@[\w.-]+\.[a-z]{2,})/im)?.[1]
    : undefined;
  return { authenticated, identity };
}

async function status(pools: ResolvedAccount[], refresh: boolean, deps: AccountDeps) {
  const rt = createCliRuntime();
  try {
    const rows = [];
    for (const pool of pools) {
      const adapter = findAdapter(rt, pool.adapter);
      const info = await auth(pool, false, deps.run);
      const limits =
        adapter?.readLimits && adapter.parseLimits
          ? await (deps.limits ?? readAdapterLimits)(adapter, { ...pool, refresh })
          : undefined;
      const usage = limits?.ok ? limits.snapshot.windows.map((w) => w.usedPercent).filter(Number.isFinite) : [];
      const headroomPct =
        limits?.ok && (limits.snapshot.limitReached || limits.snapshot.spendControlReached)
          ? 0
          : usage.length
            ? Math.max(0, 100 - Math.max(...usage))
            : null;
      rows.push({ adapter: pool.adapter, account: pool.account, kind: pool.kind, ...info, headroomPct });
    }
    return rows;
  } finally {
    await rt.jobStore.shutdown();
  }
}

export async function runAccount(argv: readonly string[], deps: AccountDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? ((s) => process.stdout.write(s));
  const stderr = deps.stderr ?? ((s) => process.stderr.write(s));
  const path = deps.accountsConfigPath ?? defaultAccountsConfigPath();
  let exit = 2;
  try {
    const [action, ...args] = argv;
    const { values: v, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        json: { type: "boolean" },
        refresh: { type: "boolean" },
        purge: { type: "boolean" },
        activate: { type: "boolean" },
        ambient: { type: "boolean" },
        "explicit-only": { type: "boolean" },
        priority: { type: "string" },
        label: { type: "string" },
        dir: { type: "string" },
        "env-file": { type: "string" },
      },
    });
    const [adapter, name] = positionals;
    const flags = new Map([
      ["list", ["json"]],
      ["status", ["json", "refresh"]],
      ["env", []],
      ["login", []],
      ["add", ["json", "activate", "ambient", "explicit-only", "priority", "label", "dir", "env-file"]],
      ["remove", ["json", "purge"]],
      ["use", ["json"]],
    ]);
    const allowed = action && flags.get(action);
    if (
      !allowed ||
      Object.keys(v).some((k) => !allowed.includes(k)) ||
      positionals.length > (action === "list" ? 1 : 2) ||
      positionals.some((s) => !accountNameSchema.safeParse(s).success)
    ) {
      throw new Error("Expected list|add|login|use|status|remove|env with valid arguments");
    }
    const print = (data: unknown, text: string) => stdout((v.json ? JSON.stringify(data, null, 2) : text) + "\n");
    if (action === "list" || action === "status") {
      exit = 1;
      const config = loadAccounts(path);
      if (adapter && name) resolveAccount(config, adapter, name);
      const rows = Object.entries(config.accounts).flatMap(([a, entries]) =>
        Object.entries(entries)
          .filter(([n]) => (!adapter || adapter === a) && (!name || name === n))
          .map(([account, { kind, label, priority, explicitOnly }]) => ({
            adapter: a,
            account,
            kind,
            label,
            priority,
            explicitOnly,
            active: config.active[a] === account,
          })),
      );
      if (action === "list") {
        print(
          { accounts: rows },
          rows
            .map((r) => `${r.active ? "*" : " "} ${r.adapter}@${r.account}  ${r.kind} ${r.label ?? ""}`.trimEnd())
            .join("\n") || "No configured accounts",
        );
      } else {
        const results = await status(
          rows.map((r) => resolveAccount(config, r.adapter, r.account)),
          !!v.refresh,
          deps,
        );
        print(
          { accounts: results },
          results
            .map(
              (r) =>
                `${r.adapter}@${r.account}  ${r.authenticated ? (r.identity ?? "authenticated") : "not authenticated"}  ${r.headroomPct ?? "unknown"}${r.headroomPct === null ? "" : "%"} headroom`,
            )
            .join("\n") || "No configured accounts",
        );
      }
      return 0;
    }
    if (!adapter) throw new Error("Expected adapter");
    if (action === "env") {
      exit = 1;
      const pool = resolveAccount(loadAccounts(path), adapter, name);
      if (pool.envFile) throw new Error("Refusing to export env_file credentials");
      for (const line of accountShellExports(pool)) stdout(line + "\n");
      return 0;
    }
    if (!name) throw new Error("Expected account name");
    const file = v["env-file"];
    const kind = directoryKind(adapter);
    if (
      [v.ambient, v.dir, file].filter((x) => x !== undefined).length > 1 ||
      v.dir === "" ||
      file === "" ||
      (v.dir && !kind) ||
      (v.priority !== undefined && (!v.priority.trim() || !Number.isFinite(Number(v.priority))))
    ) {
      throw new Error("Invalid account location or priority");
    }
    exit = 1;
    if (action === "login") {
      const pool = resolveAccount(loadAccounts(path), adapter, name);
      if (pool.envFile) stdout(`Set ${keyName(adapter)} in ${pool.envFile} (owner-only .env, mode 0600).\n`);
      else await auth(pool, true, deps.run);
      return 0;
    }
    let source: "daemon" | "local" | undefined;
    if (action === "use") {
      const client = createSddHttpClient({ fetch: deps.fetch });
      const healthy = await client.health({ signal: AbortSignal.timeout(3000) }).then(
        (r) => r.ok,
        () => false,
      );
      source = healthy ? "daemon" : "local";
      if (healthy) {
        await client.useAccount(adapter, name);
        clearLimitsCache();
      } else useAccount(path, adapter, name);
    } else {
      updateAccounts(path, (config) => {
        if (!Object.hasOwn(config.accounts, adapter)) config.accounts[adapter] = {};
        const entries = config.accounts[adapter]!;
        if (action === "remove") {
          resolveAccount(config, adapter, name);
          if (v.purge) purge(path, adapter, name, entries[name]!);
          delete entries[name];
          if (!Object.keys(entries).length) delete config.accounts[adapter];
          if (config.active[adapter] === name) delete config.active[adapter];
          return;
        }
        if (Object.hasOwn(entries, name)) throw new Error("Account already exists");
        const entry = createEntry(path, adapter, name, !!v.ambient, v.dir, file);
        if (v.priority !== undefined) entry.priority = Number(v.priority);
        if (v.label !== undefined) entry.label = v.label;
        if (v["explicit-only"]) entry.explicitOnly = true;
        entries[name] = entry;
        if (v.activate) config.active[adapter] = name;
      });
      clearLimitsCache();
    }
    print(
      { ok: true, action, adapter, account: name, source },
      `${action} ${adapter}@${name}${source ? " (" + source + ")" : ""}`,
    );
    return 0;
  } catch (error) {
    stderr(
      "sdd account: " +
        (error instanceof Error && !(error instanceof SyntaxError) ? error.message : "Invalid account data") +
        "\n",
    );
    return exit;
  }
}
