import { buildArgs as agyArgs } from "../src/adapters/agy.ts";
import { activeCooldown, clearCooldown } from "../src/lib/cooldown.ts";
import { loadJobHistory } from "../src/lib/job-history.ts";
import { appendLedger, readLedger } from "../src/lib/ledger.ts";
import { type LimitsCapableAdapter, readAdapterLimits, readCachedAdapterLimits } from "../src/lib/limits.ts";
import { createRuntime } from "../src/tools/runtime.ts";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accountShellExports, defaultManagedAccountDir, defaultManagedEnvFile, listAdapterAccounts,
  loadAccounts, loadOptionalAccounts, parsePoolKey, poolKey, resolveAccount, sanitizeAccountMetadata, updateAccounts, saveAccounts,
} from "../src/lib/accounts.ts";
import { buildChildEnv, probeEnv } from "../src/lib/jobs.ts";

let dir: string, path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sdd-account-"));
  path = join(dir, "accounts.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("ambient defaults and active selection preserve legacy pools", () => {
  expect(resolveAccount(loadAccounts(path), "codex").poolKey).toBe("codex");
  updateAccounts(path, config => {
    config.accounts.codex = { old: { kind: "ambient" }, work: { kind: "codex_home", dir } };
    config.active.codex = "work";
  });
  const config = loadAccounts(path);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(resolveAccount(config, "codex")).toMatchObject({ poolKey: "codex@work", envOverrides: { CODEX_HOME: dir } });
  expect(resolveAccount(config, "codex", "old").poolKey).toBe("codex");
  expect(() => resolveAccount(config, "codex", "missing")).toThrow();
  expect(listAdapterAccounts(config, "codex")).toHaveLength(2);
  expect(parsePoolKey("codex@work")).toEqual({ adapter: "codex", account: "work" });
  expect(parsePoolKey("codex")).toEqual({ adapter: "codex" });
  expect(JSON.stringify(sanitizeAccountMetadata(config))).not.toContain(dir);
  const original = readFileSync(path, "utf8");
  const bad = { ...config, token: "secret" };
  expect(() => saveAccounts(bad, path)).toThrow();
  expect(readFileSync(path, "utf8")).toBe(original);
});

test("reject invalid names before path or key construction", () => {
  for (const name of ["", "../escape", "Upper", "a@b", "a ", "_", "a".repeat(65)]) {
    expect(() => poolKey(name)).toThrow();
    expect(() => defaultManagedAccountDir("agy", name)).toThrow();
    expect(() => defaultManagedEnvFile(name, "ok")).toThrow();
  }
});

test("account dotenv is private, overrides ambient and cannot expand adapter permissions", () => {
  const file = join(dir, ".env");
  writeFileSync(file, "KEY=private\nOTHER_KEY=cross\nPATH=evil\nLD_PRELOAD=evil\nHOME=evil", { mode: 0o600 });
  const config = loadAccounts(path);
  config.accounts.demo = { work: { kind: "env_file", envFile: file } };
  const resolved = resolveAccount(config, "demo", "work");
  const env = buildChildEnv(["KEY"], 2, { KEY: "ambient", SDD_EXTRA_ENV: "OTHER_KEY" }, resolved);
  expect(env).toEqual({ KEY: "private", SDD_DEPTH: "2", SDD_EXTRA_ENV: "OTHER_KEY" });
  expect(JSON.stringify(accountShellExports(resolved))).not.toContain("private");
  expect(buildChildEnv([], 1, {}, { envOverrides: { HOME: dir, LD_PRELOAD: "evil", OTHER_KEY: "bad" } }))
    .toEqual({ HOME: dir, SDD_DEPTH: "1" });
  const owner = statSync(file).uid;
  if (!process.getuid) throw new Error("Expected POSIX uid support");
  const uid = spyOn(process, "getuid").mockReturnValue(owner + 1);
  try {
    expect(() => probeEnv(["KEY"], resolved)).toThrow("owned by the current user");
  } finally {
    uid.mockRestore();
  }
  symlinkSync(file, path);
  expect(() => probeEnv(["KEY"], { ...resolved, envFile: path })).toThrow();
  for (const mode of [0o400, 0o640, 0o666]) {
    chmodSync(file, mode);
    expect(() => probeEnv(["KEY"], resolved)).toThrow();
  }
});

