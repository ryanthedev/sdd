import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAccount, runAuth, type AccountDeps } from "../src/cli/account.ts";
import { loadAccounts, routingAccounts } from "../src/lib/accounts.ts";
import { createRuntime } from "../src/tools/runtime.ts";

const dirs: string[] = [];
/** Hermetic runtime: every state path lives in the fixture dir, never the caller's real state. */
function hermetic(dir: string): Pick<AccountDeps, "runtime" | "which"> {
  return {
    which: () => "/usr/bin/true",
    runtime: (accountsConfigPath) => createRuntime({
      accountsConfigPath,
      cooldownPath: join(dir, "cooldowns.jsonl"),
      quotaSamplesPath: join(dir, "samples.jsonl"),
      routeHistoryPath: join(dir, "route-history.jsonl"),
      routerConfigPath: join(dir, "router.json"),
      ledgerPath: join(dir, "ledger.jsonl"),
      budgetPath: join(dir, "budget.json"),
      jobStoreOptions: { logDir: join(dir, "logs") },
    }),
  };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "cli-account-"));
  dirs.push(dir);
  const accountsConfigPath = join(dir, "accounts.json");
  const run = async (...args: string[]) => {
    let out = "";
    const write = (s: string) => {
      out += s;
    };
    const code = await runAccount(args, {
      ...hermetic(dir),
      accountsConfigPath,
      stdout: write,
      stderr: write,
      fetch: async () => {
        throw new Error("offline");
      },
    });
    return { code, out };
  };
  return { dir, run, config: () => loadAccounts(accountsConfigPath) };
}

test("managed home lifecycle and offline activation", async () => {
  const { dir, run, config } = fixture();
  expect((await run("add", "claude", "work", "--priority", "3", "--label", "Work", "--explicit-only")).code).toBe(0);
  const home = join(dir, "accounts/claude/work");
  expect(statSync(home).mode & 0o777).toBe(0o700);
  expect(config().accounts.claude?.work).toMatchObject({ label: "Work", priority: 3, explicitOnly: true });
  expect((await run("add", "claude", "work")).code).toBeGreaterThan(0);
  expect((await run("use", "claude", "work")).code).toBe(0);
  expect(config().active.claude).toBe("work");
  expect((await run("env", "claude")).out).toContain("export CLAUDE_CONFIG_DIR=");
  expect((await run("list", "--json")).out).toContain("work");
  expect((await run("remove", "claude", "work", "--purge")).code).toBe(0);
  expect(existsSync(home)).toBe(false);
  expect(config().active).toEqual({});
});

test("private env files, login guidance and secret-free status", async () => {
  const { dir, run } = fixture();
  expect((await run("add", "gemini", "paid", "--activate")).code).toBe(0);
  const file = join(dir, "accounts/gemini/paid/.env");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  writeFileSync(file, "GEMINI_API_KEY=SECRET");
  expect((await run("login", "gemini", "paid")).out).toContain("0600");
  expect((await run("env", "gemini")).code).toBeGreaterThan(0);
  const status = await run("status", "gemini", "paid", "--json");
  expect(status.out).toContain('"authenticated": true');
  expect(status.out).not.toContain("SECRET");
});

test("the grok env file names XAI_API_KEY, the only key that logs grok in", async () => {
  const { dir, run } = fixture();
  expect((await run("add", "grok", "paid", "--activate")).code).toBe(0);
  const file = join(dir, "accounts/grok/paid/.env");
  expect(readFileSync(file, "utf8")).toContain("\nXAI_API_KEY=\n");
  expect((await run("login", "grok", "paid")).out).toContain("Set XAI_API_KEY in");
  writeFileSync(file, "GROK_API_KEY=SECRET");
  expect((await run("status", "grok", "paid", "--json")).out).toContain('"authenticated": false');
  writeFileSync(file, "XAI_API_KEY=SECRET");
  expect((await run("status", "grok", "paid", "--json")).out).toContain('"authenticated": true');
});

test("purge refuses external and symlinked homes without removing config", async () => {
  const { dir, run, config } = fixture();
  expect((await run("add", "codex", "external", "--dir", join(dir, "external-home"))).code).toBe(0);
  expect((await run("remove", "codex", "external", "--purge")).code).toBeGreaterThan(0);
  await run("add", "codex", "linked");
  const home = join(dir, "accounts/codex/linked");
  rmSync(home, { recursive: true });
  symlinkSync(dir, home);
  expect((await run("remove", "codex", "linked", "--purge")).code).toBeGreaterThan(0);
  expect(Object.keys(config().accounts.codex!)).toHaveLength(2);
});

test("interactive login and live status isolate each vendor and discard raw auth output", async () => {
  const { dir, run } = fixture();
  // Window names are each vendor's real judged window, so the shared gate evaluator reads them.
  for (const [adapter, key, login, status, windowName] of [
    ["claude", "CLAUDE_CONFIG_DIR", "claude auth login", "claude auth status", "weekly"],
    ["codex", "CODEX_HOME", "codex login", "codex login status", "weekly"],
    ["agy", "HOME", "agy --no-server login", "agy --no-server login --status", "gemini-weekly"],
  ] as const) {
    expect((await run("add", adapter, "work")).code).toBe(0);
    for (const action of ["login", "status"]) {
      let out = "";
      const calls: string[] = [];
      const code = await runAccount(
        [action, adapter, "work", ...(action === "status" ? ["--json", "--refresh"] : [])],
        {
          ...hermetic(dir),
          accountsConfigPath: join(dir, "accounts.json"),
          stdout: (s) => {
            out += s;
          },
          stderr: (s) => {
            out += s;
          },
          run: async (cmd, env, interactive) => {
            calls.push(cmd.join(" "));
            expect(interactive).toBe(action === "login" && calls.length === 1);
            expect(env[key]).toEndWith("/accounts/" + adapter + "/work");
            // Each vendor's own affirmative status wording.
            const text =
              adapter === "claude"
                ? '{"loggedIn":true,"email":"worker@example.org","token":"SECRET"}'
                : adapter === "codex"
                  ? "Logged in as worker@example.org (token SECRET)"
                  : "Signed in as worker@example.org (token SECRET)";
            return { code: 0, text };
          },
          limits: async (_, opts) => {
            expect(opts?.refresh).toBe(true);
            expect(opts?.poolKey).toBe(adapter + "@work");
            return {
              ok: true,
              snapshot: {
                adapter,
                plan: null,
                credits: null,
                limitReached: null,
                individualLimit: null,
                spendControlReached: null,
                resetCredits: null,
                fetchedAt: 1,
                windows: [{ name: windowName, usedPercent: 37, resetsAt: null, windowMinutes: null }],
              },
            };
          },
        },
      );
      expect(code).toBe(0);
      // Claude login re-reads `claude auth status` once to detect an unset plan tier.
      expect(calls).toEqual(action === "login" ? (adapter === "claude" ? [login, status] : [login]) : [status]);
      if (action === "status") {
        expect(out).toContain("worker@example.org");
        expect(out).toContain('"headroomPct": 63');
      }
      expect(out).not.toContain("SECRET");
    }
  }
});

