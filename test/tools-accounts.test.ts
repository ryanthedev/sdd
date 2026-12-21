import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAdapterLimits, readCachedAdapterLimits, type LimitsCapableAdapter } from "../src/lib/limits.ts";
import { createAccountsTool } from "../src/tools/accounts.ts";
import { saveAccounts, loadAccounts } from "../src/lib/accounts.ts";

test("accounts filters, switches, and never echoes private fields or configuration errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "accounts-"));
  try {
    const path = join(dir, "config");
    saveAccounts(
      {
        version: 1,
        active: {},
        accounts: {
          claude: { work: { kind: "claude_config_dir", dir, label: "SECRET" } },
          gemini: { personal: { kind: "env_file", envFile: join(dir, "SECRET") } },
        },
      },
      path,
    );
    const tool = createAccountsTool({ accountsConfigPath: path });
    const list = await tool.handler({ action: "list", adapter: "claude" });
    expect(list.structuredContent?.accounts).toEqual({ claude: { work: { kind: "claude_config_dir" } } });
    expect(JSON.stringify(list)).not.toContain(dir);
    expect((await tool.handler({ action: "use", adapter: "claude" })).isError).toBe(true);
    expect((await tool.handler({ action: "use", adapter: "claude", account: "bad" })).isError).toBe(true);
    const probe: LimitsCapableAdapter = {
      name: "claude",
      readLimits: { transport: "cli-stdout", binary: "echo", args: ["ok"] },
      parseLimits: () => ({
        plan: null,
        windows: [],
        credits: null,
        limitReached: null,
        individualLimit: null,
        spendControlReached: null,
        resetCredits: null,
      }),
    };
    await readAdapterLimits(probe, { refresh: true });
    expect(readCachedAdapterLimits(probe)?.ok).toBe(true);
    const result = await tool.handler({ action: "use", adapter: "claude", account: "work" });
    expect(readCachedAdapterLimits(probe)).toBeUndefined();
    expect(loadAccounts(path).active.claude).toBe("work");
    expect(JSON.stringify(result)).not.toContain("SECRET");
    writeFileSync(path, "SECRET");
    const failure = await tool.handler({ action: "list" });
    expect(failure.isError).toBe(true);
    expect(JSON.stringify(failure)).not.toContain("SECRET");
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("accounts exposes allowlisted routing metadata and never labels, paths or credentials", async () => {
  const dir = mkdtempSync(join(tmpdir(), "accounts-meta-"));
  try {
    const path = join(dir, "config");
    saveAccounts({
      version: 1,
      active: { claude: "max" },
      accounts: {
        claude: {
          max: { kind: "claude_config_dir", dir: join(dir, "SECRET-dir"), label: "me@example.org SECRET",
            planTier: "max_20x", capacity: { weekly: 20, "5h": 4 }, priority: 2, explicitOnly: true, reservePct: 10 },
          lite: { kind: "ambient", planTier: "pro", capacity: 1 },
        },
      },
    }, path);
    const res = await createAccountsTool({ accountsConfigPath: path }).handler({ action: "list" });
    expect(res.structuredContent).toEqual({
      version: 1,
      active: { claude: "max" },
      accounts: { claude: {
        max: { kind: "claude_config_dir", planTier: "max_20x", capacity: { weekly: 20, "5h": 4 }, priority: 2, explicitOnly: true, reservePct: 10 },
        lite: { kind: "ambient", planTier: "pro", capacity: 1 },
      } },
    });
    const text = JSON.stringify(res);
    for (const leak of ["SECRET", "@example.org", dir]) expect(text).not.toContain(leak);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