test("directory exports quote paths and do not expose unrelated environment keys", () => {
  const config = loadAccounts(path);
  config.accounts.claude = { work: { kind: "claude_config_dir", dir: "/tmp/a'b" } };
  const resolved = resolveAccount(config, "claude", "work");
  expect(accountShellExports({ ...resolved, envOverrides: { ...resolved.envOverrides, API_KEY: "secret" } }))
    .toEqual(["export CLAUDE_CONFIG_DIR='/tmp/a'\\''b'"]);
  expect(() => parsePoolKey("a@b@c")).toThrow();
});

test("concurrent updates survive separate processes", async () => {
  const modulePath = join(import.meta.dir, "../src/lib/accounts.ts");
  const writers = ["one", "two", "three"].map(name => Bun.spawn([process.execPath, "-e", `
    import { updateAccounts } from ${JSON.stringify(modulePath)};
    updateAccounts(${JSON.stringify(path)}, c => {
      Bun.sleepSync(20);
      c.accounts.${name} = { default: { kind: "ambient" } };
    });
  `]));
  expect(await Promise.all(writers.map(p => p.exited))).toEqual([0, 0, 0]);
  expect(Object.keys(loadAccounts(path).accounts).sort()).toEqual(["one", "three", "two"]);
});

test("runtime dispatch pins active agy account through quota settlement and persistence", async () => {
  const historyPath = join(dir, "history");
  const ledgerPath = join(dir, "ledger");
  const cooldownPath = join(dir, "cooldowns");
  updateAccounts(path, config => {
    config.accounts.demo = { work: { kind: "agy_home", dir }, old: { kind: "ambient" } };
    config.active.demo = "work";
  });
  const { jobStore } = createRuntime({
    accountsConfigPath: path, ledgerPath, budgetPath: join(dir, "budget"),
    jobStoreOptions: { logDir: dir, historyPath, cooldownPath, ledger: entry => appendLedger(entry, ledgerPath) },
  });
  try {
    const id = jobStore.dispatch({
      name: "demo", envAllowlist: [], injectContract: p => p,
      buildArgs(prompt, opts) {
        expect(agyArgs(prompt, opts).slice(0, 2)).toEqual(["agy", "--no-server"]);
        return ["/bin/sh", "-c", 'printf %s "$HOME"'];
      },
      parseResult: stdout => ({ status: "failed", errorCode: "quota", summary: stdout, artifacts: [], raw: stdout }),
    }, "test");
    updateAccounts(path, config => { config.active.demo = "old"; });
    await jobStore.wait([id]);
    expect(jobStore.get(id)).toMatchObject({ account: "work", result: { summary: dir } });
    expect(loadJobHistory(historyPath)[0]?.account).toBe("work");
    expect(readLedger({ path: ledgerPath })[0]?.account).toBe("work");
    expect(activeCooldown("demo@work", cooldownPath)).toBeDefined();
    expect(activeCooldown("demo", cooldownPath)).toBeUndefined();
  } finally {
    await jobStore.shutdown();
    clearCooldown("demo@work", cooldownPath);
  }
});

test("limits isolate concurrent and cached reads and prepend account flags", async () => {
  const binary = join(dir, "usage");
  writeFileSync(binary, '#!/bin/sh\nprintf "%s %s %s" "$1" "$2" "$HOME"\n', { mode: 0o700 });
  const adapter: LimitsCapableAdapter = {
    name: "demo", envAllowlist: [],
    readLimits: { transport: "cli-stdout", binary, args: ["usage"] },
    parseLimits: raw => ({
      plan: String(raw).trim(), windows: [], credits: null, limitReached: null,
      individualLimit: null, spendControlReached: null, resetCredits: null,
    }),
  };
  const options = ["one", "two"].map(account => ({
    account, poolKey: poolKey("demo", account), extraArgs: ["--no-server"], envOverrides: { HOME: join(dir, account) },
  }));
  const results = await Promise.all(options.map(opts => readAdapterLimits(adapter, opts)));
  for (const [i, opts] of options.entries()) {
    expect(results[i]).toMatchObject({ ok: true, snapshot: {
      account: opts.account, plan: "--no-server usage " + opts.envOverrides.HOME,
    } });
    expect(readCachedAdapterLimits(adapter, opts)).toEqual(results[i]);
  }
  expect(readCachedAdapterLimits(adapter)).toBeUndefined();
});