test("healthy daemon owns the switch, including a rejected POST", async () => {
  const { dir, run, config } = fixture();
  await run("add", "codex", "work", "--ambient");
  for (const ok of [true, false]) {
    const calls: string[] = [];
    const code = await runAccount(["use", "codex", "work", "--json"], {
      accountsConfigPath: join(dir, "accounts.json"),
      stdout: () => {},
      stderr: () => {},
      fetch: async (url, init) => {
        const req = new Request(url, init);
        calls.push(req.method + " " + new URL(req.url).pathname);
        if (req.method === "GET") return Response.json({ ok: true });
        expect(await req.json()).toEqual({ account: "work" });
        return Response.json({ ok }, { status: ok ? 200 : 400 });
      },
    });
    expect(code).toBe(ok ? 0 : 1);
    expect(calls).toEqual(["GET /v1/health", "POST /v1/accounts/codex/use"]);
    expect(config().active).toEqual({});
  }
});

test("rejects malformed names and conflicts and preserves external files", async () => {
  const { dir, run } = fixture();
  expect((await run("add", "codex", "../bad")).code).toBe(2);
  expect((await run("add", "codex", "work", "--ambient", "--dir", dir)).code).toBe(2);
  const file = join(dir, "private.env");
  writeFileSync(file, "OPENAI_API_KEY=SECRET", { mode: 0o600 });
  expect((await run("add", "openai-decisions", "paid", "--env-file", file)).code).toBe(0);
  expect((await run("remove", "openai-decisions", "paid", "--purge")).code).toBe(1);
  expect((await run("remove", "openai-decisions", "paid")).code).toBe(0);
  expect(existsSync(file)).toBe(true);
});

// ---------- 0.24.0: set, add --login / metadata, status views ----------

import type { UsageWindow } from "../src/types.ts";

function snapshotOf(adapter: string, windows: UsageWindow[]) {
  return {
    ok: true as const,
    snapshot: {
      adapter, plan: null, credits: null, limitReached: null, individualLimit: null,
      spendControlReached: null, resetCredits: null, fetchedAt: 1, windows,
    },
  };
}

function runner(dir: string, extra: Partial<AccountDeps> = {}) {
  return async (...args: string[]) => {
    let out = "";
    let err = "";
    const code = await runAccount(args, {
      ...hermetic(dir),
      accountsConfigPath: join(dir, "accounts.json"),
      stdout: (s) => { out += s; },
      stderr: (s) => { err += s; },
      fetch: async () => { throw new Error("offline"); },
      ...extra,
    });
    return { code, out, err };
  };
}

test("set updates routing metadata atomically and never touches credentials or dirs", async () => {
  const { dir, run, config } = fixture();
  expect((await run("add", "codex", "work", "--dir", join(dir, "home"))).code).toBe(0);
  const before = config().accounts.codex!.work!;
  const res = await run("set", "codex", "work", "--plan", "pro", "--capacity", "5h=20,weekly=10", "--reserve", "15%",
    "--priority", "4", "--explicit-only", "true", "--label", "Work", "--json");
  expect(res.code).toBe(0);
  const after = config().accounts.codex!.work!;
  expect(after).toMatchObject({ kind: before.kind, planTier: "pro", capacity: { "5h": 20, weekly: 10 }, reservePct: 15, priority: 4, explicitOnly: true, label: "Work" });
  expect(after.kind === "codex_home" && before.kind === "codex_home" && after.dir === before.dir).toBe(true);
  const printed = JSON.parse(res.out);
  expect(printed).toMatchObject({ ok: true, action: "set", planTier: "pro", reservePct: 15 });
  // The label is free text and never echoed.
  expect(res.out).not.toContain("Work");

  expect((await run("set", "codex", "work", "--plan", "auto", "--capacity", "auto", "--reserve", "auto",
    "--priority", "auto", "--explicit-only", "false", "--label", "")).code).toBe(0);
  const cleared = config().accounts.codex!.work!;
  for (const key of ["planTier", "capacity", "reservePct", "priority", "explicitOnly", "label"]) expect(Object.hasOwn(cleared, key)).toBe(false);
  expect((await run("set", "codex", "work", "--capacity", "12")).code).toBe(0);
  expect(config().accounts.codex!.work!.capacity).toBe(12);
});

test("set rejects missing, invalid and unknown targets without writing", async () => {
  const { run, config } = fixture();
  await run("add", "codex", "work", "--ambient");
  const snapshot = JSON.stringify(config());
  expect((await run("set", "codex", "work")).code).toBe(2);
  expect((await run("set", "codex", "work", "--plan", "Max 20x")).code).toBe(2);
  expect((await run("set", "codex", "work", "--capacity", "5h=-1")).code).toBe(2);
  expect((await run("set", "codex", "work", "--capacity", "5h=1,5h=2")).code).toBe(2);
  expect((await run("set", "codex", "work", "--reserve", "101")).code).toBe(2);
  expect((await run("set", "codex", "work", "--explicit-only", "yes")).code).toBe(2);
  expect((await run("set", "codex", "nobody", "--plan", "pro")).code).toBe(1);
  expect(JSON.stringify(config())).toBe(snapshot);
});

test("add takes plan/capacity/reserve and hints at login for non-ambient accounts", async () => {
  const { run, config } = fixture();
  const res = await run("add", "claude", "work", "--plan", "max_20x", "--capacity", "20", "--reserve", "10", "--json");
  expect(res.code).toBe(0);
  expect(JSON.parse(res.out).next).toBe("sdd account login claude work");
  expect(config().accounts.claude!.work).toMatchObject({ planTier: "max_20x", capacity: 20, reservePct: 10 });
  const text = await run("add", "codex", "work");
  expect(text.out).toContain("Next: sdd account login codex work");
  const ambient = await run("add", "agy", "shared", "--ambient");
  expect(ambient.out).not.toContain("Next:");
});

