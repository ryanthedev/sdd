import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  bootstrapQuotaPolling,
  createWorkerFetch,
  describeApiReach,
  isLoopbackAddress,
  registerDeployment,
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
        services: ["QuotaPool", "Session", "RunWorkflow", "HarnessService"],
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

describe("worker Restate endpoint", () => {
  test("/discover over Bun.serve lists all four services", async () => {
    const server = serveLocal(createWorkerFetch({ exec: unreachableExecutor() }, "1.0.0"));
    try {
      const res = await fetch(`${baseUrl(server)}/discover`, { headers: { accept: MANIFEST_ACCEPT } });
      expect(res.status).toBe(200);
      const manifest = (await res.json()) as {
        protocolMode?: string;
        services: Array<{ name: string; ty: string; handlers: Array<{ name: string }> }>;
      };
      const byName = new Map(manifest.services.map((s) => [s.name, s]));
      expect([...byName.keys()].sort()).toEqual([...DAEMON_SERVICE_NAMES].sort());
      expect(byName.get("QuotaPool")?.ty).toBe("VIRTUAL_OBJECT");
      expect(byName.get("Session")?.ty).toBe("VIRTUAL_OBJECT");
      expect(byName.get("RunWorkflow")?.ty).toBe("WORKFLOW");
      expect(byName.get("HarnessService")?.ty).toBe("SERVICE");
      expect(byName.get("HarnessService")?.handlers.map((h) => h.name).sort()).toEqual(["dispatch", "ensemble", "route"]);
      expect(manifest.protocolMode).toBe("REQUEST_RESPONSE");
    } finally {
      await server.stop(true);
    }
  });

  test("non-GET /healthz falls through to the Restate handler", async () => {
    const server = serveLocal(createWorkerFetch({ exec: unreachableExecutor() }, "1.0.0"));
    try {
      const res = await fetch(`${baseUrl(server)}/healthz`, { method: "POST" });
      expect(res.status).not.toBe(200);
      await res.body?.cancel();
    } finally {
      await server.stop(true);
    }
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
  test("/v1/*, /healthz and /discover coexist on one 127.0.0.1 server", async () => {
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

      // Restate discovery is untouched.
      const disc = await fetch(`${worker.url}/discover`, { headers: { accept: MANIFEST_ACCEPT } });
      expect(disc.status).toBe(200);
      const manifest = asRecord(await disc.json());
      const services = asArray(manifest.services).map((s) => String(asRecord(s).name));
      expect(services.sort()).toEqual([...DAEMON_SERVICE_NAMES].sort());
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

  test("without opts.api, /v1/health falls through to the Restate handler", async () => {
    const server = serveLocal(createWorkerFetch({ exec: unreachableExecutor() }, "1.0.0"));
    try {
      const res = await fetch(`${baseUrl(server)}/v1/health`);
      // Restate's own catch-all answer, not the API's JSON health body.
      expect(res.headers.get("x-restate-server")).toContain("restate-sdk");
      expect(res.headers.get("content-type")).not.toContain("application/json");
      expect(await res.text()).not.toContain("apiVersion");
      const hz = await fetch(`${baseUrl(server)}/healthz`);
      expect(await hz.json()).toEqual({ ok: true, version: "1.0.0", services: [...DAEMON_SERVICE_NAMES] });
    } finally {
      await server.stop(true);
    }
  });

  test("an API-mounted fetch handler still serves /discover and refuses non-GET /healthz via Restate", async () => {
    const env = apiEnv();
    const server = serveLocal(createWorkerFetch({ exec: unreachableExecutor(), api: { runtime: env.runtime } }, "1.0.0"));
    try {
      const disc = await fetch(`${baseUrl(server)}/discover`, { headers: { accept: MANIFEST_ACCEPT } });
      expect(disc.status).toBe(200);
      const manifest = asRecord(await disc.json());
      expect(manifest.protocolMode).toBe("REQUEST_RESPONSE");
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
        expect((await fetch(worker.url + path, { headers })).status).toBe(200);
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
      expect(disc.status).toBe(200);
      expect(asRecord(await disc.json()).protocolMode).toBe("REQUEST_RESPONSE");
    }
    // The same handler answers a loopback peer.
    const ok = await handler(new Request("http://w/v1/health", { headers: { host: "localhost" } }), fixedPeer("127.0.0.1"));
    expect(ok.status).toBe(200);
    expect(asRecord(await ok.json()).ok).toBe(true);
  });

  test("without opts.api a remote /v1 request still reaches Restate (no new refusal)", async () => {
    const handler = createWorkerFetch({ exec: unreachableExecutor() }, "1.0.0");
    const res = await handler(new Request("http://w/v1/health"), fixedPeer("192.168.1.5"));
    expect(res.status).not.toBe(403);
    expect(res.headers.get("x-restate-server")).toContain("restate-sdk");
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
      expect(disc.status).toBe(200);
      await disc.body?.cancel();
    } finally {
      await worker.stop();
    }
  });
});

describe("registerDeployment", () => {
  test("POSTs { uri, force: true } to <admin>/deployments and parses the answer", async () => {
    const seen: Array<{ method: string; path: string; contentType: string | null; body: unknown }> = [];
    const admin = serveLocal(async (req) => {
      seen.push({
        method: req.method,
        path: new URL(req.url).pathname,
        contentType: req.headers.get("content-type"),
        body: await req.json(),
      });
      return Response.json({ id: "dp_123", services: [{ name: "QuotaPool" }, { name: "HarnessService" }] }, { status: 201 });
    });
    try {
      const reg = await registerDeployment(`${baseUrl(admin)}/`, "http://127.0.0.1:9080");
      expect(seen).toHaveLength(1);
      expect(seen[0]?.method).toBe("POST");
      expect(seen[0]?.path).toBe("/deployments");
      expect(seen[0]?.contentType).toBe("application/json");
      expect(seen[0]?.body).toMatchObject({ uri: "http://127.0.0.1:9080", force: true });
      expect(reg.id).toBe("dp_123");
      expect(reg.services).toEqual(["QuotaPool", "HarnessService"]);
    } finally {
      await admin.stop(true);
    }
  });

  test("throws with the admin's error body on a non-2xx answer", async () => {
    const admin = serveLocal(() => new Response("discovery failed: connection refused", { status: 400 }));
    try {
      await expect(registerDeployment(baseUrl(admin), "http://127.0.0.1:1")).rejects.toThrow(
        /registration failed \(400.*discovery failed: connection refused/,
      );
    } finally {
      await admin.stop(true);
    }
  });

  test("worker + mock admin: registration targets the worker's real URL", async () => {
    const worker = await startWorker({ exec: unreachableExecutor(), port: 0, version: "x" });
    const discovered: number[] = [];
    const admin = serveLocal(async (req) => {
      const body = (await req.json()) as { uri: string };
      // Act like Restate: call the worker's /discover before acknowledging.
      const res = await fetch(`${body.uri}/discover`, { headers: { accept: MANIFEST_ACCEPT } });
      discovered.push(res.status);
      await res.body?.cancel();
      return Response.json({ id: "dp_live", services: [] });
    });
    try {
      const reg = await registerDeployment(baseUrl(admin), worker.url);
      expect(reg.id).toBe("dp_live");
      expect(discovered).toEqual([200]);
    } finally {
      await admin.stop(true);
      await worker.stop();
    }
  });
});

describe("bootstrapQuotaPolling", () => {
  test("sends QuotaPool/<adapter>/startPolling for each adapter and reports per-adapter failures", async () => {
    const paths: string[] = [];
    const ingress = serveLocal(async (req) => {
      const path = new URL(req.url).pathname;
      paths.push(path);
      await req.text();
      if (path.includes("/bad/")) return new Response("boom", { status: 500 });
      return Response.json({ invocationId: `inv_${paths.length}`, status: "Accepted" });
    });
    try {
      const results = await bootstrapQuotaPolling(baseUrl(ingress), ["codex", "bad"], { intervalMs: 60_000 });
      expect(paths.sort()).toEqual(["/QuotaPool/bad/startPolling/send", "/QuotaPool/codex/startPolling/send"]);
      expect(results[0]).toEqual({ adapter: "codex", ok: true });
      expect(results[1]?.adapter).toBe("bad");
      expect(results[1]?.ok).toBe(false);
      expect(results[1]?.error).toBeString();
    } finally {
      await ingress.stop(true);
    }
  });
});

describe("daemon client", () => {
  test("isDaemonHealthy is true when worker /healthz and restate ingress both answer", async () => {
    const worker = await startWorker({ exec: unreachableExecutor(), port: 0, version: "2.0.0" });
    const ingress = serveLocal((req) =>
      new URL(req.url).pathname === "/restate/health" ? new Response("{}") : new Response("nope", { status: 404 }),
    );
    try {
      expect(await isDaemonHealthy(baseUrl(ingress), worker.url)).toBe(true);
      const detail = await probeDaemonHealth(baseUrl(ingress), worker.url);
      expect(detail).toEqual({ healthy: true, worker: true, restate: true, version: "2.0.0", services: [...DAEMON_SERVICE_NAMES] });
    } finally {
      await ingress.stop(true);
      await worker.stop();
    }
  });

  test("unhealthy when either side is down", async () => {
    const worker = await startWorker({ exec: unreachableExecutor(), port: 0, version: "x" });
    const deadIngress = serveLocal(() => new Response("down", { status: 503 }));
    try {
      const detail = await probeDaemonHealth(baseUrl(deadIngress), worker.url);
      expect(detail).toMatchObject({ healthy: false, worker: true, restate: false });
    } finally {
      await deadIngress.stop(true);
      await worker.stop();
    }
    // Worker gone: connection refused on its old port.
    const ingress = serveLocal(() => new Response("{}"));
    try {
      const detail = await probeDaemonHealth(baseUrl(ingress), worker.url);
      expect(detail).toMatchObject({ healthy: false, worker: false, restate: true });
    } finally {
      await ingress.stop(true);
    }
  });

  test("a /healthz without ok:true is not healthy", async () => {
    const fake = serveLocal(() => Response.json({ ok: false }));
    try {
      expect(await isDaemonHealthy(baseUrl(fake), baseUrl(fake))).toBe(false);
    } finally {
      await fake.stop(true);
    }
  });

  test("a hung endpoint reads unhealthy within the timeout", async () => {
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const resolvers: Array<() => void> = [];
    const slow = serveLocal(
      () =>
        new Promise<Response>((resolve) => {
          const finish = () => resolve(new Response("{}"));
          resolvers.push(finish);
          timers.push(setTimeout(finish, 2_000));
        }),
    );
    try {
      const started = performance.now();
      expect(await isDaemonHealthy(baseUrl(slow), baseUrl(slow), 100)).toBe(false);
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      for (const t of timers) clearTimeout(t);
      for (const finish of resolvers) finish();
      await slow.stop(true);
    }
  });

  test("typed client calls the ingress at /<Service>/<key>/<handler>", async () => {
    const calls: Array<{ path: string; body: string }> = [];
    const ingress = serveLocal(async (req) => {
      const path = new URL(req.url).pathname;
      calls.push({ path, body: await req.text() });
      if (path === "/QuotaPool/codex/getState") return Response.json({ adapter: "codex", pollingActive: false });
      if (path === "/HarnessService/route") return Response.json({ decision: { ok: true } });
      if (path === "/RunWorkflow/run-1/status") return Response.json({ runId: "run-1" });
      return new Response("not found", { status: 404 });
    });
    try {
      const client = createDaemonClient(baseUrl(ingress));
      expect(await client.getQuotaPoolState("codex")).toMatchObject({ adapter: "codex" });
      expect(await client.route({ profile: "fast" })).toMatchObject({ decision: { ok: true } });
      expect(await client.runStatus("run-1")).toMatchObject({ runId: "run-1" });
      expect(calls.map((c) => c.path)).toEqual(["/QuotaPool/codex/getState", "/HarnessService/route", "/RunWorkflow/run-1/status"]);
      expect(JSON.parse(calls[1]?.body ?? "null")).toEqual({ profile: "fast" });
    } finally {
      await ingress.stop(true);
    }
  });
});

describe("defaultDaemonConfig", () => {
  test("defaults every address to 127.0.0.1", () => {
    const cfg = defaultDaemonConfig({});
    expect(cfg.host).toBe("127.0.0.1");
    expect(cfg.workerPort).toBe(9080);
    expect(cfg.ingressUrl).toBe("http://127.0.0.1:8080");
    expect(cfg.adminUrl).toBe("http://127.0.0.1:9070");
    expect(cfg.workerUrl).toBe("http://127.0.0.1:9080");
    expect(cfg.restateIngressPort).toBe(8080);
    expect(cfg.restateAdminPort).toBe(9070);
  });

  test("blank env values keep the loopback defaults", () => {
    const cfg = defaultDaemonConfig({ SDD_DAEMON_HOST: "  ", SDD_WORKER_PORT: "", SDD_RESTATE_URL: "" });
    expect(cfg.host).toBe("127.0.0.1");
    expect(cfg.workerPort).toBe(9080);
    expect(cfg.ingressUrl).toBe("http://127.0.0.1:8080");
  });

  test("reads SDD_DAEMON_HOST / SDD_WORKER_PORT / SDD_RESTATE_URL / SDD_RESTATE_ADMIN_URL", () => {
    const cfg = defaultDaemonConfig({
      SDD_DAEMON_HOST: "0.0.0.0",
      SDD_WORKER_PORT: "9999",
      SDD_RESTATE_URL: "http://10.0.0.5:18080/",
      SDD_RESTATE_ADMIN_URL: "http://10.0.0.5:19070",
    });
    expect(cfg.host).toBe("0.0.0.0");
    expect(cfg.workerPort).toBe(9999);
    expect(cfg.workerUrl).toBe("http://0.0.0.0:9999");
    expect(cfg.ingressUrl).toBe("http://10.0.0.5:18080");
    expect(cfg.adminUrl).toBe("http://10.0.0.5:19070");
    expect(cfg.restateIngressPort).toBe(18080);
    expect(cfg.restateAdminPort).toBe(19070);
  });

  test("malformed values throw instead of falling back", () => {
    expect(() => defaultDaemonConfig({ SDD_WORKER_PORT: "80x" })).toThrow(RangeError);
    expect(() => defaultDaemonConfig({ SDD_WORKER_PORT: "70000" })).toThrow(RangeError);
    expect(() => defaultDaemonConfig({ SDD_RESTATE_URL: "not a url" })).toThrow(TypeError);
    expect(() => defaultDaemonConfig({ SDD_RESTATE_ADMIN_URL: "ftp://x" })).toThrow(TypeError);
  });
});

describe("daemon barrel", () => {
  test("re-exports worker, client and service factories", () => {
    expect(typeof daemon.startWorker).toBe("function");
    expect(typeof daemon.registerDeployment).toBe("function");
    expect(typeof daemon.bootstrapQuotaPolling).toBe("function");
    expect(typeof daemon.createDaemonClient).toBe("function");
    expect(typeof daemon.isDaemonHealthy).toBe("function");
    expect(typeof daemon.defaultDaemonConfig).toBe("function");
    expect(typeof daemon.createQuotaPoolObject).toBe("function");
    expect(typeof daemon.createSessionObject).toBe("function");
    expect(typeof daemon.createRunWorkflow).toBe("function");
    expect(typeof daemon.createHarnessService).toBe("function");
    expect(typeof daemon.createHttpApiHandler).toBe("function");
    expect(daemon.HTTP_API_PREFIX).toBe("/v1/");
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
