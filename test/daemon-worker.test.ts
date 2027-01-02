import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDaemonClient,
  DAEMON_SERVICE_NAMES,
  defaultDaemonConfig,
  isDaemonHealthy,
  probeDaemonHealth,
} from "../src/daemon/client.ts";
import type { DaemonExecutor } from "../src/daemon/executor.ts";
import * as daemon from "../src/daemon/index.ts";
import {
  createWorkerFetch,
  describeApiReach,
  DURABLE_PROTOCOL,
  isLoopbackAddress,
  startWorker,
  type RequestPeer,
} from "../src/daemon/worker.ts";
import { REMOTE_CLIENT_REFUSED_ERROR } from "../src/daemon/http-api.ts";
import type { DecisionProvider } from "../src/decisions/types.ts";
import { clearCooldowns } from "../src/lib/cooldown.ts";
import { createRuntime, type Runtime } from "../src/tools/runtime.ts";

const MANIFEST_ACCEPT = "application/vnd.restate.endpointmanifest.v4+json";

/** Executor that must never be reached by these tests (no handler is invoked). */
function unreachableExecutor(): DaemonExecutor {
  const fail = (): never => {
    throw new Error("executor should not be called in worker tests");
  };
  return {
    probeLimits: async () => fail(),
    executeHarness: async () => fail(),
    route: async () => fail(),
    recordCooldown: async () => fail(),
    recordRouteCommit: async () => fail(),
    listAdapters: async () => fail(),
  };
}

type Served = ReturnType<typeof Bun.serve>;

function serveLocal(fetch: (req: Request, peer: RequestPeer) => Response | Promise<Response>): Served {
  return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
}

function baseUrl(s: Served): string {
  return `http://127.0.0.1:${s.port}`;
}

describe("worker /healthz", () => {
  test("startWorker binds 127.0.0.1 by default and answers /healthz", async () => {
    const worker = await startWorker({ exec: unreachableExecutor(), port: 0, version: "9.9.9" });
    try {
      expect(worker.hostname).toBe("127.0.0.1");
      expect(worker.port).toBeGreaterThan(0);
      expect(worker.url).toBe(`http://127.0.0.1:${worker.port}`);
      const res = await fetch(`${worker.url}/healthz`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        ok: true,
        version: "9.9.9",
        services: ["Session"],
      });
    } finally {
      await worker.stop();
    }
  });

  test("version defaults to the plugin manifest version", async () => {
    const worker = await startWorker({ exec: unreachableExecutor(), port: 0 });
    try {
      const body: unknown = await (await fetch(`${worker.url}/healthz`)).json();
      const { readVersion } = await import("../src/register.ts");
      expect(body).toMatchObject({ ok: true, version: readVersion() });
    } finally {
      await worker.stop();
    }
  });

  test("stop is idempotent", async () => {
    const worker = await startWorker({ exec: unreachableExecutor(), port: 0, version: "x" });
    try {
      await worker.stop();
    } finally {
      await worker.stop();
    }
  });

  test("rejects an out-of-range listen port", async () => {
    await expect(startWorker({ exec: unreachableExecutor(), port: 70_000, version: "x" })).rejects.toThrow(RangeError);
  });
});


// ── /v1 HTTP API mounted on the worker ─────────────────────────────────────

const apiTmpDirs: string[] = [];
const apiRuntimes: Runtime[] = [];

