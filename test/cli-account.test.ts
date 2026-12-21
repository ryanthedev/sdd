import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAccount, type AccountDeps } from "../src/cli/account.ts";
import { loadAccounts } from "../src/lib/accounts.ts";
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

test("purge refuses external and symlinked homes without removing config", async () => {
  const { dir, run, config } = fixture();
  await run("add", "codex", "external", "--dir", dir);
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
          run: async (cmd, env, interactive) => {
            calls.push(cmd.join(" "));
            expect(interactive).toBe(action === "login" && calls.length === 1);
            expect(env[key]).toEndWith("/accounts/" + adapter + "/work");
            return { code: 0, text: '{"loggedIn":true,"email":"worker@example.org","token":"SECRET"}' };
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