test("agy preserves real Git and XDG paths under an isolated HOME", () => {
  writeFileSync(join(dir, ".gitconfig"), "");
  const modulePath = join(import.meta.dir, "../src/lib/accounts.ts");
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { defaultAccountsConfigPath, resolveAccount } from ${JSON.stringify(modulePath)};
    const config = { version: 1, active: {}, accounts: { agy: { work: { kind: "agy_home", dir: "/isolated" } } } };
    console.log(JSON.stringify([defaultAccountsConfigPath(), resolveAccount(config, "agy", "work")]));
  `], { cwd: dir, env: { HOME: dir, XDG_CONFIG_HOME: join(dir, "custom") } });
  expect(child.exitCode).toBe(0);
  expect(JSON.parse(child.stdout.toString())).toEqual([
    join(dir, "custom", "sdd", "accounts.json"),
    {
      adapter: "agy", account: "work", kind: "agy_home", poolKey: "agy@work", extraArgs: ["--no-server"],
      envOverrides: {
        HOME: "/isolated", GIT_CONFIG_GLOBAL: join(dir, ".gitconfig"),
        XDG_CONFIG_HOME: join(dir, "custom"), XDG_STATE_HOME: join(dir, ".local", "state"),
        XDG_CACHE_HOME: join(dir, ".cache"),
      },
    },
  ]);
});

test("invalid metadata and nested credentials cannot replace a valid account file", () => {
  const config = loadAccounts(path);
  saveAccounts(config, path);
  const entry = { kind: "ambient", apiKey: "forbidden" } as const;
  config.accounts.demo = { example: entry };
  expect(() => saveAccounts(config, path)).toThrow();
  expect(readFileSync(path, "utf8")).not.toContain("forbidden");
  writeFileSync(path, '{"version":1,"active":{"demo":"missing"},"accounts":{}}');
  expect(() => loadAccounts(path)).toThrow();
});

test("an explicit account overrides active selection and reaches the child through the allowlist", async () => {
  const envFile = join(dir, ".env");
  writeFileSync(envFile, "DEMO_VALUE=selected\nCROSS_ADAPTER_KEY=blocked\n", { mode: 0o600 });
  updateAccounts(path, config => {
    config.active.demo = "old";
    config.accounts.demo = { old: { kind: "ambient" }, work: { kind: "env_file", envFile } };
  });
  const { jobStore } = createRuntime({
    accountsConfigPath: path, ledgerPath: join(dir, "ledger"), budgetPath: join(dir, "budget"),
    jobStoreOptions: { logDir: dir },
  });
  try {
    const id = jobStore.dispatch({
      name: "demo", envAllowlist: ["DEMO_VALUE"], injectContract: p => p,
      buildArgs: () => ["/bin/sh", "-c", 'printf "%s/%s" "$DEMO_VALUE" "$CROSS_ADAPTER_KEY"'],
      parseResult: stdout => ({ status: "done", summary: stdout, artifacts: [], raw: stdout }),
    }, "test", { account: "work" });
    await jobStore.wait([id]);
    expect(jobStore.get(id)).toMatchObject({ account: "work", result: { summary: "selected/" } });
  } finally {
    await jobStore.shutdown();
  }
});

test("legacy entries without capacity metadata still load and resolve unchanged", () => {
  writeFileSync(path, JSON.stringify({
    version: 1, active: { codex: "work" },
    accounts: { codex: { work: { kind: "codex_home", dir, label: "Work", priority: 2 } }, claude: { base: { kind: "ambient" } } },
  }), { mode: 0o600 });
  const config = loadAccounts(path);
  const resolved = resolveAccount(config, "codex");
  expect(resolved).toEqual({
    adapter: "codex", account: "work", kind: "codex_home", poolKey: "codex@work", extraArgs: [],
    priority: 2, envOverrides: { CODEX_HOME: dir },
  });
  expect(sanitizeAccountMetadata(config).accounts).toEqual({
    codex: { work: { kind: "codex_home", priority: 2 } }, claude: { base: { kind: "ambient" } },
  });
});

test("planTier, capacity and reservePct validate, resolve and survive a save", () => {
  updateAccounts(path, config => {
    config.accounts.claude = {
      max: { kind: "claude_config_dir", dir, planTier: "max_20x", reservePct: 10 },
      split: { kind: "ambient", capacity: { weekly: 10, "5h": 20 } },
    };
    config.accounts.codex = { team: { kind: "codex_home", dir, capacity: 3.5, reservePct: 0 } };
  });
  const config = loadAccounts(path);
  expect(resolveAccount(config, "claude", "max")).toMatchObject({ planTier: "max_20x", reservePct: 10 });
  expect(resolveAccount(config, "claude", "split").capacity).toEqual({ weekly: 10, "5h": 20 });
  expect(resolveAccount(config, "codex", "team")).toMatchObject({ capacity: 3.5, reservePct: 0 });
  expect(resolveAccount(config, "codex", "team").planTier).toBeUndefined();
});

test("invalid capacity metadata is rejected without touching the file", () => {
  updateAccounts(path, config => { config.accounts.claude = { a: { kind: "ambient" } }; });
  const original = readFileSync(path, "utf8");
  const bad: unknown[] = [
    { planTier: "Max" }, { planTier: "-max" }, { planTier: "a".repeat(33) }, { planTier: "max 5x" },
    { capacity: 0 }, { capacity: -1 }, { capacity: Number.POSITIVE_INFINITY }, { capacity: Number.NaN },
    { capacity: { weekly: 0 } }, { capacity: { weekly: "5" } }, { capacity: { "Bad Key": 1 } }, { capacity: "5" },
    { reservePct: -1 }, { reservePct: 101 }, { reservePct: Number.NaN }, { reservePct: Number.POSITIVE_INFINITY },
  ];
  for (const extra of bad) {
    const config = loadAccounts(path);
    const next = { ...config, accounts: { claude: { a: { kind: "ambient", ...(extra as object) } } } };
    expect(() => saveAccounts(next as never, path)).toThrow();
    expect(readFileSync(path, "utf8")).toBe(original);
  }
  for (const ok of [{ planTier: "max_20x" }, { planTier: "a".repeat(32) }, { reservePct: 0 }, { reservePct: 100 }, { capacity: 0.5 }]) {
    const config = loadAccounts(path);
    saveAccounts({ ...config, accounts: { claude: { a: { kind: "ambient", ...ok } } } }, path);
  }
});

test("sanitized metadata exposes routing fields only, never label, paths or identity", () => {
  const envFile = join(dir, "secret.env");
  const config = loadAccounts(path);
  config.accounts.claude = {
    work: {
      kind: "claude_config_dir", dir, label: "person@example.com", planTier: "max_5x",
      capacity: { weekly: 5 }, priority: 3, explicitOnly: true, reservePct: 15,
    },
  };
  config.accounts.codex = { key: { kind: "env_file", envFile, label: "Personal" } };
  config.active.claude = "work";
  const sanitized = sanitizeAccountMetadata(config);
  expect(sanitized.accounts).toEqual({
    claude: { work: { kind: "claude_config_dir", planTier: "max_5x", capacity: { weekly: 5 }, priority: 3, explicitOnly: true, reservePct: 15 } },
    codex: { key: { kind: "env_file" } },
  });
  const json = JSON.stringify(sanitized);
  for (const leak of [dir, envFile, "person@example.com", "@", "Personal", "label", "envFile", "\"dir\""]) {
    expect(json).not.toContain(leak);
  }
  // The exposed capacity map is a copy, not a live reference into config.
  const cap = sanitized.accounts.claude?.work?.capacity;
  if (typeof cap === "object") cap.weekly = 99;
  expect(config.accounts.claude.work?.capacity).toEqual({ weekly: 5 });
});

test("loadOptionalAccounts: no path is an empty config and never reads ~/.config/sdd/accounts.json", () => {
  expect(loadOptionalAccounts()).toEqual({ version: 1, active: {}, accounts: {} });
  expect(loadOptionalAccounts(undefined)).toEqual({ version: 1, active: {}, accounts: {} });
});

test("createRuntime() leaves accountsConfigPath unset so bare test runtimes stay hermetic", () => {
  expect(createRuntime().accountsConfigPath).toBeUndefined();
  expect(createRuntime({ accountsConfigPath: "/x/accounts.json" }).accountsConfigPath).toBe("/x/accounts.json");
  expect(createRuntime({ jobStoreOptions: { accountsConfigPath: "/y/accounts.json" } }).accountsConfigPath).toBe("/y/accounts.json");
});