afterEach(async () => {
  clearCooldowns();
  for (const rt of apiRuntimes.splice(0)) await rt.jobStore.shutdown();
  for (const d of apiTmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const FIXTURE_ADAPTER = (name: string) => `
export const name = ${JSON.stringify(name)};
export const binary = "sh";
export function injectContract(prompt) { return prompt; }
export function buildArgs(prompt) { return ["true", prompt]; }
export function parseResult(stdout, stderr, exitCode) { return { status: exitCode === 0 ? "done" : "failed", summary: stdout, artifacts: [], raw: stdout }; }
`;

interface ApiEnv {
  runtime: Runtime;
  ledgerPath: string;
  budgetPath: string;
  cooldownPath: string;
  decideCalls: string[];
}

/** Hermetic Runtime: fixture adapters + temp state files, never the user's real state. */
function apiEnv(): ApiEnv {
  const dir = mkdtempSync(join(tmpdir(), "sdd-worker-api-"));
  apiTmpDirs.push(dir);
  const adaptersDir = join(dir, "adapters");
  mkdirSync(adaptersDir);
  writeFileSync(join(adaptersDir, "plain.ts"), FIXTURE_ADAPTER("plain"), "utf8");
  writeFileSync(join(adaptersDir, "plain2.ts"), FIXTURE_ADAPTER("plain2"), "utf8");
  const paths = {
    ledgerPath: join(dir, "ledger.jsonl"),
    budgetPath: join(dir, "budget.json"),
    cooldownPath: join(dir, "cooldowns.json"),
    quotaSamplesPath: join(dir, "quota-samples.jsonl"),
    routerConfigPath: join(dir, "router.json"),
    routeHistoryPath: join(dir, "route-history.jsonl"),
  };
  writeFileSync(paths.budgetPath, JSON.stringify({ gemini: { dailyUsd: 5, monthlyUsd: 50 } }), "utf8");
  const runtime = createRuntime({ ...paths, adaptersDir, jobStoreOptions: { logDir: join(dir, "logs") } });
  apiRuntimes.push(runtime);
  return { runtime, ledgerPath: paths.ledgerPath, budgetPath: paths.budgetPath, cooldownPath: paths.cooldownPath, decideCalls: [] };
}

function fakeDecisionProvider(calls: string[]): DecisionProvider {
  const model = "gemini-decisions-model";
  return {
    name: "gemini-decisions",
    defaultModel: model,
    models: [model],
    modalities: { image: true, audio: true, video: true, pdf: true, json: true },
    pricing: { [model]: { inputPerMTokUsd: 0.1, outputPerMTokUsd: 0 } },
    supportsCaching: false,
    maxQuestionsPerRequest: 100,
    isConfigured: () => true,
    async evaluateItem(input) {
      calls.push(input.item.id);
      return {
        id: input.item.id,
        ok: true,
        answers: { q: { type: "boolean", probability: 0.9, answer: true, confidence: null } },
        usage: { calls: 1, inputTokens: 10, outputTokens: 0, costUsd: 0.0001 },
        seconds: 0.01,
      };
    },
  };
}

async function startApiWorker(env: ApiEnv, version = "7.7.7") {
  return startWorker({
    exec: unreachableExecutor(),
    port: 0,
    version,
    api: {
      runtime: env.runtime,
      binaryPresent: (b) => b === "sh",
      decide: {
        providers: [fakeDecisionProvider(env.decideCalls)],
        ledgerPath: env.ledgerPath,
        budgetPath: env.budgetPath,
        cooldownPath: env.cooldownPath,
      },
    },
  });
}

function jsonPost(url: string, body: unknown): Promise<Response> {
  return fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

function asRecord(v: unknown): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`not an object: ${JSON.stringify(v)}`);
  return { ...v };
}

function asArray(v: unknown): unknown[] {
  if (!Array.isArray(v)) throw new Error(`not an array: ${JSON.stringify(v)}`);
  return v;
}

describe("worker /v1 HTTP API (live loopback)", () => {
  test("/v1/* and /healthz coexist without discovery on one 127.0.0.1 server", async () => {
    const env = apiEnv();
    const worker = await startApiWorker(env);
    try {
      expect(worker.hostname).toBe("127.0.0.1");

      // /healthz keeps its exact shape.
      const hz = await fetch(`${worker.url}/healthz`);
      expect(hz.status).toBe(200);
      expect(await hz.json()).toEqual({ ok: true, version: "7.7.7", services: [...DAEMON_SERVICE_NAMES] });

      // /v1/health inherits the worker's version + services.
      const health = await fetch(`${worker.url}/v1/health`);
      expect(health.status).toBe(200);
      const hb = asRecord(await health.json());
      expect(hb.ok).toBe(true);
      expect(hb.apiVersion).toBe("v1");
      expect(hb.version).toBe("7.7.7");
      expect(hb.services).toEqual([...DAEMON_SERVICE_NAMES]);
      const endpoints = asArray(hb.endpoints).map((e) => `${asRecord(e).method} ${asRecord(e).path}`);
      expect(endpoints).toContain("GET /v1/profiles");
      expect(endpoints).toContain("POST /v1/gate");
      expect(endpoints).toContain("POST /v1/decide");

      // /v1/profiles reads the Runtime's (temp) router config.
      const profiles = await fetch(`${worker.url}/v1/profiles`);
      expect(profiles.status).toBe(200);
      const pb = asRecord(await profiles.json());
      const names = asArray(pb.profiles).map((p) => String(asRecord(p).name));
      expect(names).toContain("default");
      expect(names).toContain("review");

      // /v1/gate delegates to runGate over the fixture adapters.
      const gate = await jsonPost(`${worker.url}/v1/gate`, {
        adapter: "plain",
        candidates: ["plain", "plain2"],
        cachedOnly: true,
        allowMetered: true,
      });
      expect(gate.status).toBe(200);
      const gb = asRecord(await gate.json());
      expect(gb.ok).toBe(true);
      expect(typeof gb.allow).toBe("boolean");
      expect(gb.adapter).toBe("plain");
      expect(asArray(gb.candidates).map((c) => asRecord(c).adapter).sort()).toEqual(["plain", "plain2"]);

      // /v1/decide runs in-process through the injected (fake) provider.
      const decide = await jsonPost(`${worker.url}/v1/decide`, {
        questions: [{ id: "q", type: "boolean", instructions: "Is it good?" }],
        items: [{ id: "a", parts: [{ type: "text", text: "hello" }] }],
        provider: "gemini",
      });
      expect(decide.status).toBe(200);
      const db = asRecord(await decide.json());
      expect(db.ok).toBe(true);
      expect(db.provider).toBe("gemini-decisions");
      expect(asArray(db.results)).toHaveLength(1);
      expect(env.decideCalls).toEqual(["a"]);

      const disc = await fetch(`${worker.url}/discover`, { headers: { accept: MANIFEST_ACCEPT } });
      expect(disc.status).toBe(404);
    } finally {
      await worker.stop();
    }
  });

  test("unknown /v1 routes are answered by the API (404 JSON), not Restate", async () => {
    const worker = await startApiWorker(apiEnv());
    try {
      const res = await fetch(`${worker.url}/v1/nope`);
      expect(res.status).toBe(404);
      expect(res.headers.get("x-restate-server")).toBeNull();
      const body = asRecord(await res.json());
      expect(body.ok).toBe(false);
      expect(typeof body.code).toBe("string");
    } finally {
      await worker.stop();
    }
  });

  test("without opts.api, /v1/health returns 404", async () => {
    const server = serveLocal(createWorkerFetch({ exec: unreachableExecutor() }, "1.0.0"));
    try {
      const res = await fetch(`${baseUrl(server)}/v1/health`);
      // The worker's catch-all answer, not the API's JSON health body.
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).not.toContain("application/json");
      expect(await res.text()).not.toContain("apiVersion");
      const hz = await fetch(`${baseUrl(server)}/healthz`);
      expect(await hz.json()).toEqual({ ok: true, version: "1.0.0", services: [...DAEMON_SERVICE_NAMES] });
    } finally {
      await server.stop(true);
    }
  });

  test("an API-mounted fetch handler refuses /discover and non-GET /healthz", async () => {
    const env = apiEnv();
    const server = serveLocal(createWorkerFetch({ exec: unreachableExecutor(), api: { runtime: env.runtime } }, "1.0.0"));
    try {
      const disc = await fetch(`${baseUrl(server)}/discover`, { headers: { accept: MANIFEST_ACCEPT } });
      expect(disc.status).toBe(404);
      const post = await fetch(`${baseUrl(server)}/healthz`, { method: "POST" });
      expect(post.status).not.toBe(200);
      await post.body?.cancel();
    } finally {
      await server.stop(true);
    }
  });
});

/** A peer source that reports a fixed address (or none), standing in for a remote socket. */
function fixedPeer(address: string | null): RequestPeer {
  return { requestIP: () => (address === null ? null : { address }) };
}

describe("worker /v1 HTTP API loopback-only guard", () => {
  test("missing, malformed or nonlocal authorities fail closed even for local peers", async () => {
    const handler = createWorkerFetch({ exec: unreachableExecutor(), api: { runtime: apiEnv().runtime } }, "1");
    for (const host of [undefined, "localhost.", "127.0.0.2", "localhost:65536", "localhost:bad", "::1", "localhost@evil.org"]) {
      const req = new Request("http://localhost/v1/health", { headers: host ? { host } : {} });
      expect((await handler(req, fixedPeer("::1"))).status).toBe(403);
    }
  });

  test("live API checks Host and Origin independently and leaves health and discovery untouched", async () => {
    const worker = await startApiWorker(apiEnv());
    try {
      for (const host of ["127.0.0.1", "LOCALHOST:80", "[::1]:9000"]) {
        const headers = { host, origin: "https://" + host };
        expect((await fetch(worker.url + "/v1/health", { headers })).status).toBe(200);
      }
      for (const headers of [
        { host: "localhost.evil.org", origin: "http://localhost" },
        ...["null", "https://evil.org", "http://localhost@evil.org", "http://localhost/path", "file://localhost"]
          .map(origin => ({ host: "localhost", origin })),
      ]) {
        for (const path of ["/v1/health", "/v1/overview", "/v1/plugins"]) {
          expect((await fetch(worker.url + path, { headers })).status).toBe(403);
        }
      }
      const headers = { host: "evil.org", origin: "https://evil.org", accept: MANIFEST_ACCEPT };
      for (const path of ["/healthz", "/discover"]) {
        expect((await fetch(worker.url + path, { headers })).status).toBe(path === "/discover" ? 404 : 200);
      }
    } finally {
      await worker.stop();
    }
  });

  test("isLoopbackAddress accepts only loopback peers", () => {
    for (const a of ["127.0.0.1", "127.8.9.10", "::1", "[::1]", "::ffff:127.0.0.1", "0:0:0:0:0:0:0:1"]) {
      expect(isLoopbackAddress(a)).toBe(true);
    }
    for (const a of ["0.0.0.0", "192.168.1.5", "10.0.0.1", "::", "::ffff:10.0.0.1", "fe80::1", "127.0.0", "127.0.0.256", "localhost", ""]) {
      expect(isLoopbackAddress(a)).toBe(false);
    }
  });

  test("a remote or unknown peer gets 403 on /v1/* while /healthz and /discover are unchanged", async () => {
    const env = apiEnv();
    const handler = createWorkerFetch({ exec: unreachableExecutor(), api: { runtime: env.runtime } }, "1.0.0");
    for (const peer of [fixedPeer("192.168.1.5"), fixedPeer("::ffff:10.0.0.7"), fixedPeer(null)]) {
      for (const req of [
        new Request("http://w/v1/health"),
        new Request("http://w/v1/decide", { method: "POST", body: "{}" }),
        new Request("http://w/v1/dispatch", { method: "POST", body: "{}" }),
      ]) {
        const res = await handler(req, peer);
        expect(res.status).toBe(403);
        expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect(await res.json()).toEqual({
          ok: false,
          code: "forbidden_remote_client",
          error: REMOTE_CLIENT_REFUSED_ERROR,
        });
      }
      const hz = await handler(new Request("http://w/healthz"), peer);
      expect(await hz.json()).toEqual({ ok: true, version: "1.0.0", services: [...DAEMON_SERVICE_NAMES] });
      const disc = await handler(new Request("http://w/discover", { headers: { accept: MANIFEST_ACCEPT } }), peer);
      expect(disc.status).toBe(404);
    }
    // The same handler answers a loopback peer.
    const ok = await handler(new Request("http://w/v1/health", { headers: { host: "localhost" } }), fixedPeer("127.0.0.1"));
    expect(ok.status).toBe(200);
    expect(asRecord(await ok.json()).ok).toBe(true);
  });

  test("without opts.api a remote /v1 request returns 404", async () => {
    const handler = createWorkerFetch({ exec: unreachableExecutor() }, "1.0.0");
    const res = await handler(new Request("http://w/v1/health"), fixedPeer("192.168.1.5"));
    expect(res.status).not.toBe(403);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("forbidden_remote_client");
  });

  test("describeApiReach reports where /v1 is reachable for each bind", () => {
    expect(describeApiReach("127.0.0.1", 9080)).toBe("HTTP API http://127.0.0.1:9080/v1/ (loopback clients only)");
    expect(describeApiReach("localhost", 9080)).toContain("(loopback clients only)");
    expect(describeApiReach("0.0.0.0", 9080)).toContain("http://127.0.0.1:9080/v1/");
    expect(describeApiReach("0.0.0.0", 9080)).toContain("403 forbidden_remote_client");
    expect(describeApiReach("192.168.1.5", 9080)).toStartWith("HTTP API unreachable");
  });

  test("a worker bound to 0.0.0.0 keeps that bind and still serves loopback /v1 clients", async () => {
    const env = apiEnv();
    const worker = await startWorker({
      exec: unreachableExecutor(),
      port: 0,
      version: "x",
      config: { host: "0.0.0.0" },
      api: { runtime: env.runtime },
    });
    try {
      expect(worker.hostname).toBe("0.0.0.0");
      const res = await fetch(`http://127.0.0.1:${worker.port}/v1/health`);
      expect(res.status).toBe(200);
      expect(asRecord(await res.json()).ok).toBe(true);
      const disc = await fetch(`http://127.0.0.1:${worker.port}/discover`, { headers: { accept: MANIFEST_ACCEPT } });
      expect(disc.status).toBe(404);
      await disc.body?.cancel();
    } finally {
      await worker.stop();
    }
  });
});

test("real sockets keep SSE and both waits alive beyond Bun idleTimeout", async () => {
  const { runtime } = apiEnv();
  writeFileSync(join(runtime.adaptersDir, "delayed.ts"), FIXTURE_ADAPTER("delayed")
    .replace('["true", prompt]', '["sh", "-c", \'sleep 2; echo "$1"\', "sh", prompt]'));
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 1,
    fetch: createWorkerFetch({ exec: unreachableExecutor(), api: { runtime, maxSseSubscribers: 1 } }, "test"),
  });
  const base = baseUrl(server) + "/v1/";
  const send = async (path: string, body: object) => {
    const response = await fetch(base + path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    expect(response.ok).toBe(true);
    return asRecord(await response.json());
  };
  const abort = new AbortController();
  try {
    const events = await fetch(base + "events", { signal: abort.signal });
    expect(events.status).toBe(200);
    const reader = events.body?.getReader();
    if (!reader) throw new Error("missing stream");
    const prompt = "sk-workerSecretCanary123";
    const { jobId } = await send("dispatch", { adapter: "delayed", prompt, cwd: runtime.adaptersDir });
    const [single, batch] = await Promise.all([
      send(`jobs/${jobId}/wait`, { timeoutMs: 5000 }),
      send("jobs/wait", { jobIds: [jobId], timeoutMs: 5000 }),
    ]);
    expect(single.done).toEqual([jobId]);
    expect(batch.done).toEqual([jobId]);
    expect(JSON.stringify(single.results)).toContain(prompt);
    let data = "";
    while (!data.includes("job.completed")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("SSE closed early");
      data += new TextDecoder().decode(chunk.value);
    }
    expect(data).toContain("job.started");
    expect(data).toContain(String(jobId));
    expect(data).not.toContain(prompt);
    abort.abort();
    for (let i = 0; i < 50; i++) {
      await Bun.sleep(10);
      const next = await fetch(base + "events");
      await next.body?.cancel();
      if (next.status === 200) return;
      expect(next.status).toBe(429);
    }
    throw new Error("disconnected stream still occupies a slot");
  } finally {
    abort.abort();
    await server.stop(true);
  }
}, 10000);

