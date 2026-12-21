import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSddHttpClient, SddHttpError } from "../src/client.ts";
import { createHttpApiHandler } from "../src/daemon/http-api.ts";
import { DaemonJobBackend } from "../src/tools/job-backend.ts";
import { createRuntime } from "../src/tools/runtime.ts";

test("all routes, encoded IDs, JSON bodies and independent deadlines", async () => {
  const calls: unknown[] = [];
  const signals = new Set<AbortSignal>();
  const client = createSddHttpClient({
    baseUrl: "http://[::1]:9080/",
    fetch: async (url, init) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      if (init.signal) signals.add(init.signal);
      expect(init.redirect).toBe("manual");
      const req = new Request(url, init);
      expect(req.url.startsWith("http://[::1]:9080/v1/")).toBe(true);
      if (req.body) expect(req.headers.get("content-type")).toContain("application/json");
      calls.push([req.method, req.url.slice("http://[::1]:9080/v1/".length), ...(req.body ? [await req.json()] : [])]);
      return Response.json({ ok: true }, { status: 202 });
    },
  });
  const id = "a/b ?#%+@";
  const key = "a%2Fb%20%3F%23%25%2B%40";
  const prompt = { prompt: "hello", cwd: "/tmp" };
  await client.health();
  await client.overview();
  await client.plugins();
  await client.adapters();
  await client.accounts();
  await client.useAccount(id, "work");
  await client.profiles();
  await client.gate({ cachedOnly: true });
  await client.decide({ requestPath: "input" });
  await client.dispatch({ ...prompt, adapter: "plain", callerDepth: 0, idempotencyKey: "retry" });
  await client.listJobs();
  await client.getJob(id);
  await client.waitJob(id, { timeoutMs: 200 });
  await client.cancelJob(id);
  await client.ensemble(prompt);
  await client.sessionTurn(id, prompt);
  await client.sessionStatus(id);
  await client.sessionClose(id);
  await client.workflowStart(id, { steps: [{ kind: "sleep", key: "s", ms: 2 }], maxTotalCostUsd: 1.25 });
  await client.workflowStatus(id);
  await client.workflowSignal(id, "go", false);
  expect(signals.size).toBe(21);
  expect(calls).toEqual([
    ["GET", "health"], ["GET", "overview"], ["GET", "plugins"], ["GET", "adapters"], ["GET", "accounts"], ["POST", "accounts/" + key + "/use", { account: "work" }], ["GET", "profiles"],
    ["POST", "gate", { cachedOnly: true }], ["POST", "decide", { requestPath: "input" }],
    ["POST", "dispatch", { ...prompt, adapter: "plain", callerDepth: 0, idempotencyKey: "retry" }], ["GET", "jobs"], ["GET", "jobs/" + key],
    ["POST", "jobs/" + key + "/wait", { timeoutMs: 200 }], ["POST", "jobs/" + key + "/cancel", {}],
    ["POST", "ensemble", prompt], ["POST", "sessions/" + key + "/turn", prompt],
    ["GET", "sessions/" + key], ["DELETE", "sessions/" + key],
    ["POST", "workflows/" + key + "/start", { steps: [{ kind: "sleep", key: "s", ms: 2 }], maxTotalCostUsd: 1.25 }],
    ["GET", "workflows/" + key], ["POST", "workflows/" + key + "/signal", { name: "go", payload: false }],
  ]);
});

test("invalid configuration and IDs fail before fetch", async () => {
  for (const baseUrl of ["bad", "file:///tmp", "http://localhost.evil", "http://user@localhost",
    "http://localhost/path", "http://localhost?x", "http://localhost#x", "http://0.0.0.0", "http://localhost:0"]) {
    expect(() => createSddHttpClient({ baseUrl })).toThrow();
  }
  for (const timeoutMs of [0, -1, Infinity, NaN, 1.5, 2 ** 31]) {
    expect(() => createSddHttpClient({ timeoutMs })).toThrow();
  }
  let calls = 0;
  const client = createSddHttpClient({ fetch: async () => { calls++; return Response.json({ ok: true }); } });
  for (const id of ["", " \t", ".", ".."]) {
    await expect(client.getJob(id)).rejects.toThrow();
    await expect(client.sessionClose(id)).rejects.toThrow();
    await expect(client.workflowSignal(id, "go")).rejects.toThrow();
  }
  expect(calls).toBe(0);
});

test("request timeout aborts an in-flight fetch", async () => {
  const client = createSddHttpClient({
    timeoutMs: 15,
    fetch: (_, { signal }) => new Promise((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason));
    }),
  });
  await expect(client.health()).rejects.toMatchObject({ name: "TimeoutError" });
});

test("HTTP errors retain structured details and non-JSON bodies", async () => {
  const body = { ok: false, code: "bad", error: "broken", details: { count: 3 } };
  const client = createSddHttpClient({ fetch: async () => Response.json(body, { status: 422 }) });
  await expect(client.health()).rejects.toBeInstanceOf(SddHttpError);
  await expect(client.health()).rejects.toMatchObject({ status: 422, code: "bad", message: "broken", body });
  const proxy = createSddHttpClient({ fetch: async () => new Response("offline", { status: 502 }) });
  await expect(proxy.health()).rejects.toMatchObject({ status: 502, code: "http_error", body: "offline" });
});