test("add --login authenticates outside the lock, detects the plan tier, and activates only on success", async () => {
  const { dir, config } = fixture();
  const path = join(dir, "accounts.json");
  const calls: string[] = [];
  const seen: string[] = [];
  const ok = runner(dir, {
    run: async (cmd, _env, interactive) => {
      calls.push(cmd.join(" "));
      // The interactive login runs before registration: nothing is in accounts.json yet.
      if (interactive) seen.push(Object.keys(existsSync(path) ? loadAccounts(path).accounts.claude ?? {} : {}).join(","));
      return { code: 0, text: '{"loggedIn":true,"planTier":"max_20x","email":"me@example.org","token":"SECRET"}' };
    },
  });
  const res = await ok("add", "claude", "work", "--login", "--activate", "--json");
  expect(res.code).toBe(0);
  expect(calls).toEqual(["claude auth login", "claude auth status"]);
  expect(config().active.claude).toBe("work");
  expect(config().accounts.claude!.work!.planTier).toBe("max_20x");
  expect(JSON.parse(res.out)).toMatchObject({ login: true, activated: true, planTier: "max_20x" });
  expect(res.out).not.toContain("SECRET");
  expect(res.out).not.toContain("me@example.org");

  // An explicit --plan wins over detection.
  const pinned = await ok("add", "claude", "pinned", "--login", "--plan", "pro");
  expect(pinned.code).toBe(0);
  expect(seen).toEqual(["", "work"]);
  expect(config().accounts.claude!.pinned!.planTier).toBe("pro");

  const failed = runner(dir, { run: async () => ({ code: 1, text: "" }) });
  const bad = await failed("add", "claude", "broken", "--login", "--activate");
  expect(bad.code).toBe(1);
  expect(bad.err).toContain("sdd account add claude broken --login");
  expect(config().accounts.claude!.broken).toBeUndefined();
  expect(config().active.claude).toBe("work");

  // No interactive login exists for env-file providers.
  expect((await ok("add", "gemini", "paid", "--login")).code).toBe(2);
});

test("login persists a detected plan tier only when none is set", async () => {
  const { dir, run, config } = fixture();
  await run("add", "claude", "auto");
  await run("add", "claude", "pinned", "--plan", "pro");
  const login = runner(dir, { run: async () => ({ code: 0, text: '{"loggedIn":true,"planTier":"max_5x"}' }) });
  const res = await login("login", "claude", "auto");
  expect(res.code).toBe(0);
  expect(res.out).toContain("Detected plan max_5x");
  expect(config().accounts.claude!.auto!.planTier).toBe("max_5x");
  expect((await login("login", "claude", "pinned")).code).toBe(0);
  expect(config().accounts.claude!.pinned!.planTier).toBe("pro");
  // A free-form vendor value that fails the tier schema is never stored.
  await run("add", "claude", "odd");
  const odd = runner(dir, { run: async () => ({ code: 0, text: '{"loggedIn":true,"planTier":"Max 20x!"}' }) });
  expect((await odd("login", "claude", "odd")).code).toBe(0);
  expect(config().accounts.claude!.odd!.planTier).toBeUndefined();
});

test("status agrees with the gate on a multi-window agy account", async () => {
  const { dir, run } = fixture();
  await run("add", "agy", "work", "--activate");
  const status = runner(dir, {
    run: async () => ({ code: 0, text: "" }),
    // Weekly is fine; the 5h window is past its hard stop. A single-window reader would call this healthy.
    limits: async () => snapshotOf("agy", [
      { name: "gemini-weekly", usedPercent: 10, resetsAt: null, windowMinutes: 10080 },
      { name: "gemini-5h", usedPercent: 99, resetsAt: null, windowMinutes: 300 },
    ]),
  });
  const own = JSON.parse((await status("status", "agy", "work", "--json", "--refresh")).out);
  const gate = JSON.parse((await status("status", "agy", "--view", "routing", "--json", "--refresh")).out);
  const row = own.accounts[0];
  const cand = gate.decision.candidates.find((c: { account?: string }) => c.account === "work");
  expect(row.status).toBe(cand.status);
  expect(row.healthy).toBe(cand.healthy);
  expect(row.healthy).toBe(false);
  expect(row.headroomPct).toBe(cand.headroomPct);
});

test("status views: capacity totals, judged windows, honest pace history, and flag validation", async () => {
  const { dir, run } = fixture();
  await run("add", "claude", "a", "--plan", "max_20x", "--activate");
  await run("add", "claude", "b", "--plan", "max_5x");
  const resetsAt = Math.floor(Date.now() / 1000) + 3 * 3600;
  const status = runner(dir, {
    run: async () => ({ code: 0, text: "" }),
    limits: async () => snapshotOf("claude", [{ name: "weekly", usedPercent: 40, resetsAt, windowMinutes: 10080 }]),
  });
  const capacity = await status("status", "claude", "--view", "capacity", "--json", "--refresh");
  expect(capacity.code).toBe(0);
  const cap = JSON.parse(capacity.out);
  expect(cap.view).toBe("capacity");
  expect(cap.accounts.map((a: { planTier: string }) => a.planTier)).toEqual(["max_20x", "max_5x"]);
  expect(cap.poolTotals).toHaveLength(1);
  expect(cap.poolTotals[0]).toMatchObject({ adapter: "claude", accounts: 2, unknownAccounts: 0, complete: true });
  expect(cap.poolTotals[0].total).toBeGreaterThan(0);
  const capText = await status("status", "claude", "--view", "capacity");
  expect(capText.out).toContain("Pool totals");
  expect(capText.out).toContain("claude pool");

  const concise = await status("status", "claude", "a");
  expect(concise.out).toContain("max_20x");
  expect(concise.out).toMatch(/resets 2h 5\dm|resets 3h 0m/);

  const windows = await status("status", "claude", "a", "--view", "windows");
  expect(windows.out).toContain("* weekly  used 40%");

  const pace = await status("status", "claude", "a", "--view", "pace", "--json");
  const paceRows = JSON.parse(pace.out).accounts[0].pace;
  expect(paceRows[0]).toMatchObject({ window: "weekly", rise24hPct: null, note: "insufficient history" });
  const paceText = (await status("status", "claude", "a", "--view", "pace")).out;
  expect(paceText).toContain("insufficient history");
  // The gate's 0 on sparse history is not a measurement and is never shown.
  expect(paceText).not.toContain("gate 24h");

  expect((await run("status", "--view", "bogus")).code).toBe(2);
  expect((await run("status", "--profile", "fast")).code).toBe(2);
  expect((await run("status", "--view", "routing", "--model", "")).code).toBe(2);
});

test("routing view is a dry run that never commits route history", async () => {
  const { dir, run } = fixture();
  await run("add", "claude", "a", "--activate");
  const status = runner(dir, {
    run: async () => ({ code: 0, text: "" }),
    limits: async () => snapshotOf("claude", [{ name: "weekly", usedPercent: 5, resetsAt: null, windowMinutes: 10080 }]),
  });
  const res = await status("status", "claude", "--view", "routing", "--profile", "review", "--refresh");
  expect(res.code).toBe(0);
  expect(res.out).toContain("profile review");
  expect(existsSync(join(dir, "route-history.jsonl"))).toBe(false);
});

// ---------- review fixes ----------

import { emptyQuotaPoolObjectState } from "../src/daemon/quota-pool.ts";
import { snapshotToPoolState } from "../src/daemon/executor.ts";

function liveSnapshot(adapter: string, windows: UsageWindow[]) {
  const s = snapshotOf(adapter, windows);
  return { ...s, snapshot: { ...s.snapshot, fetchedAt: Date.now() } };
}