test("stateless MCP requires local origin, bearer, absolute cwd and caller depth", async () => {
  const { runtime } = apiEnv();
  const exec = { ...unreachableExecutor(), listAdapters: async () => [] };
  const worker = await daemon.startStandaloneWorker({ exec, port: 0, api: { runtime, mcpToken: "local-test" } });
  const send = (method: string, params: object, headers: Record<string, string> = {}) =>
    fetch(worker.url + "/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer local-test", accept: "application/json, text/event-stream",
        "content-type": "application/json", ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  try {
    expect((await fetch(worker.url + "/discover")).status).toBe(404);
    expect((await send("tools/list", {}, { origin: "https://example.com" })).status).toBe(403);
    expect((await send("tools/list", {}, { authorization: "" })).status).toBe(401);
    const init = await send("initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" },
    });
    expect(init.headers.has("mcp-session-id")).toBe(false);
    expect(await init.json()).toMatchObject({ result: { serverInfo: { name: "sdd" } } });
    const cwd = runtime.adaptersDir;
    for (const action of ["start", "status", "signal"]) {
      const unsupported = await send("tools/call", { name: "workflow", arguments: { action, cwd, callerDepth: 0 } });
      expect(await unsupported.json()).toMatchObject({ result: { isError: true, structuredContent: { code: "unsupported" } } });
    }
    const refused = await send("tools/call", { name: "dispatch", arguments: {
      cwd, callerDepth: 10, adapter: "plain", prompt: "too deep",
    } });
    expect(await refused.json()).toMatchObject({ result: { isError: true, content: [
      { type: "text", text: expect.stringContaining("depth") },
    ] } });
    expect(runtime.jobStore.list()).toHaveLength(0);
    for (const args of [{ callerDepth: 0 }, { cwd }, { cwd: ".", callerDepth: 0 }]) {
      const response = await send("tools/call", { name: "list_adapters", arguments: args });
      expect(await response.json()).toMatchObject({ result: { isError: true } });
    }
    const response = await send("tools/call", { name: "list_adapters", arguments: { cwd, callerDepth: 0 } },
      { "mcp-session-id": "stale" });
    expect(response.headers.has("mcp-session-id")).toBe(false);
    expect(await response.json()).toMatchObject({ result: { structuredContent: expect.anything() } });
  } finally {
    await worker.stop();
  }
});

