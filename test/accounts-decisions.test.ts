import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseDecisionRequest, runDecisionBatch } from "../src/decisions/index.ts";
import { createGeminiDecisionProvider, resolveGeminiApiKey } from "../src/decisions/providers/gemini.ts";
import { createOpenAIDecisionProvider, resolveOpenAIKey } from "../src/decisions/providers/openai.ts";
import { saveAccounts } from "../src/lib/accounts.ts";
import { activeCooldown, clearCooldowns } from "../src/lib/cooldown.ts";
import { readLedger } from "../src/lib/ledger.ts";
import { createRuntime } from "../src/tools/runtime.ts";
import { createDecideTool, inputShape } from "../src/tools/decide.ts";

const raw = {
  questions: [{ id: "q", type: "boolean", instructions: "Valid?" }],
  items: [{ id: "i", parts: [{ type: "text", text: "hello" }] }],
};
let cwd: string;
const paths = () => ({
  cwd, accountsConfigPath: join(cwd, "sdd/accounts.json"), budgetPath: join(cwd, "budget"),
  ledgerPath: join(cwd, "ledger"), cooldownPath: join(cwd, "cooldown"),
});
const file = () => join(cwd, "keys");
const secret = "private-fixture-token";
const gemini = "gemini-decisions";
const openai = "openai-decisions";
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "decision-account-"));
  clearCooldowns();
  writeFileSync(file(), 'GEMINI_API_KEY="' + secret + '"\nOPENAI_API_KEY=' + secret, { mode: 0o600 });
  const work = { kind: "env_file" as const, envFile: file() };
  saveAccounts({ version: 1, active: { [gemini]: "work", [openai]: "other" }, accounts: {
    [gemini]: { work, second: work, alias: { kind: "ambient" }, wrong: { kind: "codex_home", dir: cwd } },
    [openai]: { other: work },
  } }, paths().accountsConfigPath);
});
afterEach(() => {
  clearCooldowns();
  rmSync(cwd, { recursive: true, force: true });
});

test("request and tool enforce canonical names without trimming", () => {
  for (const account of ["", "a ", "A", "../x", "@", "a".repeat(65), null, 1]) {
    expect(() => parseDecisionRequest({ ...raw, account }, { cwd })).toThrow(/account/);
    expect(inputShape.account.safeParse(account).success).toBe(false);
  }
  const account = "0.a_b-c";
  expect(parseDecisionRequest({ ...raw, account }, { cwd }).account).toBe(account);
});

test("active accounts bind real providers, isolate cooldowns and attribute fallback spend", async () => {
  const headers: (string | null)[] = [];
  const providers = [
    createGeminiDecisionProvider({ resolveKey: () => "ambient", fetch: async (_, init) => {
      headers.push(new Headers(init.headers).get("x-goog-api-key"));
      return new Response(secret, { status: 429 });
    } }),
    createOpenAIDecisionProvider({ resolveKey: () => "ambient", fetch: async (_, init) => {
      headers.push(new Headers(init.headers).get("authorization"));
      return Response.json({ answers: [{ name: "q", type: "predicate", probability: 1 }], usage: { input_tokens: 2 } });
    } }),
  ];
  const opts = { ...paths(), providers, fallback: true };
  const request = parseDecisionRequest(raw, { cwd });
  const result = await runDecisionBatch(request, opts);
  expect(headers).toEqual([secret, "Bearer " + secret]);
  expect(result).toMatchObject({ ok: true, response: { account: "work", summary: { ok: 1 } } });
  expect(readLedger({ path: opts.ledgerPath }).map(r => r.account)).toEqual(["work", "other"]);
  expect(activeCooldown(gemini + "@work", opts.cooldownPath)).toBeDefined();
  expect(activeCooldown(gemini, opts.cooldownPath)).toBeUndefined();
  const dry = { ...request, provider: "gemini", dryRun: true };
  expect(await runDecisionBatch(dry, opts)).toMatchObject({ ok: false, code: "cooldown" });
  expect(await runDecisionBatch({ ...dry, account: "second" }, opts)).toMatchObject({ ok: true, account: "second" });
  expect(readLedger({ path: opts.ledgerPath }).at(-1)?.account).toBe("second");
  expect(JSON.stringify(result) + readFileSync(opts.ledgerPath) + readFileSync(opts.cooldownPath)).not.toContain(secret);
});

