/**
 * Doc contract for the loopback /v1 HTTP API and SddHttpClient: the route
 * table and client method list in docs/reference.md come from the live
 * handler and client, and every entry doc points callers at them.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSddHttpClient } from "../src/client.ts";
import { DEFAULT_DAEMON_CONFIG } from "../src/daemon/types.ts";
import { createHttpApiHandler, HTTP_METHODS, type HealthResponse } from "../src/daemon/http-api.ts";
import { createRuntime } from "../src/tools/runtime.ts";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const REF = "docs/reference.md";
const SKILL = "skills/subagent-driven-development/SKILL.md";
const API_URL = `http://${DEFAULT_DAEMON_CONFIG.host}:${DEFAULT_DAEMON_CONFIG.workerPort}/v1/`;
const ANCHOR = "#local-http-api-v1-and-sddhttpclient";

const dir = mkdtempSync(join(tmpdir(), "sdd-docs-http-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function liveEndpoints(): Promise<HealthResponse["endpoints"]> {
  const rt = createRuntime({
    adaptersDir: dir,
    ledgerPath: join(dir, "ledger.jsonl"),
    budgetPath: join(dir, "budget.json"),
    cooldownPath: join(dir, "cooldowns.json"),
    quotaSamplesPath: join(dir, "quota-samples.jsonl"),
    routerConfigPath: join(dir, "router.json"),
    routeHistoryPath: join(dir, "route-history.jsonl"),
    jobStoreOptions: { logDir: join(dir, "logs") },
  });
  const res = await createHttpApiHandler({ runtime: rt, version: "0.0.0-docs" }).handle(new Request(`${API_URL}health`));
  if (res === null) throw new Error("health route not mounted");
  const body: unknown = await res.json();
  if (!isHealth(body)) throw new Error("unexpected /v1/health body");
  return body.endpoints;
}

function isHealth(v: unknown): v is Pick<HealthResponse, "endpoints"> {
  if (typeof v !== "object" || v === null || !("endpoints" in v) || !Array.isArray(v.endpoints)) return false;
  return v.endpoints.every((e: unknown) =>
    typeof e === "object" && e !== null && "method" in e && HTTP_METHODS.some((m) => m === e.method) && "path" in e && typeof e.path === "string");
}

test("reference documents every live /v1 route with its methods", async () => {
  const ref = read(REF);
  expect(ref).toContain("### Local HTTP API (`/v1`) and `SddHttpClient`");
  expect(ref).toContain(API_URL);
  expect(ref).toContain("`forbidden_remote_client`");
  const endpoints = await liveEndpoints();
  expect(endpoints.length).toBeGreaterThan(0);
  const rows = ref.split("\n").filter((l) => l.startsWith("| `/v1/"));
  for (const { method, path } of endpoints) {
    const row = rows.find((l) => l.startsWith(`| \`${path}\` |`));
    expect(row, `route row ${path}`).toBeDefined();
    expect(row, `${method} ${path}`).toContain(`\`${method}\``);
  }
  // No documented route that the handler does not serve.
  const live = new Set(endpoints.map((e) => e.path));
  for (const row of rows) {
    const path = /^\| `([^`]+)`/.exec(row)?.[1];
    expect(live.has(path ?? ""), `documented route ${path}`).toBe(true);
  }
});

test("reference lists every SddHttpClient method", () => {
  const ref = read(REF);
  const client = createSddHttpClient({ baseUrl: "http://127.0.0.1:9080", fetch: async () => new Response("{}") });
  const methods = Object.keys(client);
  expect(methods.length).toBeGreaterThan(0);
  for (const m of methods) expect(ref, `client method ${m}`).toContain(`\`${m}(`);
  expect(ref).toContain("`SddHttpError`");
  expect(ref).toContain("`sdd/client`");
});

test("README, CLAUDE.md and the SKILL point external callers at the HTTP API", () => {
  for (const p of ["README.md", "CLAUDE.md", SKILL]) {
    const text = read(p);
    expect(text, `${p} names the API`).toContain("/v1");
    expect(text, `${p} names the client`).toMatch(/SddHttpClient|sdd\/client/);
  }
  expect(read("README.md")).toContain(`docs/reference.md${ANCHOR}`);
  expect(read(SKILL)).toContain(`docs/reference.md${ANCHOR}`);
  expect(read("CLAUDE.md")).toContain("src/client.ts");
  expect(read("README.md").trimEnd().split("\n").length).toBeLessThanOrEqual(35);
});