test("concurrent add --login for one account is refused before a second login spawns", async () => {
  const { dir, config } = fixture();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let started!: () => void;
  const loginStarted = new Promise<void>((r) => { started = r; });
  const logins: string[] = [];
  const add = runner(dir, {
    run: async (cmd, _env, interactive) => {
      if (interactive) {
        logins.push(cmd.join(" "));
        started();
        await gate;
      }
      return { code: 0, text: '{"loggedIn":true}' };
    },
  });
  const first = add("add", "claude", "work", "--login");
  await loginStarted;
  const second = await add("add", "claude", "work", "--login");
  expect(second.code).toBe(1);
  expect(second.err).toContain("already in progress");
  expect(logins).toHaveLength(1);
  release();
  expect((await first).code).toBe(0);
  expect(config().accounts.claude!.work).toBeDefined();
  expect(existsSync(join(dir, "accounts/claude/.work.login.lock"))).toBe(false);
  // The reservation is released: a later attempt fails on existence, not on the lock.
  const again = await add("add", "claude", "work", "--login");
  expect(again.code).toBe(1);
  expect(again.err).toContain("already exists");
  expect(logins).toHaveLength(1);
});

test("--login with --ambient, --env-file or an env-file adapter exits 2 before touching disk or auth", async () => {
  const { dir } = fixture();
  let calls = 0;
  const add = runner(dir, { run: async () => { calls++; return { code: 0, text: "" }; } });
  for (const args of [
    ["add", "claude", "shared", "--ambient", "--login"],
    ["add", "claude", "file", "--env-file", join(dir, "x.env"), "--login"],
    ["add", "gemini", "paid", "--login"],
  ]) {
    expect((await add(...args)).code).toBe(2);
  }
  expect(calls).toBe(0);
  expect(existsSync(join(dir, "accounts.json"))).toBe(false);
  expect(existsSync(join(dir, "accounts"))).toBe(false);
});

test("routing view forwards a positional account to the gate", async () => {
  const { dir, run } = fixture();
  await run("add", "claude", "a", "--activate");
  await run("add", "claude", "b");
  const status = runner(dir, {
    run: async () => ({ code: 0, text: "" }),
    limits: async (_adapter, pool) => liveSnapshot("claude", [
      { name: "weekly", usedPercent: pool?.account === "b" ? 60 : 5, resetsAt: null, windowMinutes: 10080 },
    ]),
  });
  const best = JSON.parse((await status("status", "claude", "--view", "routing", "--json", "--refresh")).out);
  expect(best.decision.account).toBe("a");
  const pinned = JSON.parse((await status("status", "claude", "b", "--view", "routing", "--json", "--refresh")).out);
  expect(pinned.decision.account).toBe("b");
});

test("status shares the gate's warm daemon reader: a daemon-only cooldown stops both", async () => {
  const { dir, run } = fixture();
  await run("add", "claude", "work", "--activate");
  const now = Date.now();
  const daemonClient = {
    getQuotaPoolState: async (key: string) => ({
      ...emptyQuotaPoolObjectState(key),
      snapshot: snapshotToPoolState({
        adapter: "claude", plan: null, credits: null, limitReached: null, fetchedAt: now,
        individualLimit: null, resetCredits: null, spendControlReached: null,
        windows: [{ name: "weekly", usedPercent: 5, resetsAt: null, windowMinutes: 10080 }],
      }, undefined, now),
      lastRefreshedAt: now,
      cooldown: { adapter: key, untilMs: now + 60_000, reason: "rate limited" },
    }),
  };
  const status = runner(dir, {
    run: async () => ({ code: 0, text: "" }),
    daemonClient,
    limits: async () => liveSnapshot("claude", [{ name: "weekly", usedPercent: 5, resetsAt: null, windowMinutes: 10080 }]),
  });
  const own = JSON.parse((await status("status", "claude", "work", "--json")).out).accounts[0];
  const gate = JSON.parse((await status("status", "claude", "--view", "routing", "--json")).out);
  const cand = gate.decision.candidates.find((c: { account?: string }) => c.account === "work");
  expect(own.healthy).toBe(false);
  expect(own.status).toBe(cand.status);
  expect(own.healthy).toBe(cand.healthy);
  expect(gate.decision.allow).toBe(false);
});

test("status agrees with the gate on a Claude Fable model past its fable hard stop", async () => {
  const { dir, run } = fixture();
  await run("add", "claude", "work", "--activate");
  const status = runner(dir, {
    run: async () => ({ code: 0, text: "" }),
    limits: async () => liveSnapshot("claude", [
      { name: "weekly", usedPercent: 20, resetsAt: null, windowMinutes: 10080 },
      { name: "weekly-fable", usedPercent: 90, resetsAt: null, windowMinutes: 10080 },
    ]),
  });
  const args = ["--model", "claude-fable-5-2", "--json", "--refresh"];
  const own = JSON.parse((await status("status", "claude", "work", ...args)).out).accounts[0];
  const gate = JSON.parse((await status("status", "claude", "--view", "routing", ...args)).out);
  const cand = gate.decision.candidates.find((c: { account?: string }) => c.account === "work");
  expect(own.healthy).toBe(false);
  expect(own.status).toBe(cand.status);
  expect(own.healthy).toBe(cand.healthy);
  expect(own.headroomPct).toBe(cand.headroomPct);
});

test("pace reuses the gate's reset-aware rolling rise on seeded multi-sample history", async () => {
  const { dir, run } = fixture();
  await run("add", "claude", "a", "--activate");
  const nowSec = Math.floor(Date.now() / 1000);
  const sample = (hoursAgo: number, pct: number) =>
    JSON.stringify({ t: nowSec - hoursAgo * 3600, adapter: "claude@a", windows: { weekly: { pct, resetsAt: null } } });
  // Out of order on disk, with a weekly reset (60 -> 5) that must not count.
  writeFileSync(join(dir, "samples.jsonl"), [sample(10, 15), sample(23, 60), sample(20, 5)].join("\n") + "\n");
  const status = runner(dir, {
    run: async () => ({ code: 0, text: "" }),
    limits: async () => liveSnapshot("claude", [{ name: "weekly", usedPercent: 30, resetsAt: null, windowMinutes: 10080 }]),
  });
  const res = JSON.parse((await status("status", "claude", "a", "--view", "pace", "--json", "--refresh")).out);
  const weekly = res.accounts[0].pace[0];
  expect(weekly.window).toBe("weekly");
  expect(weekly.samples).toBeGreaterThanOrEqual(2);
  expect(weekly.rise24hPct).toBe(25);
  const text = (await status("status", "claude", "a", "--view", "pace")).out;
  expect(text).toContain("weekly  +25%");
  expect(text).toMatch(/gate 24h \+\d/);
});