test("unusable accounts never use ambient credentials or switch providers", async () => {
  const providers = [createGeminiDecisionProvider({ resolveKey: () => "ambient" }), createOpenAIDecisionProvider({ resolveKey: () => "ambient" })];
  const request = parseDecisionRequest({ ...raw, dryRun: true }, { cwd });
  async function refused(provider: string, account?: string) {
    const result = await runDecisionBatch({ ...request, provider, account }, { ...paths(), providers });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(secret);
  }
  await refused("gemini", "unknown");
  await refused("gemini", "wrong");
  for (const mode of [0o400, 0o640, 0o620, 0o602, 0o700]) {
    chmodSync(file(), mode);
    for (const provider of ["auto", "gemini", "openai"]) await refused(provider);
  }
  rmSync(file());
  await refused("auto");
  writeFileSync(file(), "UNRELATED=" + secret, { mode: 0o600 });
  await refused("auto");
  rmSync(file());
  const target = join(cwd, "target");
  writeFileSync(target, "GEMINI_API_KEY=" + secret + "\nOPENAI_API_KEY=" + secret, { mode: 0o600 });
  symlinkSync(target, file());
  await refused("gemini");
  await refused("openai");
});

test("CLI account overrides request and ambient keys in a dry run", () => {
  writeFileSync(join(cwd, "request.json"), JSON.stringify({ ...raw, account: "unknown" }));
  const child = Bun.spawnSync([process.execPath, resolve("src/cli/decide.ts"), "--account", "second", "--json", "--dry-run", "request.json"], {
    cwd, env: { HOME: cwd, XDG_CONFIG_HOME: cwd, XDG_STATE_HOME: cwd, GEMINI_API_KEY: "ambient" },
  });
  expect(child.stderr.toString()).toBe("");
  expect(child.exitCode).toBe(0);
  expect(JSON.parse(child.stdout.toString())).toMatchObject({ account: "second", provider: gemini });
});

test("ownership mismatch rejects both provider credentials", () => {
  if (!process.getuid) throw new Error("Expected POSIX uid support");
  const uid = spyOn(process, "getuid").mockReturnValue(process.getuid() + 1);
  try {
    for (const make of [createGeminiDecisionProvider, createOpenAIDecisionProvider]) {
      expect(make({ envFile: file(), resolveKey: () => "ambient" }).isConfigured()).toBe(false);
    }
  } finally {
    uid.mockRestore();
  }
});

test("tool uses runtime accounts, hides provider echoes and protects credential files", async () => {
  const rt = createRuntime({ ...paths(), adaptersDir: join(cwd, "no-adapters") });
  const providers = [
    createGeminiDecisionProvider({ fetch: async () => new Response(secret, { status: 403 }) }),
    createOpenAIDecisionProvider({ fetch: async () => { throw new Error(secret); } }),
  ];
  const tool = createDecideTool(rt, { cwd: () => cwd, providers });
  for (const provider of ["gemini", "openai"] as const) {
    const account = provider === "gemini" ? "second" : "other";
    const result = await tool.handler({ ...raw, provider, account });
    expect(result.structuredContent).toMatchObject({ account, summary: { failed: 1 } });
    expect(JSON.stringify(result)).not.toContain(secret);
  }
  for (const outputPath of [file(), paths().accountsConfigPath]) {
    const result = await tool.handler({ ...raw, outputPath, dryRun: true });
    expect(result.structuredContent).toMatchObject({ code: "invalid_output_path" });
  }
});

test("an ambient alias shares the default provider cooldown", async () => {
  const provider = createGeminiDecisionProvider({ resolveKey: () => "ambient", fetch: async () => new Response("", { status: 429 }) });
  const opts = { ...paths(), providers: [provider] };
  const request = parseDecisionRequest({ ...raw, account: "alias" }, { cwd });
  expect(await runDecisionBatch(request, opts)).toMatchObject({ response: { account: "alias" } });
  expect(activeCooldown(gemini, opts.cooldownPath)).toBeDefined();
  expect(activeCooldown(gemini + "@alias", opts.cooldownPath)).toBeUndefined();
});

test("account files supersede environment and user config, including when a key is absent", () => {
  const env = { GEMINI_API_KEY: "ambient", OPENAI_API_KEY: "ambient" };
  const readText = () => "GEMINI_API_KEY=default\nOPENAI_API_KEY=default";
  const google = () => resolveGeminiApiKey({ env, readText, accountEnvFile: file() });
  const openAI = () => resolveOpenAIKey(env, readText, file());
  expect(google()).toBe(secret);
  expect(openAI()).toBe(secret);
  writeFileSync(file(), "GEMINI_API_KEY=\nOPENAI_API_KEY=\nUNRELATED=other");
  expect(google()).toBeNull();
  expect(openAI()).toBeUndefined();
});