test("worker health alone determines readiness and malformed replies fail closed", async () => {
  expect(defaultDaemonConfig({}).workerUrl).toBe("http://127.0.0.1:9080");
  expect(defaultDaemonConfig({ SDD_WORKER_PORT: "9123" }).workerPort).toBe(9123);
  expect(() => defaultDaemonConfig({ SDD_WORKER_PORT: "hello" })).toThrow();
  const worker = await startWorker({ exec: unreachableExecutor(), port: 0 });
  try {
    expect(await probeDaemonHealth(worker.url)).toMatchObject({ healthy: true, worker: true, services: ["Session"] });
  } finally { await worker.stop(); }
  expect(await isDaemonHealthy(worker.url)).toBe(false);
  const bad = serveLocal(() => Response.json({ ok: false }));
  try { expect(await isDaemonHealthy(baseUrl(bad))).toBe(false); } finally { await bad.stop(true); }
});

describe("planner service process", () => {
  const WORKER = join(import.meta.dir, "..", "src", "daemon", "worker.ts");
  const started: Array<ReturnType<typeof Bun.spawn>> = [];
  let root = "";
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  /** Process ids of the agents, one for each launch. */
  const launches = () => existsSync(join(root, "launches")) ? readFileSync(join(root, "launches"), "utf8").split("\n").filter(Boolean).map(Number) : [];
  afterEach(async () => {
    for (const p of started.splice(0)) { p.kill("SIGKILL"); await p.exited; }
    for (const pid of launches()) if (alive(pid)) process.kill(pid, "SIGKILL");
    if (root) rmSync(root, { recursive: true, force: true });
    root = "";
  });

  async function freePort(): Promise<number> {
    const s = serveLocal(() => new Response());
    const port = s.port ?? 0;
    await s.stop(true);
    return port;
  }
  const spawn = (port: number, args: string[], env: Record<string, string> = {}) => {
    const p = Bun.spawn([process.execPath, "run", WORKER, ...args], {
      cwd: root, stdout: "ignore", stderr: "pipe",
      env: { HOME: root, TMPDIR: tmpdir(), PATH: "/usr/bin:/bin", SDD_WORKER_PORT: String(port), ...env },
    });
    started.push(p);
    return p;
  };
  const until = async <T>(get: () => Promise<T | undefined> | T | undefined, what: string): Promise<T> => {
    for (const end = Date.now() + 15_000; Date.now() < end; await Bun.sleep(50)) {
      const value = await get();
      if (value !== undefined) return value;
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  const json = async (url: string, body?: object): Promise<Record<string, unknown>> => {
    const res = await fetch(url, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
    return { ...await res.json() as Record<string, unknown>, code: res.status };
  };
  const answer = (port: number) => until(() => json(`http://127.0.0.1:${port}/healthz`).catch(() => undefined), `port ${port}`);

  test("killed in the middle of a job it comes back with the same id and launches nothing again; the ordinary worker never notices", async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "sdd-planner-")));
    const data = join(root, "data"), agents = join(root, "agents");
    mkdirSync(data);
    mkdirSync(agents);
    writeFileSync(join(agents, "slow.ts"), [
      'export const name = "slow", binary = "sh", effortLevels = ["high"];',
      "export function injectContract(p) { return p; }",
      `export function buildArgs() { return ["sh", "-c", ${JSON.stringify(`echo $$ >> '${root}/launches'; exec sleep 60`)}]; }`,
      'export function parseResult(raw) { return { status: "done", summary: raw, raw, artifacts: [] }; }',
    ].join("\n"));
    const ordinaryPort = await freePort(), port = await freePort();
    const url = `http://127.0.0.1:${port}/v1/dispatches`;
    const env = { SDD_ADAPTER_DIRS: agents };

    const ordinary = spawn(ordinaryPort, []);
    expect(await answer(ordinaryPort)).toEqual({ ok: true, version: expect.any(String), services: ["Session"], code: 200 });
    expect((await json(`http://127.0.0.1:${ordinaryPort}/v1/dispatches`)).code).toBe(404);
    const ordinaryId = (await json(`http://127.0.0.1:${ordinaryPort}/v1/health`)).instanceId;
    const ordinaryData = join(root, ".local", "state", "sdd");
    const ordinaryFiles = readdirSync(ordinaryData).sort();

    const first = spawn(port, ["--planner", data], env);
    const health = await answer(port);
    const head = Bun.spawnSync(["git", "-C", import.meta.dir, "rev-parse", "HEAD"]);
    expect(health).toEqual({
      ok: true, version: expect.any(String), services: [], code: 200,
      protocol: DURABLE_PROTOCOL, serviceId: expect.any(String), commit: head.success ? head.stdout.toString().trim() : null,
    });
    expect((await json(`http://127.0.0.1:${port}/v1/health`)).services).toEqual([]);
    const service = await json(url);
    expect(service).toMatchObject({ protocol: DURABLE_PROTOCOL, serviceId: health.serviceId });
    expect(service.adapters).toContain("slow");

    const second = spawn(await freePort(), ["--planner", data], env);
    expect(await second.exited).toBe(1);
    expect(await new Response(second.stderr).text()).toContain(`another planner service uses ${data}`);

    const job = { adapter: "slow", model: "m", prompt: "p", cwd: root, effort: "high", timeoutMs: 60_000, waitTimeoutMs: 10, outputSchema: { type: "object" } };
    const key = `${url}/${health.serviceId}/story:plan:1`;
    expect(await json(key, job)).toMatchObject({ code: 202, status: "running" });
    const agent = await until(() => launches()[0], "the agent");
    first.kill("SIGKILL");
    await first.exited;
    expect(alive(agent)).toBe(true);

    // The same command, as launchd gives it after a crash. A lock left with the agent would refuse it.
    spawn(port, ["--planner", data], env);
    expect(await answer(port)).toEqual(health);
    await until(() => alive(agent) ? undefined : true, "the end of the lost agent");
    expect(await json(key)).toMatchObject({ status: "unknown" });
    expect(await json(key, job)).toMatchObject({ status: "unknown" });
    expect(launches()).toEqual([agent]);

    expect(ordinary.exitCode).toBeNull();
    expect((await json(`http://127.0.0.1:${ordinaryPort}/v1/health`)).instanceId).toBe(ordinaryId);
    expect(readdirSync(ordinaryData).sort()).toEqual(ordinaryFiles);
    const jobs = await json(`http://127.0.0.1:${ordinaryPort}/v1/jobs`);
    expect(JSON.stringify(jobs)).not.toContain("slow");
  }, 60_000);

  test("a planner without its folder does not start as an ordinary worker", async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "sdd-planner-")));
    for (const args of [["--planner"], ["--planer", root]]) {
      const p = spawn(await freePort(), args);
      expect(await p.exited).not.toBe(0);
    }
    expect(existsSync(join(root, ".local"))).toBe(false);
  }, 30_000);
});