test("client and createHttpApiHandler round-trip a real job and daemon errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sdd-client-"));
  writeFileSync(join(dir, "plain.ts"), `
    export const name = "plain";
    export function injectContract(prompt) { return prompt; }
    export function buildArgs(prompt) { return ["echo", prompt]; }
    export function parseResult(stdout) { return { status: "done", summary: stdout, artifacts: [], raw: stdout }; }
  `);
  const runtime = createRuntime({
    adaptersDir: dir, jobStoreOptions: { logDir: join(dir, "logs") },
    routerConfigPath: join(dir, "router"), ledgerPath: join(dir, "ledger"),
    quotaSamplesPath: join(dir, "samples"), cooldownPath: join(dir, "cooldown"),
    budgetPath: join(dir, "budget"), routeHistoryPath: join(dir, "history"),
    accountsConfigPath: join(dir, "accounts.json"),
  });
  try {
    const handler = createHttpApiHandler({ runtime, version: "test" });
    const client = createSddHttpClient({ fetch: async (url, init) => {
      const response = await handler.handle(new Request(url, init));
      if (!response) throw new Error("unmatched route");
      return response;
    } });
    expect((await client.health()).instanceId).toBe(runtime.jobStore.instanceId);
    expect((await client.health()).version).toBe("test");
    const overview = await client.overview();
    expect(overview.instanceId).toBe(runtime.jobStore.instanceId);
    expect(overview.version).toBe("test");
    expect(overview.jobs.total).toBe(0);
    // Additive capacity fields reach typed callers.
    expect(Array.isArray(overview.poolTotals)).toBe(true);
    for (const pool of overview.pools) expect(pool.capacitySummary).toHaveProperty("source");
    const accounts = await client.accounts();
    expect(accounts.ok).toBe(true);
    expect(accounts).toEqual({ ok: true, version: 1, active: {}, accounts: {} });
    expect(await client.plugins()).toEqual({ ok: true, dirs: [], plugins: [], skipped: [] });
    expect((await client.adapters()).adapters.map(a => a.name)).toEqual(["plain"]);
    expect((await client.profiles()).ok).toBe(true);
    const preview = await new DaemonJobBackend(client).dispatch({
      adapter: "plain", prompt: "hello", cwd: dir, dryRun: true, maxCostUsd: 1,
    });
    expect(preview.structuredContent).toMatchObject({ dryRun: true, budget: null, estimateUsd: null });
    expect(runtime.jobStore.list()).toEqual([]);
    const started = await client.dispatch({ adapter: "plain", prompt: "hello", cwd: dir });
    if (started.dryRun) throw new Error("Expected a started job");
    const { jobId } = started;
    expect(await client.waitJobs({ jobIds: [jobId, "missing"], mode: "any", timeoutMs: 5000 }))
      .toMatchObject({ done: [jobId], unknown: ["missing"] });
    expect((await client.waitJob(jobId)).done).toContain(jobId);
    expect((await client.getJob(jobId)).job.result?.summary).toContain("hello");
    expect((await client.listJobs()).jobs[0]?.jobId).toBe(jobId);
    expect((await client.cancelJob(jobId)).cancelled).toBe(false);
    await expect(client.getJob("missing")).rejects.toMatchObject({ status: 404, code: "unknown_job" });
    await expect(client.sessionStatus("a:b")).rejects.toMatchObject({ status: 503, code: "daemon_not_configured" });
    await expect(client.workflowSignal("a/b", "go")).rejects.toMatchObject({ status: 400, code: "invalid_path" });
    await expect(client.decide({ requestPath: "input" })).rejects.toMatchObject({ code: "cwd_required" });
  } finally {
    await runtime.jobStore.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sdd/client resolves environment defaults in a fresh process", () => {
  function load(env: Record<string, string>) {
    const result = Bun.spawnSync([
      process.execPath, "-e",
      'import { DEFAULT_SDD_HTTP_URL } from "sdd/client"; console.log(DEFAULT_SDD_HTTP_URL)',
    ], { env: { PATH: process.env.PATH, ...env } });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }
  expect(load({})).toBe("http://127.0.0.1:9080");
  expect(load({ SDD_DAEMON_HOST: "::1", SDD_WORKER_PORT: "9111" })).toBe("http://[::1]:9111");
  expect(load({ SDD_DAEMON_URL: "http://localhost:9988/", SDD_WORKER_PORT: "1234" })).toBe("http://localhost:9988");
  expect(() => load({ SDD_WORKER_PORT: "9080junk" })).toThrow("Invalid SDD_WORKER_PORT");
  expect(() => load({ SDD_DAEMON_URL: "http://example.org" })).toThrow("loopback");
});

test("eventsUrl builds a loopback URL without opening a connection", () => {
  const client = createSddHttpClient({ baseUrl: "http://[::1]:1234" });
  expect(client.eventsUrl()).toBe("http://[::1]:1234/v1/events");
  const url = new URL(client.eventsUrl({ jobIds: ["a+b", "b"], afterSeq: 0, instanceId: "one&two" }));
  expect(Object.fromEntries(url.searchParams)).toEqual({ jobIds: "a+b,b", afterSeq: "0", instanceId: "one&two" });
});