test("add --login never registers as active without affirmative authentication", async () => {
  const { dir, run, config } = fixture();
  await run("add", "claude", "main", "--activate");
  // The login exits 0 but reports loggedIn:false.
  const denied = runner(dir, { run: async () => ({ code: 0, text: '{"loggedIn":false}' }) });
  const a = await denied("add", "claude", "denied", "--login", "--activate");
  expect(a.code).toBe(1);
  expect(a.err).toContain("sdd account add claude denied --login");
  expect(config().active.claude).toBe("main");
  // The login succeeds but the independent status check says not authenticated.
  const calls: string[] = [];
  const unverified = runner(dir, {
    run: async (cmd, _env, interactive) => {
      calls.push(cmd.join(" "));
      return interactive ? { code: 0, text: "" } : { code: 0, text: '{"loggedIn":false}' };
    },
  });
  const b = await unverified("add", "claude", "unverified", "--login", "--activate");
  expect(b.code).toBe(1);
  expect(calls).toEqual(["claude auth login", "claude auth status"]);
  expect(config().active.claude).toBe("main");
  // A status check that cannot run is not an affirmation either.
  const broken = runner(dir, {
    run: async (_cmd, _env, interactive) => {
      if (interactive) return { code: 0, text: "" };
      throw new Error("spawn failed");
    },
  });
  expect((await broken("add", "codex", "x", "--login", "--activate")).code).toBe(1);
  expect(config().active.codex).toBeUndefined();
});

test("an ordinary add cannot race an in-flight add --login for the same account", async () => {
  const { dir, config } = fixture();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let started!: () => void;
  const loginStarted = new Promise<void>((r) => { started = r; });
  const add = runner(dir, {
    run: async (_cmd, _env, interactive) => {
      if (interactive) {
        started();
        await gate;
      }
      return { code: 0, text: '{"loggedIn":true}' };
    },
  });
  const first = add("add", "claude", "work", "--login", "--activate");
  await loginStarted;
  const plain = await add("add", "claude", "work", "--ambient");
  expect(plain.code).toBe(1);
  expect(plain.err).toContain("already in progress");
  release();
  expect((await first).code).toBe(0);
  expect(config().accounts.claude!.work!.kind).toBe("claude_config_dir");
  expect(config().active.claude).toBe("work");
  expect(existsSync(join(dir, "accounts/claude/.work.login.lock"))).toBe(false);
});

test("a lock left by a dead owner is recovered; a live owner still blocks", async () => {
  const { dir, run, config } = fixture();
  mkdirSync(join(dir, "accounts/claude"), { recursive: true, mode: 0o700 });
  const lock = join(dir, "accounts/claude/.work.login.lock");
  const child = Bun.spawn(["true"]);
  await child.exited;
  writeFileSync(lock, JSON.stringify({ pid: child.pid, createdAt: Date.now() }), { mode: 0o600 });
  expect((await run("add", "claude", "work")).code).toBe(0);
  expect(config().accounts.claude!.work).toBeDefined();
  expect(existsSync(lock)).toBe(false);

  // A live owner (here, this very process) is never treated as stale.
  writeFileSync(join(dir, "accounts/claude/.other.login.lock"), JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
  const live = await run("add", "claude", "other");
  expect(live.code).toBe(1);
  expect(live.out).toContain("already in progress");
  expect(config().accounts.claude!.other).toBeUndefined();
  expect(existsSync(join(dir, "accounts/claude/.other.login.lock"))).toBe(true);
});

test("pace reports insufficient history when samples share one timestamp", async () => {
  const { dir, run } = fixture();
  await run("add", "claude", "a", "--activate");
  const status = runner(dir, {
    run: async () => ({ code: 0, text: "" }),
    limits: async () => liveSnapshot("claude", [{ name: "weekly", usedPercent: 40, resetsAt: null, windowMinutes: 10080 }]),
  });
  // Warm the limits cache (the live probe records one sample), then replace the
  // history with two samples at that same timestamp: still one point in time.
  expect((await status("status", "claude", "a", "--refresh")).code).toBe(0);
  const samplesPath = join(dir, "samples.jsonl");
  const lines = readFileSync(samplesPath, "utf8").trim().split("\n");
  const t: unknown = JSON.parse(lines[lines.length - 1]!).t;
  expect(typeof t).toBe("number");
  const sample = (pct: number) => JSON.stringify({ t, adapter: "claude@a", windows: { weekly: { pct, resetsAt: null } } });
  writeFileSync(samplesPath, [sample(10), sample(40)].join("\n") + "\n");
  const res = JSON.parse((await status("status", "claude", "a", "--view", "pace", "--json")).out);
  expect(res.accounts[0].pace[0]).toMatchObject({ window: "weekly", samples: 2, rise24hPct: null, note: "insufficient history" });
  const text = (await status("status", "claude", "a", "--view", "pace")).out;
  expect(text).toContain("insufficient history");
  expect(text).not.toContain("gate 24h");
});

test("a failed add --login registers nothing and leaves no routable entry", async () => {
  const { dir, run, config } = fixture();
  await run("add", "agy", "main", "--activate");
  const before = readFileSync(join(dir, "accounts.json"), "utf8");
  const failing = runner(dir, { run: async () => ({ code: 1, text: "" }) });
  for (const adapter of ["agy", "claude"]) {
    const res = await failing("add", adapter, "broken", "--login", "--activate");
    expect(res.code).toBe(1);
    expect(res.err).toContain(`sdd account add ${adapter} broken --login`);
    expect(config().accounts[adapter]?.broken).toBeUndefined();
    expect(routingAccounts(config(), adapter).map((p) => p.account)).not.toContain("broken");
    // The managed home this add created is cleaned up, and the lock released.
    expect(existsSync(join(dir, `accounts/${adapter}/broken`))).toBe(false);
    expect(existsSync(join(dir, `accounts/${adapter}/.broken.login.lock`))).toBe(false);
  }
  // Login exits 0 but the status check denies it: still nothing registered.
  const denied = runner(dir, {
    run: async (_c, _e, interactive) => interactive ? { code: 0, text: "" } : { code: 0, text: '{"loggedIn":false}' },
  });
  expect((await denied("add", "claude", "denied", "--login")).code).toBe(1);
  expect(config().accounts.claude?.denied).toBeUndefined();
  expect(readFileSync(join(dir, "accounts.json"), "utf8")).toBe(before);
  // A retry with a working login succeeds.
  const good = runner(dir, { run: async () => ({ code: 0, text: '{"loggedIn":true}' }) });
  expect((await good("add", "claude", "broken", "--login")).code).toBe(0);
  expect(config().accounts.claude!.broken).toBeDefined();
});

test("release never unlinks a reservation that another owner holds", async () => {
  const { dir, config } = fixture();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let started!: () => void;
  const loginStarted = new Promise<void>((r) => { started = r; });
  const add = runner(dir, {
    run: async (_cmd, _env, interactive) => {
      if (interactive) {
        started();
        await gate;
      }
      return { code: 0, text: '{"loggedIn":true}' };
    },
  });
  const first = add("add", "claude", "work", "--login");
  await loginStarted;
  const lock = join(dir, "accounts/claude/.work.login.lock");
  const own = JSON.parse(readFileSync(lock, "utf8"));
  expect(own).toMatchObject({ pid: process.pid });
  expect(typeof own.token).toBe("string");
  expect(statSync(lock).mode & 0o777).toBe(0o600);
  // Simulate a different owner having taken the reservation in the meantime.
  writeFileSync(lock, JSON.stringify({ token: "someone-else", pid: process.pid, createdAt: Date.now() }));
  release();
  expect((await first).code).toBe(0);
  expect(config().accounts.claude!.work).toBeDefined();
  expect(JSON.parse(readFileSync(lock, "utf8")).token).toBe("someone-else");
  expect(existsSync(lock + ".meta")).toBe(false);
});

test("a meta-lock left by a killed process is recovered", async () => {
  const { dir, run, config } = fixture();
  const meta = join(dir, "accounts/claude/.work.login.lock.meta");
  mkdirSync(meta, { recursive: true, mode: 0o700 });
  const old = new Date(Date.now() - 60_000);
  utimesSync(meta, old, old);
  expect((await run("add", "claude", "work")).code).toBe(0);
  expect(config().accounts.claude!.work).toBeDefined();
  expect(existsSync(meta)).toBe(false);
});

test("routing view with a positional adapter targets it like gate, incl. an explicit-only account", async () => {
  const { dir, run } = fixture();
  await run("add", "claude", "a", "--activate");
  await run("add", "claude", "x", "--explicit-only");
  const status = runner(dir, {
    run: async () => ({ code: 0, text: "" }),
    limits: async () => liveSnapshot("claude", [{ name: "weekly", usedPercent: 5, resetsAt: null, windowMinutes: 10080 }]),
  });
  const pinned = JSON.parse((await status("status", "claude", "x", "--view", "routing", "--json", "--refresh")).out);
  expect(pinned.decision.adapter).toBe("claude");
  expect(pinned.decision.account).toBe("x");
  expect(pinned.decision.decision).toBe("RUN");
  const auto = JSON.parse((await status("status", "claude", "--view", "routing", "--json", "--refresh")).out);
  expect(auto.decision.account).toBe("a");
});

test("add --login --json keeps stdout valid JSON; vendor login output goes to stderr", async () => {
  const { dir } = fixture();
  const flags: unknown[] = [];
  const add = runner(dir, {
    run: async (_cmd, _env, interactive, toStderr) => {
      if (interactive) flags.push(toStderr);
      return { code: 0, text: '{"loggedIn":true}' };
    },
  });
  const res = await add("add", "claude", "work", "--login", "--json");
  expect(res.code).toBe(0);
  expect(JSON.parse(res.out)).toMatchObject({ ok: true, login: true });
  expect(flags).toEqual([true]);
  expect((await add("add", "claude", "plain", "--login")).code).toBe(0);
  expect(flags).toEqual([true, false]);

  // The real runner sends an interactive command's stdout to fd 2.
  const script = `import { runAuth } from ${JSON.stringify(join(import.meta.dir, "../src/cli/account.ts"))};
await runAuth(["sh", "-c", "echo VENDOR-PROMPT"], process.env, true, true);`;
  const proc = Bun.spawnSync(["bun", "-e", script], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  expect(proc.exitCode).toBe(0);
  expect(proc.stdout.toString()).not.toContain("VENDOR-PROMPT");
  expect(proc.stderr.toString()).toContain("VENDOR-PROMPT");
  expect(typeof runAuth).toBe("function");
});

test("standalone login warns, without raw auth output, when the plan tier cannot be detected", async () => {
  const { dir, run, config } = fixture();
  await run("add", "claude", "work");
  const login = runner(dir, { run: async () => ({ code: 0, text: '{"loggedIn":true,"token":"SECRET"}' }) });
  const res = await login("login", "claude", "work");
  expect(res.code).toBe(0);
  expect(res.err).toBe("sdd account: login succeeded, but could not detect plan tier\n");
  expect(res.out + res.err).not.toContain("SECRET");
  expect(config().accounts.claude!.work!.planTier).toBeUndefined();
  // A failed status check after login warns the same way.
  const broken = runner(dir, {
    run: async (_c, _e, interactive) => {
      if (interactive) return { code: 0, text: "" };
      throw new Error("spawn failed");
    },
  });
  expect((await broken("login", "claude", "work")).err).toContain("could not detect plan tier");
});

// ---------- canonical dir, affirmative status, reset-aware pace, tier binding ----------

test("add refuses a --dir another account already uses, by canonical path", async () => {
  const { dir, run, config } = fixture();
  const home = join(dir, "shared-home");
  mkdirSync(home);
  expect((await run("add", "codex", "a", "--dir", home)).code).toBe(0);
  // Same dir via a symlink and via a non-normalized path, plain add and --login.
  symlinkSync(home, join(dir, "alias"));
  let logins = 0;
  const add = runner(dir, { run: async () => { logins++; return { code: 0, text: "Logged in" }; } });
  for (const target of [join(dir, "alias"), join(dir, "x/../shared-home")]) {
    const plain = await add("add", "codex", "b", "--dir", target);
    expect(plain.code).toBe(1);
    expect(plain.err).toContain("already used by another account");
    const login = await add("add", "codex", "c", "--dir", target, "--login");
    expect(login.code).toBe(1);
    expect(login.err).toContain("already used by another account");
  }
  expect(logins).toBe(0);
  expect(Object.keys(config().accounts.codex!)).toEqual(["a"]);
});

test("concurrent add --login under different names into one --dir runs one login", async () => {
  const { dir, config } = fixture();
  const home = join(dir, "home");
  let release!: () => void;
  const hold = new Promise<void>((r) => { release = r; });
  let started!: () => void;
  const loginStarted = new Promise<void>((r) => { started = r; });
  let logins = 0;
  const add = runner(dir, {
    run: async (_cmd, _env, interactive) => {
      if (interactive) {
        logins++;
        started();
        await hold;
      }
      return { code: 0, text: "Logged in using ChatGPT" };
    },
  });
  const first = add("add", "codex", "one", "--dir", home, "--login");
  await loginStarted;
  const second = await add("add", "codex", "two", "--dir", home, "--login");
  expect(second.code).toBe(1);
  expect(second.err).toContain("already in progress");
  release();
  expect((await first).code).toBe(0);
  expect(logins).toBe(1);
  expect(Object.keys(config().accounts.codex!)).toEqual(["one"]);
  // Both reservations are released; a later add fails on use, not on a lock.
  const again = await add("add", "codex", "two", "--dir", home, "--login");
  expect(again.err).toContain("already used by another account");
});

test("status needs affirmative vendor evidence: empty, malformed or unrecognized output is unauthenticated", async () => {
  const { dir, run, config } = fixture();
  await run("add", "claude", "main", "--activate");
  await run("add", "codex", "main", "--activate");
  for (const [adapter, text] of [
    ["claude", ""],
    ["claude", '{"loggedIn": tru'],
    ["claude", '{"status":"ok"}'],
    ["codex", ""],
    ["codex", "Not logged in"],
    ["codex", "hello"],
    ["agy", ""],
    ["agy", "Not signed in"],
  ] as const) {
    const add = runner(dir, { run: async (_c, _e, interactive) => ({ code: 0, text: interactive ? "" : text }) });
    const res = await add("add", adapter, "next", "--login", "--activate");
    expect(res.code).toBe(1);
    expect(config().accounts[adapter]?.next).toBeUndefined();
    if (adapter !== "agy") expect(config().active[adapter]).toBe("main");
    const status = runner(dir, {
      run: async () => ({ code: 0, text }),
      limits: async () => snapshotOf(adapter, [{ name: "weekly", usedPercent: 5, resetsAt: null, windowMinutes: 10080 }]),
    });
    if (adapter !== "agy") {
      const row = JSON.parse((await status("status", adapter, "main", "--json", "--refresh")).out).accounts[0];
      expect(row.authenticated).toBe(false);
    }
  }
  const ok = runner(dir, { run: async () => ({ code: 0, text: "Signed in as someone" }) });
  expect((await ok("add", "agy", "next", "--login")).code).toBe(0);
});

test("pace: one pre-reset plus one post-reset sample is insufficient history, not a 0% rise", async () => {
  const { dir, run } = fixture();
  await run("add", "claude", "a", "--activate");
  const nowSec = Math.floor(Date.now() / 1000);
  const sample = (hoursAgo: number, pct: number) =>
    JSON.stringify({ t: nowSec - hoursAgo * 3600, adapter: "claude@a", windows: { weekly: { pct, resetsAt: null } } });
  writeFileSync(join(dir, "samples.jsonl"), [sample(20, 60), sample(10, 5)].join("\n") + "\n");
  const status = runner(dir, {
    run: async () => ({ code: 0, text: "" }),
    // fetchedAt 1: the live sample predates both seeded ones and sits before the reset.
    limits: async () => snapshotOf("claude", [{ name: "weekly", usedPercent: 60, resetsAt: null, windowMinutes: 10080 }]),
  });
  const res = JSON.parse((await status("status", "claude", "a", "--view", "pace", "--json", "--refresh")).out);
  expect(res.accounts[0].pace[0]).toMatchObject({ window: "weekly", rise24hPct: null, note: "insufficient history" });
  expect((await status("status", "claude", "a", "--view", "pace")).out).not.toContain("gate 24h");
});

test("standalone login holds the account reservation: remove and re-add cannot race it", async () => {
  const { dir, run, config } = fixture();
  await run("add", "claude", "work");
  const before = config().accounts.claude!.work!;
  const other = join(dir, "other-home");
  const raced: number[] = [];
  const login = runner(dir, {
    run: async (_cmd, _env, interactive) => {
      if (!interactive) {
        // A concurrent remove + re-add of the same name is refused mid-login.
        raced.push((await run("remove", "claude", "work")).code);
        raced.push((await run("add", "claude", "work", "--dir", other)).code);
      }
      return { code: 0, text: '{"loggedIn":true,"planTier":"max_20x"}' };
    },
  });
  const res = await login("login", "claude", "work");
  expect(res.code).toBe(0);
  expect(raced).toEqual([1, 1]);
  const entry = config().accounts.claude!.work!;
  expect(entry.kind === "claude_config_dir" && before.kind === "claude_config_dir" && entry.dir === before.dir).toBe(true);
  expect(entry.planTier).toBe("max_20x");
  // Every reservation was released: remove now succeeds.
  expect((await run("remove", "claude", "work")).code).toBe(0);
});

test("login refuses while a remove or add holds the same account or home", async () => {
  const { dir, run, config } = fixture();
  const home = join(dir, "home");
  await run("add", "codex", "a", "--dir", home);
  let logins = 0;
  let release!: () => void;
  const hold = new Promise<void>((r) => { release = r; });
  let started!: () => void;
  const loginStarted = new Promise<void>((r) => { started = r; });
  const slow = runner(dir, {
    run: async (_cmd, _env, interactive) => {
      if (interactive) { logins++; started(); await hold; }
      return { code: 0, text: "Logged in using ChatGPT" };
    },
  });
  const first = slow("login", "codex", "a");
  await loginStarted;
  const second = await slow("login", "codex", "a");
  expect(second.code).toBe(1);
  expect(second.err).toContain("already in progress");
  release();
  expect((await first).code).toBe(0);
  expect(logins).toBe(1);
  expect(Object.keys(config().accounts.codex!)).toEqual(["a"]);
});

test("--dir may not equal, contain or sit inside another account's home, nor the managed root", async () => {
  const { dir, run, config } = fixture();
  const home = join(dir, "home");
  expect((await run("add", "codex", "a", "--dir", home)).code).toBe(0);
  expect((await run("add", "codex", "managed")).code).toBe(0);
  let logins = 0;
  const add = runner(dir, { run: async () => { logins++; return { code: 0, text: "not logged in" }; } });
  for (const target of [join(home, "nested"), dir, join(dir, "accounts/codex/managed"), join(dir, "accounts/codex/managed/sub")]) {
    const res = await add("add", "codex", "b", "--dir", target, "--login");
    expect(res.code).toBe(1);
    expect(res.err).toMatch(/already used by another account|inside the managed accounts directory/);
  }
  // Inside the managed root but not under any account yet: still refused.
  const stray = await add("add", "codex", "c", "--dir", join(dir, "accounts/claude/x"));
  expect(stray.code).toBe(1);
  expect(stray.err).toContain("inside the managed accounts directory");
  expect(logins).toBe(0);
  expect(Object.keys(config().accounts.codex!).sort()).toEqual(["a", "managed"]);
  // Nothing under the other homes was touched by a refused add.
  expect(existsSync(join(dir, "accounts/codex/managed"))).toBe(true);
});

test("status without --model binds the customized default profile's model, like gate", async () => {
  const { dir, run } = fixture();
  await run("add", "claude", "work", "--activate");
  writeFileSync(join(dir, "router.json"), JSON.stringify({
    profiles: { default: { targets: [{ adapter: "claude", model: "claude-fable-5-2" }] } },
  }));
  const status = runner(dir, {
    run: async () => ({ code: 0, text: "" }),
    limits: async () => liveSnapshot("claude", [
      { name: "weekly", usedPercent: 20, resetsAt: null, windowMinutes: 10080 },
      { name: "weekly-fable", usedPercent: 90, resetsAt: null, windowMinutes: 10080 },
    ]),
  });
  const own = JSON.parse((await status("status", "claude", "work", "--json", "--refresh")).out).accounts[0];
  const gate = JSON.parse((await status("status", "claude", "--view", "routing", "--json", "--refresh")).out);
  const cand = gate.decision.candidates.find((c: { account?: string }) => c.account === "work");
  expect(cand.healthy).toBe(false);
  expect(own.healthy).toBe(false);
  expect(own.status).toBe(cand.status);
  expect(own.headroomPct).toBe(cand.headroomPct);
});

test("--reserve % (no digits) is a usage error", async () => {
  const { run, config } = fixture();
  await run("add", "codex", "work");
  for (const bad of ["%", " %", ""]) {
    expect((await run("set", "codex", "work", "--reserve", bad)).code).toBe(2);
    expect((await run("add", "codex", "other", "--reserve", bad)).code).toBe(2);
  }
  expect(config().accounts.codex!.work!.reservePct).toBeUndefined();
  expect(Object.keys(config().accounts.codex!)).toEqual(["work"]);
});

test("status rejects 'Not currently logged in' / 'Not currently signed in' as unauthenticated", async () => {
  const { dir, run, config } = fixture();
  await run("add", "codex", "main", "--activate");
  for (const [adapter, text] of [
    ["codex", "Not currently logged in"],
    ["agy", "Not currently signed in"],
  ] as const) {
    const add = runner(dir, { run: async (_c, _e, interactive) => ({ code: 0, text: interactive ? "" : text }) });
    expect((await add("add", adapter, "next", "--login", "--activate")).code).toBe(1);
    expect(config().accounts[adapter]?.next).toBeUndefined();
  }
  expect(config().active.codex).toBe("main");
  const status = runner(dir, {
    run: async () => ({ code: 0, text: "Not currently logged in" }),
    limits: async () => snapshotOf("codex", [{ name: "weekly", usedPercent: 5, resetsAt: null, windowMinutes: 10080 }]),
  });
  const row = JSON.parse((await status("status", "codex", "main", "--json", "--refresh")).out).accounts[0];
  expect(row.authenticated).toBe(false);
  // Affirmative forms still pass.
  const ok = runner(dir, { run: async () => ({ code: 0, text: "Logged in as someone" }) });
  const good = JSON.parse((await ok("status", "codex", "main", "--json", "--refresh")).out).accounts[0];
  expect(good.authenticated).toBe(true);
});

test("--view windows and --view pace judge the customized default profile's model without --model", async () => {
  const { dir, run } = fixture();
  await run("add", "claude", "work", "--activate");
  writeFileSync(join(dir, "router.json"), JSON.stringify({
    profiles: { default: { targets: [{ adapter: "claude", model: "claude-fable-5-2" }] } },
  }));
  const status = runner(dir, {
    run: async () => ({ code: 0, text: "" }),
    limits: async () => liveSnapshot("claude", [
      { name: "weekly", usedPercent: 20, resetsAt: null, windowMinutes: 10080 },
      { name: "weekly-fable", usedPercent: 90, resetsAt: null, windowMinutes: 10080 },
    ]),
  });
  const windows = (await status("status", "claude", "work", "--view", "windows", "--refresh")).out;
  expect(windows).toMatch(/\* weekly-fable {2}used 90% \/ stop/);
  const pace = JSON.parse((await status("status", "claude", "work", "--view", "pace", "--json", "--refresh")).out);
  expect(pace.accounts[0].model).toBe("claude-fable-5-2");
  expect(pace.accounts[0].pace.map((p: { window: string }) => p.window)).toContain("weekly-fable");
  const paceText = (await status("status", "claude", "work", "--view", "pace", "--refresh")).out;
  expect(paceText).toContain("weekly-fable");
});

test("add binds the canonical --dir, never an unresolved symlink, for plain add and --login", async () => {
  const { dir, config } = fixture();
  const real = join(dir, "real-home");
  mkdirSync(real);
  const realLogin = join(dir, "real-login");
  mkdirSync(realLogin);
  symlinkSync(real, join(dir, "link"));
  symlinkSync(realLogin, join(dir, "link-login"));
  const homes: (string | undefined)[] = [];
  const add = runner(dir, {
    run: async (_cmd, env) => {
      homes.push(env.CODEX_HOME);
      return { code: 0, text: "Logged in using ChatGPT" };
    },
  });
  expect((await add("add", "codex", "plain", "--dir", join(dir, "link"))).code).toBe(0);
  expect((await add("add", "codex", "auth", "--dir", join(dir, "link-login"), "--login")).code).toBe(0);
  const accounts = config().accounts.codex!;
  const canon = (p: string) => realpathSync(p);
  expect(accounts.plain).toMatchObject({ kind: "codex_home", dir: canon(real) });
  expect(accounts.auth).toMatchObject({ kind: "codex_home", dir: canon(realLogin) });
  // auth() ran against the same canonical directory accounts.json now binds.
  expect(homes.length).toBeGreaterThan(0);
  for (const h of homes) expect(h).toBe(canon(realLogin));
});

test("status judges the default profile's adapter model even when that target pins another account", async () => {
  const { dir, run } = fixture();
  await run("add", "claude", "a", "--activate");
  await run("add", "claude", "b");
  writeFileSync(join(dir, "router.json"), JSON.stringify({
    profiles: { default: { targets: [{ adapter: "claude", account: "a", model: "claude-fable-5-2" }] } },
  }));
  const status = runner(dir, {
    run: async () => ({ code: 0, text: "" }),
    limits: async () => liveSnapshot("claude", [
      { name: "weekly", usedPercent: 20, resetsAt: null, windowMinutes: 10080 },
      { name: "weekly-fable", usedPercent: 90, resetsAt: null, windowMinutes: 10080 },
    ]),
  });
  const windows = (await status("status", "claude", "b", "--view", "windows", "--refresh")).out;
  expect(windows).toMatch(/\* weekly-fable {2}used 90% \/ stop/);
  const own = JSON.parse((await status("status", "claude", "b", "--json", "--refresh")).out).accounts[0];
  expect(own.model).toBe("claude-fable-5-2");
  expect(own.healthy).toBe(false);
});

test("pace: one pre-window anchor plus one in-window sample is insufficient history", async () => {
  const { dir, run } = fixture();
  await run("add", "claude", "a", "--activate");
  const nowSec = Math.floor(Date.now() / 1000);
  const sample = (hoursAgo: number, pct: number) =>
    JSON.stringify({ t: nowSec - hoursAgo * 3600, adapter: "claude@a", windows: { weekly: { pct, resetsAt: null } } });
  writeFileSync(join(dir, "samples.jsonl"), [sample(30, 10), sample(1, 40)].join("\n") + "\n");
  const status = runner(dir, {
    run: async () => ({ code: 0, text: "" }),
    limits: async () => snapshotOf("claude", [{ name: "weekly", usedPercent: 40, resetsAt: null, windowMinutes: 10080 }]),
  });
  const res = JSON.parse((await status("status", "claude", "a", "--view", "pace", "--json", "--refresh")).out);
  expect(res.accounts[0].pace[0]).toMatchObject({ window: "weekly", samples: 1, rise24hPct: null, note: "insufficient history" });
  // A second in-window sample makes it a measurement again.
  writeFileSync(join(dir, "samples.jsonl"), [sample(30, 10), sample(5, 25), sample(1, 40)].join("\n") + "\n");
  const measured = JSON.parse((await status("status", "claude", "a", "--view", "pace", "--json", "--refresh")).out);
  expect(measured.accounts[0].pace[0].rise24hPct).toBeGreaterThan(0);
});
