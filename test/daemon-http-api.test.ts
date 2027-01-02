/**
 * `/v1/*` HTTP API (src/daemon/http-api.ts) — hermetic.
 *
 * Every test calls `handle(new Request(...))` directly (no listening server).
 * Runtimes use fixture adapters in a temp dir and temp state files for every
 * ledger / budget / cooldown / router path, so nothing reads the user's real
 * state. Decision providers are fakes; the daemon client is a recording fake,
 * so no Restate is needed.
 */
import { createHash } from "node:crypto";
import { createSddHttpClient } from "../src/daemon/http-client.ts";
import { DaemonJobBackend } from "../src/tools/job-backend.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, realpathSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkMcpEndpoint,
  createHttpApiHandler,
  DEFAULT_MAX_BODY_BYTES,
  resolveLocalMcpToken,
  sanitizeDetails,
  sanitizeErrorText,
  type HttpApiDaemonClient,
  type HttpApiDeps,
} from "../src/daemon/http-api.ts";
import { startStandaloneWorker } from "../src/daemon/worker.ts";
import type { SessionState, SessionTurnRequest, SessionTurnResult } from "../src/daemon/types.ts";
import type { DecisionItemResult, DecisionProvider } from "../src/decisions/types.ts";
import { createRuntimeExecutor } from "../src/daemon/executor.ts";
import { createResultTool } from "../src/tools/result.ts";
import { createCheckTool } from "../src/tools/check.ts";
import { createEnsembleTool } from "../src/tools/ensemble.ts";
import { runGate } from "../src/tools/gate.ts";
import { clearCooldowns } from "../src/lib/cooldown.ts";
import { createRuntime, type Runtime } from "../src/tools/runtime.ts";

const BUN = process.execPath;
const BASE = "http://127.0.0.1:9080";
const tmpDirs: string[] = [];
const runtimes: Runtime[] = [];

function freshDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(async () => {
  clearCooldowns();
  for (const rt of runtimes.splice(0)) await rt.jobStore.shutdown();
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// ── Fixture adapters ────────────────────────────────────────────────────────

const PLAIN_ADAPTER = (name: string) => `
export const name = ${JSON.stringify(name)};
export const binary = "sh";
export function injectContract(prompt) { return prompt; }
export function buildArgs(prompt) { return [${JSON.stringify(BUN)}, "-e", "process.stdout.write(process.argv[1])", "VERDICT: ok " + prompt]; }
export function parseResult(stdout, stderr, exitCode) { return { status: exitCode === 0 ? "done" : "failed", summary: stdout, artifacts: [], raw: stdout }; }
`;

const SLOW_ADAPTER = `
export const name = "slow";
export const binary = "sh";
export function injectContract(prompt) { return prompt; }
export function buildArgs() { return [${JSON.stringify(BUN)}, "-e", "setTimeout(() => process.stdout.write('late'), 5000)"]; }
export function parseResult(stdout) { return { status: "done", summary: stdout, artifacts: [], raw: stdout }; }
`;

const RICH_ADAPTER = `
export const name = "rich";
export const binary = "definitely-not-on-path-sdd-test";
export const supportsSessions = true;
export const supportsReadOnly = true;
export const effortLevels = ["low", "high"];
export const modalities = { image: true };
export const readLimits = { transport: "cli-stdout", binary: "definitely-not-on-path-sdd-test", args: [] };
export function parseLimits() { return { plan: null, windows: [], credits: null, limitReached: null, individualLimit: null, spendControlReached: null, resetCredits: null }; }
export function injectContract(prompt) { return prompt; }
export function buildArgs(prompt) { return ["true", prompt]; }
export function parseResult(stdout) { return { status: "done", summary: stdout, artifacts: [], raw: stdout }; }
`;

interface Env {
  dir: string;
  rt: Runtime;
  paths: {
    ledgerPath: string;
    budgetPath: string;
    cooldownPath: string;
    quotaSamplesPath: string;
    routerConfigPath: string;
    routeHistoryPath: string;
  };
}

function newEnv(eventBufferSize = 500): Env {
  const dir = freshDir("sdd-http-api-");
  const adaptersDir = join(dir, "adapters");
  mkdirSync(adaptersDir);
  writeFileSync(join(adaptersDir, "plain.ts"), PLAIN_ADAPTER("plain"), "utf8");
  writeFileSync(join(adaptersDir, "plain2.ts"), PLAIN_ADAPTER("plain2"), "utf8");
  writeFileSync(join(adaptersDir, "slow.ts"), SLOW_ADAPTER, "utf8");
  writeFileSync(join(adaptersDir, "rich.ts"), RICH_ADAPTER, "utf8");
  const paths = {
    ledgerPath: join(dir, "ledger.jsonl"),
    budgetPath: join(dir, "budget.json"),
    cooldownPath: join(dir, "cooldowns.json"),
    quotaSamplesPath: join(dir, "quota-samples.jsonl"),
    routerConfigPath: join(dir, "router.json"),
    routeHistoryPath: join(dir, "route-history.jsonl"),
  };
  const rt = createRuntime({ ...paths, adaptersDir, jobStoreOptions: { eventBufferSize, logDir: join(dir, "logs") } });
  runtimes.push(rt);
  return { dir, rt, paths };
}

function api(env: Env, extra: Partial<HttpApiDeps> = {}) {
  return createHttpApiHandler({ runtime: env.rt, version: "9.9.9-test", binaryPresent: (b) => b === "sh", ...extra });
}

function post(path: string, body?: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function get(path: string): Request {
  return new Request(`${BASE}${path}`);
}

async function call(h: ReturnType<typeof api>, req: Request): Promise<{ status: number; body: Record<string, unknown>; res: Response }> {
  const res = await h.handle(req);
  if (res === null) throw new Error(`expected a response for ${req.method} ${req.url}`);
  const text = await res.text();
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`non-object body: ${text}`);
  return { status: res.status, body: { ...parsed }, res };
}

function rec(v: unknown): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`not an object: ${JSON.stringify(v)}`);
  return { ...v };
}

function arr(v: unknown): unknown[] {
  if (!Array.isArray(v)) throw new Error(`not an array: ${JSON.stringify(v)}`);
  return v;
}

// ── Fake decision provider ──────────────────────────────────────────────────

function okDecision(id: string): DecisionItemResult {
  return {
    id,
    ok: true,
    answers: { q: { type: "boolean", probability: 0.9, answer: true, confidence: null } },
    usage: { calls: 1, inputTokens: 10, outputTokens: 0, costUsd: 0.0001 },
    seconds: 0.01,
  };
}

function fakeProvider(calls: string[]): DecisionProvider {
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
      return okDecision(input.item.id);
    },
  };
}

const QUESTIONS = [{ id: "q", type: "boolean" as const, instructions: "Is it good?" }];

function decideEnv(): { env: Env; h: ReturnType<typeof api>; calls: string[] } {
  const env = newEnv();
  writeFileSync(env.paths.budgetPath, JSON.stringify({ gemini: { dailyUsd: 5, monthlyUsd: 50 } }), "utf8");
  const calls: string[] = [];
  const h = api(env, {
    decide: {
      providers: [fakeProvider(calls)],
      ledgerPath: env.paths.ledgerPath,
      budgetPath: env.paths.budgetPath,
      cooldownPath: env.paths.cooldownPath,
    },
  });
  return { env, h, calls };
}

// ── Fake daemon ─────────────────────────────────────────────────────────────

interface DaemonCalls {
  turns: Array<{ sessionId: string; req: SessionTurnRequest }>;
  states: string[];
  closes: string[];
}

function fakeDaemon(calls: DaemonCalls, failWith?: () => Error): HttpApiDaemonClient {
  const maybeFail = () => {
    if (failWith) throw failWith();
  };
  return {
    sessionTurn: async (sessionId, req): Promise<SessionTurnResult> => {
      calls.turns.push({ sessionId, req });
      maybeFail();
      return {
        sessionId,
        turn: { index: 1, adapter: "plain", prompt: req.prompt, status: "done", summary: "durable done", jobId: "j1", startedAtMs: 1, finishedAtMs: 2 },
        handoff: false,
        quotaShifts: [],
        quotaWaitedMs: 0,
      };
    },
    getSessionState: async (sessionId): Promise<SessionState | null> => {
      calls.states.push(sessionId);
      maybeFail();
      return sessionId === "missing" ? null : { sessionId, status: "active", currentAdapter: "plain", turns: [], createdAtMs: 1, updatedAtMs: 2 };
    },
    closeSession: async (sessionId) => {
      calls.closes.push(sessionId);
      maybeFail();
    },
  };
}

function newDaemonCalls(): DaemonCalls {
  return { turns: [], states: [], closes: [] };
}

// ── Prefix scoping ──────────────────────────────────────────────────────────

describe("prefix scoping", () => {
  test("returns null for non-/v1/ paths without touching the body", async () => {
    const h = api(newEnv());
    for (const path of ["/healthz", "/", "/v1", "/v10/health", "/discover", "/invoke/QuotaPool/claude/getState", "/V1/health"]) {
      const req = new Request(`${BASE}${path}`, { method: "POST", body: "not json at all" });
      expect(await h.handle(req)).toBeNull();
      expect(req.bodyUsed).toBe(false);
    }
  });

  test("unknown /v1/* path → 404 JSON", async () => {
    const h = api(newEnv());
    for (const path of ["/v1/", "/v1/nope", "/v1/jobs/a/b/c", "/v1/health/extra", "/v1/jobs/"]) {
      const { status, body } = await call(h, get(path));
      expect(status).toBe(404);
      expect(body).toEqual({ ok: false, code: "not_found", error: "unknown /v1 endpoint" });
    }
  });
});

// ── Health / adapters / profiles ────────────────────────────────────────────

describe("GET /v1/health", () => {
  test("reports apiVersion, version, services and every endpoint", async () => {
    const h = api(newEnv(), { services: ["QuotaPool", "Session"] });
    const { status, body, res } = await call(h, get("/v1/health"));
    expect(status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(body.ok).toBe(true);
    expect(body.apiVersion).toBe("v1");
    expect(body.version).toBe("9.9.9-test");
    expect(body.services).toEqual(["QuotaPool", "Session"]);
    const endpoints = arr(body.endpoints).map((e) => `${rec(e).method} ${rec(e).path}`);
    expect(endpoints).toEqual([
      "GET /v1/health",
      "GET /v1/overview",
      "GET /v1/plugins",
      "GET /v1/adapters",
      "GET /v1/accounts",
      "POST /v1/accounts/:adapter/use",
      "GET /v1/profiles",
      "POST /v1/gate",
      "POST /v1/decide",
      "POST /v1/wake/add",
      "GET /v1/wake/list",
      "POST /v1/wake/retry",
      "POST /v1/dispatch",
      "GET /v1/events",
      "GET /v1/jobs",
      "POST /v1/jobs/wait",
      "GET /v1/jobs/:id",
      "POST /v1/jobs/:id/wait",
      "POST /v1/jobs/:id/cancel",
      "POST /v1/ensemble",
      "POST /v1/sessions/:id/turn",
      "POST /v1/sessions/:id/turns",
      "GET /v1/sessions/:id",
      "DELETE /v1/sessions/:id",
      "POST /v1/workflows/:id/start",
      "GET /v1/workflows/:id",
      "POST /v1/workflows/:id/signal",
    ]);
  });

  test("defaults to the daemon's four services", async () => {
    const { body } = await call(api(newEnv()), get("/v1/health"));
    expect(body.services).toEqual(["Session"]);
  });

  test("query parameters are refused", async () => {
    const { status, body } = await call(api(newEnv()), get("/v1/health?x=1"));
    expect(status).toBe(400);
    expect(body.code).toBe("invalid_request");
  });
});

describe("GET /v1/adapters", () => {
  test("reports kinds, modalities, binary presence and capability flags", async () => {
    const { status, body } = await call(api(newEnv()), get("/v1/adapters"));
    expect(status).toBe(200);
    const byName = new Map(arr(body.adapters).map((a) => [String(rec(a).name), rec(a)]));
    expect([...byName.keys()].sort()).toEqual(["plain", "plain2", "rich", "slow"]);

    const rich = byName.get("rich");
    expect(rich).toMatchObject({
      binary: "definitely-not-on-path-sdd-test",
      binaryPresent: false,
      kinds: ["default"],
      modalities: { image: true },
      supportsSessions: true,
      supportsLimits: true,
      effortLevels: ["low", "high"],
    });
    expect(arr(rich?.capabilities)).toEqual([{ kind: "default", modalities: { image: true } }]);

    expect(byName.get("plain")).toMatchObject({
      binary: "sh",
      binaryPresent: true,
      kinds: ["default"],
      modalities: {},
      supportsSessions: false,
      supportsLimits: false,
      effortLevels: [],
    });
  });
});

describe("GET /v1/profiles", () => {
  test("reports routingMode, weights and merged profiles", async () => {
    const env = newEnv();
    writeFileSync(
      env.paths.routerConfigPath,
      JSON.stringify({
        routingMode: "weighted",
        weights: { plain: 3 },
        profiles: { mine: { description: "custom", targets: [{ adapter: "plain" }, { adapter: "plain2", weight: 1 }] } },
      }),
      "utf8",
    );
    const { status, body } = await call(api(env), get("/v1/profiles"));
    expect(status).toBe(200);
    expect(body.routingMode).toBe("weighted");
    expect(body.weights).toEqual({ plain: 3 });
    const profiles = new Map(arr(body.profiles).map((p) => [String(rec(p).name), rec(p)]));
    expect(profiles.has("default")).toBe(true);
    expect(profiles.has("review")).toBe(true);
    const mine = profiles.get("mine");
    expect(mine?.description).toBe("custom");
    const targets = arr(mine?.targets).map(rec);
    expect(targets.map((t) => t.adapter)).toEqual(["plain", "plain2"]);
    expect(targets[0]?.effectiveWeight).toBe(3);
    expect(targets[1]?.effectiveWeight).toBe(1);
    expect(targets[0]?.targetShare).toBeCloseTo(0.75);
  });
});

// ── Gate ────────────────────────────────────────────────────────────────────

describe("POST /v1/gate", () => {
  test("delegates to runGate and returns the decision", async () => {
    const env = newEnv();
    const { status, body } = await call(
      api(env),
      post("/v1/gate", { adapter: "plain", candidates: ["plain", "plain2"], cachedOnly: true, allowMetered: true }),
    );
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    expect(typeof body.allow).toBe("boolean");
    expect(body.adapter).toBe("plain");
    expect(arr(body.candidates).map((c) => rec(c).adapter).sort()).toEqual(["plain", "plain2"]);
  });

  test("commit: true appends route history only when allowed; omitted commit never writes", async () => {
    const env = newEnv();
    const h = api(env);
    const plain = await call(h, post("/v1/gate", { adapter: "plain", candidates: ["plain"], cachedOnly: true, allowMetered: true }));
    expect(plain.status).toBe(200);
    expect(existsSync(env.paths.routeHistoryPath)).toBe(false);
    const committed = await call(
      h,
      post("/v1/gate", { adapter: "plain", candidates: ["plain"], cachedOnly: true, allowMetered: true, commit: true }),
    );
    expect(committed.status).toBe(200);
    if (committed.body.allow === true) {
      expect(readFileSync(env.paths.routeHistoryPath, "utf8")).toContain("plain");
    } else {
      expect(existsSync(env.paths.routeHistoryPath)).toBe(false);
    }
  });

  test("empty body is a valid (auto) gate request", async () => {
    const { status, body } = await call(api(newEnv()), post("/v1/gate", { cachedOnly: true }));
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
  });

  test("unknown keys and bad types are 400 without echoing values", async () => {
    const h = api(newEnv());
    const unknown = await call(h, post("/v1/gate", { adapter: "plain", sneaky: "sk-abcdefghijklmnop" }));
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe("invalid_request");
    expect(JSON.stringify(unknown.body)).not.toContain("sk-abcdefghijklmnop");
    const badType = await call(h, post("/v1/gate", { panel: 99 }));
    expect(badType.status).toBe(400);
    expect(String(badType.body.error)).toContain("panel");
  });
});

// ── Decide ──────────────────────────────────────────────────────────────────

describe("POST /v1/decide", () => {
  test("inline text items run in-process without a cwd", async () => {
    const { h, calls } = decideEnv();
    const { status, body } = await call(
      h,
      post("/v1/decide", { questions: QUESTIONS, items: [{ id: "a", parts: [{ type: "text", text: "hello" }] }], provider: "gemini" }),
    );
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.provider).toBe("gemini-decisions");
    expect(arr(body.results)).toHaveLength(1);
    expect(calls).toEqual(["a"]);
  });

  test("dry run makes zero provider calls", async () => {
    const { h, calls } = decideEnv();
    const { status, body } = await call(
      h,
      post("/v1/decide", { questions: QUESTIONS, items: [{ id: "a", parts: [{ type: "text", text: "x" }] }], dryRun: true }),
    );
    expect(status).toBe(200);
    expect(body.dryRun).toBe(true);
    expect(calls).toEqual([]);
  });

  test("requestPath / outputPath / local media paths without cwd → 400 cwd_required, no provider call", async () => {
    const { h, calls } = decideEnv();
    const bodies: Record<string, unknown>[] = [
      { requestPath: "req.json" },
      { questions: QUESTIONS, items: [{ id: "a", parts: [{ type: "text", text: "x" }] }], outputPath: "out.json" },
      { questions: QUESTIONS, items: [{ id: "a", parts: [{ type: "image", path: "img.png" }] }] },
      // Legacy single-object `input` and `state` forms carry paths too.
      { questions: QUESTIONS, items: [{ id: "a", input: { type: "image", path: "/etc/hosts" } }] },
      { questions: QUESTIONS, items: [{ id: "a", state: [{ type: "document", path: "doc.pdf" }] }] },
    ];
    for (const b of bodies) {
      const { status, body } = await call(h, post("/v1/decide", b));
      expect(status).toBe(400);
      expect(body.code).toBe("cwd_required");
    }
    expect(calls).toEqual([]);
  });

  test("a relative cwd is refused (never anchored to the daemon's cwd)", async () => {
    const { h } = decideEnv();
    const { status, body } = await call(h, post("/v1/decide", { requestPath: "req.json", cwd: "relative/dir" }));
    expect(status).toBe(400);
    expect(body.code).toBe("invalid_request");
    expect(String(body.error)).toContain("cwd");
  });

  test("explicit cwd: requestPath resolves inside it, outputPath is written inside it", async () => {
    const { env, h, calls } = decideEnv();
    const work = join(env.dir, "work");
    mkdirSync(work);
    writeFileSync(
      join(work, "req.json"),
      JSON.stringify({ questions: QUESTIONS, items: [{ id: "r1", parts: [{ type: "text", text: "from file" }] }] }),
      "utf8",
    );
    const { status, body } = await call(h, post("/v1/decide", { requestPath: "req.json", outputPath: "out.json", cwd: work }));
    expect(status).toBe(200);
    expect(calls).toEqual(["r1"]);
    expect(existsSync(join(work, "out.json"))).toBe(true);
    expect(String(body.artifactPath)).toContain("out.json");
  });

  test("explicit cwd still contains paths: a requestPath escaping it is refused", async () => {
    const { env, h, calls } = decideEnv();
    const work = join(env.dir, "work");
    mkdirSync(work);
    writeFileSync(join(env.dir, "outside.json"), JSON.stringify({ questions: QUESTIONS, items: [] }), "utf8");
    const { status, body } = await call(h, post("/v1/decide", { requestPath: "../outside.json", cwd: work }));
    expect(status).toBe(400);
    expect(body.code).toBe("invalid_request_path");
    expect(calls).toEqual([]);
  });

  test("strict schema: unknown keys and both-input conflicts are refused", async () => {
    const { env, h } = decideEnv();
    const unknown = await call(h, post("/v1/decide", { questions: QUESTIONS, items: [], allowOutside: true }));
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe("invalid_request");
    const conflict = await call(
      h,
      post("/v1/decide", { questions: QUESTIONS, items: [{ id: "a", parts: "x" }], requestPath: "r.json", cwd: env.dir }),
    );
    expect(conflict.status).toBe(400);
    expect(conflict.body.code).toBe("conflicting_args");
    const missing = await call(h, post("/v1/decide", {}));
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe("missing_request");
  });
});

// ── Dispatch / jobs ─────────────────────────────────────────────────────────

describe("POST /v1/dispatch and /v1/jobs", () => {
  test("dispatch rejects invalid contract and strictMcpConfig before spawning", async () => {
    const env = newEnv();
    const h = api(env);
    for (const extra of [{ contract: "review" }, { contract: null }, { strictMcpConfig: "true" }, { strictMcpConfig: 1 }]) {
      const response = await call(h, post("/v1/dispatch", { adapter: "plain", prompt: "x", cwd: env.dir, ...extra }));
      expect(response.status).toBe(400);
    }
    expect(env.rt.jobStore.list()).toHaveLength(0);
  });

  for (const adapter of ["claude", "codex"]) {
    test(`${adapter} dispatch keeps schema validation independent of review markers`, async () => {
      const env = newEnv();
      const text = 'SDD_JSON_BEGIN\n{"title":"spec"}\nSDD_JSON_END';
      const output = adapter === "claude"
        ? { session_id: "session", is_error: false, result: text }
        : { type: "item.completed", item: { type: "agent_message", text } };
      // Run the real adapter functions, replacing only the vendor executable.
      const modulePath = join(import.meta.dir, "../src/adapters", adapter + ".ts");
      const child = `require("node:fs").writeFileSync("argv.json", JSON.stringify(process.argv.slice(1)));
        process.stdout.write(${JSON.stringify(JSON.stringify(output))});`;
      writeFileSync(join(env.dir, "adapters", adapter + ".ts"), `
        import * as vendor from ${JSON.stringify(modulePath)};
        export const { name, injectContract, parseResult } = vendor;
        export function buildArgs(prompt, opts) {
          return [${JSON.stringify(BUN)}, "-e", ${JSON.stringify(child)}, ...vendor.buildArgs(prompt, opts)];
        }
      `);
      const h = api(env);
      const dispatch = async (extra: Record<string, unknown>) => {
        const response = await call(h, post("/v1/dispatch", {
          adapter, prompt: "write spec", cwd: env.dir, wait: true, outputSchema: { type: "object", required: ["title"] }, ...extra,
        }));
        expect(response.status).toBe(200);
        return rec(response.body.job);
      };
      const argv = () => arr(JSON.parse(readFileSync(join(env.dir, "argv.json"), "utf8")));
      const job = await dispatch({ contract: "none", strictMcpConfig: true });
      expect(job.state).toBe("done");
      expect(rec(job.result).structuredOutput).toEqual({ title: "spec" });
      const args = argv();
      expect(args.at(-1)).toContain("SDD_JSON_BEGIN");
      expect(args.at(-1)).not.toContain("VERDICT:");
      expect(args.at(-1)).not.toContain("## Findings");
      if (adapter === "claude") {
        const i = args.indexOf("--strict-mcp-config");
        expect(args.slice(i, i + 3)).toEqual(["--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}']);
      }
      const invalid = await dispatch({ contract: "none", outputSchema: { type: "object", required: ["missing"] } });
      expect(invalid.state).toBe("failed");
      expect(rec(invalid.result).summary).toContain("outputSchema validation failed");
      for (const defaults of [{}, { contract: "default", strictMcpConfig: false }]) {
        const review = await dispatch(defaults);
        expect(review.state).toBe("failed");
        expect(rec(review.result).summary).toContain("missing the required contract");
        expect(argv().at(-1)).toContain("VERDICT:");
        expect(argv()).not.toContain("--strict-mcp-config");
      }
    });
  }

  test("capability params are advertised, validated and kept nested", async () => {
    const env = newEnv();
    const schema = { required: ["cwd"], properties: { cwd: { type: "string" } } };
    writeFileSync(join(env.dir, "adapters", "paid.ts"),
      PLAIN_ADAPTER("paid").replace("buildArgs(prompt)", "buildArgs(prompt, opts)")
        .replace('"VERDICT: ok " + prompt', "opts.params.cwd") +
      `export const paramSchema = ${JSON.stringify(schema)};`);
    const h = api(env);
    const args = { adapter: "paid", prompt: "hi", cwd: env.dir };
    for (const extra of [
      { adapter: "plain", params: {} },
      {},
      { params: [] },
      { params: { ["__proto__"]: 1, cwd: "x" } },
      { params: { cwd: false } },
    ]) {
      const response = await call(h, post("/v1/dispatch", { ...args, ...extra }));
      expect(response.status).toBe(400);
      expect(response.body.code).toBe("invalid_params");
    }
    expect(env.rt.jobStore.list()).toHaveLength(0);
    const listed = await call(h, get("/v1/adapters"));
    expect(arr(listed.body.adapters)).toContainEqual(expect.objectContaining({
      name: "paid", capabilities: [{ kind: "default", modalities: {}, paramSchema: schema }],
    }));
    const result = await call(h, post("/v1/dispatch", { ...args, params: { cwd: "nested" }, wait: true }));
    expect(result.status).toBe(200);
    expect(env.rt.jobStore.get(String(result.body.jobId))?.result?.summary).toBe("nested");
  });

  test("configured budgets block probes, ensembles, routing and daemon execution before spawn", async () => {
    const env = newEnv();
    const limits = { dailyUsd: 0, monthlyUsd: 2, allowUnpricedModels: true };
    writeFileSync(env.paths.budgetPath, JSON.stringify({ plain: limits, plain2: limits }));
    const args = { adapter: "plain", prompt: "hello", cwd: env.dir };
    expect((await runGate(env.rt, { adapter: "plain", cachedOnly: true, allowMetered: true })).allow).toBe(false);
    await expect(createRuntimeExecutor(env.rt).executeHarness(args)).rejects.toMatchObject({ code: "budget_refused" });
    expect((await createCheckTool(env.rt).handler(args)).isError).toBe(true);
    const panel = await createEnsembleTool(env.rt).handler({ adapters: ["plain", "plain2"], prompt: "hello" });
    expect(panel.isError).toBe(true);
    expect(env.rt.jobStore.list()).toHaveLength(0);
  });

  test("paid previews return a budget without starting a job or consuming the cap", async () => {
    const env = newEnv();
    const h = api(env);
    writeFileSync(join(env.rt.adaptersDir, "paid.ts"), PLAIN_ADAPTER("paid") +
      "export const estimateCost = () => ({costUsd: 1});");
    writeFileSync(env.paths.budgetPath, JSON.stringify({ paid: { dailyUsd: 1, monthlyUsd: 1 } }));
    const args = { adapter: "paid", prompt: "hi", cwd: env.dir };
    const preview = await call(h, post("/v1/dispatch", { ...args, dryRun: true }));
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ dryRun: true, estimateUsd: 1, budget: { allowed: true } });
    expect(preview.body.jobId).toBeUndefined();
    expect((await call(h, post("/v1/dispatch", { ...args, dryRun: true, wait: true }))).status).toBe(400);
    const refused = await call(h, post("/v1/dispatch", { ...args, maxCostUsd: 0.5 }));
    expect(refused.body.code).toBe("budget_refused");
    expect(env.rt.jobStore.list()).toHaveLength(0);
    expect((await call(h, post("/v1/dispatch", { ...args, wait: true }))).status).toBe(200);
    const exhausted = await call(h, post("/v1/dispatch", { ...args, dryRun: true }));
    expect(exhausted.body).toMatchObject({ budget: { allowed: false } });
  });

  test("async dispatch → 202 with jobId; wait: true → 200 with the terminal job", async () => {
    const env = newEnv();
    const h = api(env);
    const started = await call(h, post("/v1/dispatch", { adapter: "plain", prompt: "hi", cwd: env.dir }));
    expect(started.status).toBe(202);
    expect(started.body.ok).toBe(true);
    expect(typeof started.body.jobId).toBe("string");
    await env.rt.jobStore.wait([String(started.body.jobId)], 10_000);

    const sync = await call(h, post("/v1/dispatch", { adapter: "plain", prompt: "sync", cwd: env.dir, wait: true, waitTimeoutMs: 20_000 }));
    expect(sync.status).toBe(200);
    expect(sync.body.completed).toBe(true);
    const job = rec(sync.body.job);
    expect(job.state).toBe("done");
    expect(job.adapter).toBe("plain");
    expect(rec(job.result).summary).toBe("VERDICT: ok sync");
  });

  test("wait: true that times out → 202 completed:false with the running job", async () => {
    const env = newEnv();
    const h = api(env);
    const r = await call(h, post("/v1/dispatch", { adapter: "slow", prompt: "x", cwd: env.dir, wait: true, waitTimeoutMs: 50 }));
    expect(r.status).toBe(202);
    expect(r.body.completed).toBe(false);
    expect(rec(r.body.job).state).toBe("running");
    expect(rec(r.body.job).result).toBeUndefined();
    const cancel = await call(h, post(`/v1/jobs/${String(r.body.jobId)}/cancel`));
    expect(cancel.status).toBe(200);
    expect(cancel.body.cancelled).toBe(true);
  });

  test("dispatch validation: waitTimeoutMs needs wait, unknown keys, missing prompt, unknown adapter", async () => {
    const env = newEnv();
    const h = api(env);
    const noWait = await call(h, post("/v1/dispatch", { cwd: process.cwd(), adapter: "plain", prompt: "x", waitTimeoutMs: 10 }));
    expect(noWait.status).toBe(400);
    expect(String(noWait.body.error)).toContain("waitTimeoutMs");
    const extra = await call(h, post("/v1/dispatch", { cwd: process.cwd(), adapter: "plain", prompt: "x", shell: true }));
    expect(extra.status).toBe(400);
    const noPrompt = await call(h, post("/v1/dispatch", { cwd: process.cwd(), adapter: "plain" }));
    expect(noPrompt.status).toBe(400);
    const unknown = await call(h, post("/v1/dispatch", { cwd: process.cwd(), adapter: "ghost", prompt: "x" }));
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe("unknown_adapter");
    expect(env.rt.jobStore.list()).toHaveLength(0);
  });

  test("jobs list / get / wait / cancel", async () => {
    const env = newEnv();
    const h = api(env);
    const started = await call(h, post("/v1/dispatch", { adapter: "plain", prompt: "j", cwd: env.dir }));
    const jobId = String(started.body.jobId);

    const waited = await call(h, post(`/v1/jobs/${jobId}/wait`, { timeoutMs: 20_000 }));
    expect(waited.status).toBe(200);
    expect(waited.body.done).toEqual([jobId]);
    expect(rec(waited.body.job).state).toBe("done");

    const one = await call(h, get(`/v1/jobs/${jobId}`));
    expect(one.status).toBe(200);
    expect(rec(one.body.job)).toMatchObject({ jobId, adapter: "plain", state: "done" });
    expect(rec(rec(one.body.job).result).raw).toBe("VERDICT: ok j");

    const all = await call(h, get("/v1/jobs"));
    expect(all.status).toBe(200);
    expect(arr(all.body.jobs).map((j) => rec(j).jobId)).toEqual([jobId]);
    const running = await call(h, get("/v1/jobs?state=running"));
    expect(arr(running.body.jobs)).toHaveLength(0);

    const cancelDone = await call(h, post(`/v1/jobs/${jobId}/cancel`));
    expect(cancelDone.status).toBe(200);
    expect(cancelDone.body.cancelled).toBe(false);
  });

  test("unknown job ids are 404 on get / wait / cancel", async () => {
    const h = api(newEnv());
    for (const req of [get("/v1/jobs/nope"), post("/v1/jobs/nope/wait", {}), post("/v1/jobs/nope/cancel")]) {
      const { status, body } = await call(h, req);
      expect(status).toBe(404);
      expect(body.code).toBe("unknown_job");
    }
  });

  test("jobs query validation", async () => {
    const h = api(newEnv());
    expect((await call(h, get("/v1/jobs?state=bogus"))).status).toBe(400);
    expect((await call(h, get("/v1/jobs?limit=3"))).status).toBe(400);
    expect((await call(h, get("/v1/jobs?state=done&state=failed"))).status).toBe(400);
    expect((await call(h, post("/v1/jobs/x/wait", { timeoutMs: -1 }))).status).toBe(400);
    expect((await call(h, post("/v1/jobs/x/cancel", { force: true }))).status).toBe(400);
  });
});

// ── Ensemble ────────────────────────────────────────────────────────────────

describe("POST /v1/ensemble", () => {
  test("delegates to the ensemble tool", async () => {
    const env = newEnv();
    const { status, body } = await call(
      api(env),
      post("/v1/ensemble", { adapters: ["plain", "plain2"], prompt: "review", cwd: env.dir, timeoutMs: 20_000 }),
    );
    expect(status).toBe(200);
    const results = arr(body.results).map(rec);
    expect(results.map((r) => r.adapter).sort()).toEqual(["plain", "plain2"]);
    expect(results.every((r) => typeof r.verdict === "string" && r.verdict.startsWith("ok ") && String(r.summary).includes("review"))).toBe(true);
  });

  test("validation errors are 400", async () => {
    const h = api(newEnv());
    const one = await call(h, post("/v1/ensemble", { cwd: process.cwd(), adapters: ["plain"], prompt: "x" }));
    expect(one.status).toBe(400);
    const none = await call(h, post("/v1/ensemble", { cwd: process.cwd(), prompt: "x" }));
    expect(none.status).toBe(400);
    expect(none.body.code).toBe("ensemble_invalid_input");
  });
});

// ── Sessions / workflows ────────────────────────────────────────────────────

describe("sessions and workflows", () => {
  const daemonRequests = (): Request[] => [
    post("/v1/sessions/s1/turn", { prompt: "hi" }),
    get("/v1/sessions/s1"),
    new Request(`${BASE}/v1/sessions/s1`, { method: "DELETE" }),
  ];

  test("daemon not configured → 503 on every session route", async () => {
    const h = api(newEnv());
    for (const req of daemonRequests()) {
      const { status, body } = await call(h, req);
      expect(status).toBe(503);
      expect(body.code).toBe("daemon_not_configured");
      expect(body.ok).toBe(false);
    }
  });

  test("forwards to the injected daemon client", async () => {
    const calls = newDaemonCalls();
    const h = api(newEnv(), { daemon: fakeDaemon(calls) });

    const turn = await call(h, post("/v1/sessions/s1/turn", { prompt: "hi", adapter: "plain", onQuota: "fallback", fallback: ["plain2"] }));
    expect(turn.status).toBe(200);
    expect(turn.body).toMatchObject({ ok: true, mode: "durable", sessionId: "s1" });
    expect(calls.turns).toEqual([{ sessionId: "s1", req: { prompt: "hi", adapter: "plain", onQuota: "fallback", fallback: ["plain2"] } }]);

    const state = await call(h, get("/v1/sessions/s1"));
    expect(state.status).toBe(200);
    expect(rec(state.body.state).currentAdapter).toBe("plain");

    const missing = await call(h, get("/v1/sessions/missing"));
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("unknown_session");

    const closed = await call(h, new Request(`${BASE}/v1/sessions/s1`, { method: "DELETE" }));
    expect(closed.status).toBe(200);
    expect(closed.body).toEqual({ ok: true, sessionId: "s1", closed: true });
    expect(calls.closes).toEqual(["s1"]);

  });

  test("validation happens before any daemon call", async () => {
    const calls = newDaemonCalls();
    const h = api(newEnv(), { daemon: fakeDaemon(calls) });
    expect((await call(h, post("/v1/sessions/s1/turn", {}))).status).toBe(400);
    expect((await call(h, post("/v1/sessions/s1/turn", { prompt: "x", sessionId: "other" }))).status).toBe(400);
    expect(calls.turns.length).toBe(0);
  });

  test("session store failure returns 503 without echoing upstream text", async () => {
    const env = newEnv();
    const unreachable = api(env, { daemon: fakeDaemon(newDaemonCalls(), () => new TypeError("fetch failed: ECONNREFUSED 127.0.0.1:8080")) });
    for (const req of daemonRequests()) {
      const { status, body } = await call(unreachable, req);
      expect(status).toBe(503);
      expect(body.code).toBe("daemon_unavailable");
      expect(JSON.stringify(body)).not.toContain("ECONNREFUSED");
    }

  });
});

// ── Body handling ───────────────────────────────────────────────────────────

describe("request bodies", () => {
  test("default max body is 4 MiB", () => {
    expect(DEFAULT_MAX_BODY_BYTES).toBe(4 * 1024 * 1024);
  });

  test("declared Content-Length over the cap → 413 before reading", async () => {
    const h = api(newEnv(), { maxBodyBytes: 64 });
    const req = new Request(`${BASE}/v1/gate`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "100000" },
      body: "{}",
    });
    const { status, body } = await call(h, req);
    expect(status).toBe(413);
    expect(body.code).toBe("payload_too_large");
  });

  test("streamed body without Content-Length that crosses the cap → 413", async () => {
    const h = api(newEnv(), { maxBodyBytes: 1024 });
    let pulled = 0;
    const chunk = new TextEncoder().encode(`"${"x".repeat(510)}",`);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"a":['));
      },
      pull(controller) {
        pulled++;
        if (pulled > 1000) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
    });
    const req = new Request(`${BASE}/v1/gate`, { method: "POST", headers: { "content-type": "application/json" }, body: stream });
    expect(req.headers.get("content-length")).toBeNull();
    const { status, body } = await call(h, req);
    expect(status).toBe(413);
    expect(body.code).toBe("payload_too_large");
    expect(pulled).toBeLessThan(10);
  });

  test("a body exactly at the cap is accepted", async () => {
    const payload = JSON.stringify({ cachedOnly: true });
    const h = api(newEnv(), { maxBodyBytes: payload.length });
    const { status } = await call(h, post("/v1/gate", { cachedOnly: true }));
    expect(status).toBe(200);
  });

  test("invalid JSON, non-object JSON, bad UTF-8, wrong content type", async () => {
    const h = api(newEnv());
    const raw = (body: string | Uint8Array, contentType = "application/json") =>
      new Request(`${BASE}/v1/gate`, { method: "POST", headers: { "content-type": contentType }, body });
    for (const b of ["{not json", "[1,2]", "null", "42", '"str"']) {
      const { status, body } = await call(h, raw(b));
      expect(status).toBe(400);
      expect(body.code).toBe("invalid_json");
    }
    const badUtf8 = await call(h, raw(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d])));
    expect(badUtf8.status).toBe(400);
    expect(badUtf8.body.code).toBe("invalid_json");
    const textPlain = await call(h, raw("{}", "text/plain"));
    expect(textPlain.status).toBe(415);
    expect(textPlain.body.code).toBe("unsupported_media_type");
    const malformedLength = await call(
      h,
      new Request(`${BASE}/v1/gate`, { method: "POST", headers: { "content-type": "application/json", "content-length": "abc" }, body: "{}" }),
    );
    expect(malformedLength.status).toBe(400);
  });

  test("a non-JSON Content-Type is refused before the body is buffered", async () => {
    const h = api(newEnv());
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 1000) controller.close();
        else controller.enqueue(new Uint8Array(1024));
      },
    });
    const req = new Request(`${BASE}/v1/gate`, { method: "POST", headers: { "content-type": "text/plain" }, body: stream });
    const { status, body } = await call(h, req);
    expect(status).toBe(415);
    expect(body.code).toBe("unsupported_media_type");
    // The stream's first pull may be primed by the runtime, but the handler reads nothing.
    expect(pulled).toBeLessThanOrEqual(1);
  });

  test("a body with no Content-Type header is refused (415)", async () => {
    const h = api(newEnv());
    const req = new Request(`${BASE}/v1/gate`, { method: "POST", body: new Blob(["{}"]) });
    req.headers.delete("content-type");
    const { status, body } = await call(h, req);
    expect(status).toBe(415);
    expect(body.code).toBe("unsupported_media_type");
  });

  test("rejects a non-positive maxBodyBytes at construction", () => {
    const env = newEnv();
    expect(() => createHttpApiHandler({ runtime: env.rt, maxBodyBytes: 0 })).toThrow(RangeError);
  });
});

// ── Paths and methods ───────────────────────────────────────────────────────

describe("path segments and methods", () => {
  test("malformed or unsafe path parameters → 400 invalid_path", async () => {
    const h = api(newEnv());
    const long = "a".repeat(257);
    for (const seg of ["a%2Fb", "a%00b", "%E0%A4%A", "%", "a%5Cb", "-flag", "a%20b", ".hidden", long]) {
      const { status, body } = await call(h, get(`/v1/jobs/${seg}`));
      expect(status).toBe(400);
      expect(body.code).toBe("invalid_path");
    }
    // URL parsing folds dot segments (also percent-encoded ones) before routing: never an id.
    for (const seg of ["%2E%2E", "..", "."]) {
      const { status, body } = await call(h, get(`/v1/jobs/${seg}`));
      expect(status).toBe(404);
      expect(body.code).toBe("not_found");
    }
  });

  test("valid percent-encoded parameters decode", async () => {
    const calls = newDaemonCalls();
    const h = api(newEnv(), { daemon: fakeDaemon(calls) });
    const { status } = await call(h, get("/v1/sessions/sess%3A1"));
    expect(status).toBe(200);
    expect(calls.states).toEqual(["sess:1"]);
  });

  test("wrong method → 405 with Allow header", async () => {
    const h = api(newEnv());
    const cases: Array<[Request, string]> = [
      [get("/v1/gate"), "POST"],
      [post("/v1/health", {}), "GET"],
      [new Request(`${BASE}/v1/sessions/s1`, { method: "PUT" }), "GET, DELETE"],
      [new Request(`${BASE}/v1/jobs`, { method: "PATCH" }), "GET"],
      [new Request(`${BASE}/v1/jobs/x`, { method: "DELETE" }), "GET"],
    ];
    for (const [req, allow] of cases) {
      const { status, body, res } = await call(h, req);
      expect(status).toBe(405);
      expect(body.code).toBe("method_not_allowed");
      expect(res.headers.get("allow")).toBe(allow);
    }
  });
});

// ── Sanitization ────────────────────────────────────────────────────────────

describe("error sanitization", () => {
  test("unexpected exceptions become a fixed internal_error with no stack or secrets", async () => {
    const h = api(newEnv(), {
      binaryPresent: () => {
        throw new Error("exploded with OPENAI_API_KEY=sk-live-abcdefghijklmnop");
      },
    });
    const { status, body } = await call(h, get("/v1/adapters"));
    expect(status).toBe(500);
    expect(body).toEqual({ ok: false, code: "internal_error", error: "internal error" });
  });

  test("sanitizeErrorText redacts credential shapes, drops stack frames, bounds length", () => {
    const out = sanitizeErrorText(
      "failed: Authorization: Bearer abcdefghijklmnopqrstuvwxyz key sk-proj-1234567890abcdef\n" +
        "    at doThing (/src/x.ts:1:2)\napi_key=hunter2hunter2 AIzaSyA12345678901234567890123",
    );
    expect(out).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(out).not.toContain("sk-proj-1234567890abcdef");
    expect(out).not.toContain("hunter2hunter2");
    expect(out).not.toContain("AIzaSyA12345678901234567890123");
    expect(out).not.toContain("at doThing");
    expect(out).toContain("Bearer [redacted]");
    expect(out).toContain("api_key=[redacted]");
    expect(sanitizeErrorText("x".repeat(5000)).length).toBeLessThanOrEqual(1025);
  });

  test("nested error details (results[].error) never leak a secret or stack frame", async () => {
    const env = newEnv();
    writeFileSync(env.paths.budgetPath, JSON.stringify({ gemini: { dailyUsd: 5, monthlyUsd: 50 } }), "utf8");
    const secret = "sk-live-NESTEDsecret1234567890";
    const failing: DecisionProvider = {
      ...fakeProvider([]),
      async evaluateItem(input) {
        return {
          id: input.item.id,
          ok: false,
          error: `provider said: Authorization: Bearer ${secret} api_key=${secret}\n    at callProvider (/src/providers/x.ts:9:9)`,
          errorCode: "bad_response",
        };
      },
    };
    const h = api(env, {
      decide: { providers: [failing], ledgerPath: env.paths.ledgerPath, budgetPath: env.paths.budgetPath, cooldownPath: env.paths.cooldownPath },
    });
    const { status, body, res } = await call(
      h,
      post("/v1/decide", { questions: QUESTIONS, items: [{ id: "a", parts: [{ type: "text", text: "x" }] }], provider: "gemini" }),
    );
    expect(status).toBeGreaterThanOrEqual(400);
    expect(body.ok).toBe(false);
    expect(body.details).toBeDefined();
    const serialized = JSON.stringify(body);
    expect(serialized).toContain("[redacted]");
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("NESTEDsecret");
    expect(serialized).not.toContain("at callProvider");
    expect(res.status).toBe(status);
  });

  test("sanitizeDetails walks nested strings, array elements and object keys", () => {
    const secret = "sk-proj-abcdefghijklmnop";
    const out = sanitizeDetails({
      dispatchErrors: [{ adapter: "x", error: `boom ${secret}\n    at f (/a.ts:1:1)` }],
      skipped: [[`token=${secret}`]],
      [`key ${secret}`]: { outputError: `Bearer ${secret}` },
      count: 3,
      flag: true,
      none: null,
    });
    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("at f (");
    expect(serialized).toContain('"count":3');
    expect(serialized).toContain('"flag":true');
    expect(serialized).toContain('"none":null');
  });

  test("every error body has exactly ok/code/error (+ optional details)", async () => {
    const h = api(newEnv());
    const responses = [
      await call(h, get("/v1/nope")),
      await call(h, get("/v1/gate")),
      await call(h, post("/v1/gate", { bad: 1 })),
      await call(h, get("/v1/jobs/a%2Fb")),
      await call(h, post("/v1/dispatch", { cwd: process.cwd(), adapter: "ghost", prompt: "x" })),
    ];
    for (const { body } of responses) {
      expect(body.ok).toBe(false);
      expect(typeof body.code).toBe("string");
      expect(typeof body.error).toBe("string");
      for (const key of Object.keys(body)) expect(["ok", "code", "error", "details"]).toContain(key);
    }
  });
});

test("dispatch and ensemble require explicit absolute cwd; dispatch forwards depth and retry keys", async () => {
  const env = newEnv();
  const h = api(env);
  const args = { adapter: "plain", prompt: "hello", cwd: env.dir, idempotencyKey: "retry" };
  for (const cwd of [undefined, ".", "relative"]) {
    expect((await call(h, post("/v1/dispatch", { adapter: "plain", prompt: "x", cwd }))).status).toBe(400);
    expect((await call(h, post("/v1/ensemble", { adapters: ["plain", "plain2"], prompt: "x", cwd }))).status).toBe(400);
  }
  for (const extra of [{ callerDepth: -1 }, { callerDepth: 0.5 }, { idempotencyKey: "" }]) {
    expect((await call(h, post("/v1/dispatch", { ...args, ...extra }))).status).toBe(400);
  }
  const deep = await call(h, post("/v1/dispatch", { ...args, callerDepth: 9999 }));
  expect(String(deep.body.error)).toContain("depth limit");
  expect(env.rt.jobStore.list()).toHaveLength(0);
  const first = await call(h, post("/v1/dispatch", args));
  expect(first.status).toBe(202);
  expect((await call(h, post("/v1/dispatch", args))).body.jobId).toBe(first.body.jobId);
  const conflict = await call(h, post("/v1/dispatch", { ...args, prompt: "different" }));
  expect(conflict.status).toBe(409);
  expect(conflict.body.code).toBe("idempotency_conflict");
  expect(env.rt.jobStore.list()).toHaveLength(1);
});

test("batch wait validates, classifies any/all and both waits detach on abort", async () => {
  const env = newEnv();
  const h = api(env);
  const path = "/v1/jobs/wait";
  for (const args of [{}, { jobIds: [] }, { jobIds: ["x"], mode: "none" }, { jobIds: ["x"], timeoutMs: 600001 }]) {
    expect((await call(h, post(path, args))).status).toBe(400);
  }
  const start = async (adapter: string, wait: boolean) =>
    String((await call(h, post("/v1/dispatch", { adapter, cwd: env.dir, prompt: "test", wait }))).body.jobId);
  const fast = await start("plain", true);
  const slow = await start("slow", false);
  const jobIds = [slow, fast, "missing"];
  const any = await call(h, post(path, { jobIds, mode: "any" }));
  expect(any.body).toMatchObject({ done: [fast], stillRunning: [slow], unknown: ["missing"] });
  expect(arr(any.body.results)).toHaveLength(1);
  expect((await call(h, post(path, { jobIds, timeoutMs: 5 }))).body.stillRunning).toEqual([slow]);
  for (const request of [post(path, { jobIds }), post(`/v1/jobs/${slow}/wait`, {})]) {
    const abort = new AbortController();
    const req = new Request(request, { signal: abort.signal });
    let disabled = false;
    const response = await h.handle(req, { timeout(r, seconds) {
      disabled = r === req && seconds === 0;
      setTimeout(() => abort.abort(), 10);
    } });
    expect(disabled).toBe(true);
    expect(response?.status).toBe(499);
    expect(env.rt.jobStore.get(slow)?.state).toBe("running");
  }
});

async function readUntil(reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "read">, match: string) {
  let text = "";
  while (!text.includes(match)) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error("unexpected end of SSE");
    text += new TextDecoder().decode(chunk.value);
  }
  return text;
}

test("SSE filters replay, excludes secrets, keeps alive and releases slots on cancel and abort", async () => {
  const env = newEnv();
  const h = api(env, { maxSseSubscribers: 1, sseKeepaliveMs: 10 });
  const canary = "sk-secretCanary123456";
  const run = async () => (await call(h, post("/v1/dispatch", {
    adapter: "plain", cwd: env.dir, prompt: canary, wait: true,
  }))).body.jobId;
  const other = await run();
  const id = await run();
  for (const query of ["afterSeq=-1", "afterSeq=1.2", "jobIds=a,,b", "extra=1", "afterSeq=0&afterSeq=1"]) {
    expect((await call(h, get("/v1/events?" + query))).status).toBe(400);
  }
  const res = await h.handle(get(`/v1/events?afterSeq=0&jobIds=x,${id}`));
  expect(res?.headers.get("content-type")).toContain("text/event-stream");
  const reader = res?.body?.getReader();
  if (!reader) throw new Error("no stream");
  const text = await readUntil(reader, ": keepalive\n\n");
  expect(text).toContain("event: job.started");
  expect(text).toContain("event: job.completed");
  expect(text).toContain(String(id));
  expect(text).not.toContain(String(other));
  expect(text).not.toContain(canary);
  expect(text).not.toContain("summary");
  expect((await call(h, get("/v1/events"))).status).toBe(429);
  await reader.cancel();
  const abort = new AbortController();
  const live = await h.handle(new Request(BASE + "/v1/events?afterSeq=3", { signal: abort.signal }));
  const stream = live?.body?.getReader();
  if (!stream) throw new Error("no stream");
  expect(await readUntil(stream, "job.completed")).not.toContain("job.started");
  abort.abort();
  const next = await h.handle(get("/v1/events"));
  expect(next?.status).toBe(200);
  await next?.body?.cancel();
});

test("SSE signals reconciliation on replay loss or instance change", async () => {
  const env = newEnv(1);
  const h = api(env);
  await call(h, post("/v1/dispatch", { adapter: "plain", cwd: env.dir, prompt: "test", wait: true }));
  for (const query of ["afterSeq=0", "afterSeq=1&instanceId=old"]) {
    const reader = (await h.handle(get("/v1/events?" + query)))?.body?.getReader();
    if (!reader) throw new Error("no stream");
    expect(await readUntil(reader, "event: reconcile")).toContain(env.rt.jobStore.instanceId);
    await reader.cancel();
  }
});

test("SSE refuses a 33rd subscriber by default and disables idle timeout per stream", async () => {
  const h = api(newEnv());
  const streams: Response[] = [];
  try {
    for (let i = 0; i < 32; i++) {
      const req = get("/v1/events");
      let disabled = false;
      const res = await h.handle(req, { timeout(r, seconds) { disabled = r === req && seconds === 0; } });
      if (!res) throw new Error("missing stream");
      streams.push(res);
      expect(res.status).toBe(200);
      expect(disabled).toBe(true);
    }
    expect((await call(h, get("/v1/events"))).status).toBe(429);
  } finally {
    await Promise.all(streams.map(res => res.body?.cancel()));
  }
});

test("SSE never passes through free text in a malformed adapter error code", async () => {
  const env = newEnv();
  writeFileSync(join(env.rt.adaptersDir, "broken.ts"), PLAIN_ADAPTER("broken")
    .replace('exitCode === 0 ? "done" : "failed"', '"failed", errorCode: stdout'));
  const h = api(env);
  const prompt = "sk-invalidCodeCanary";
  const result = await call(h, post("/v1/dispatch", { adapter: "broken", prompt, cwd: env.dir, wait: true }));
  expect(JSON.stringify(result.body.job)).toContain(prompt);
  const reader = (await h.handle(get("/v1/events?afterSeq=0")))?.body?.getReader();
  if (!reader) throw new Error("missing stream");
  try {
    const data = await readUntil(reader, "job.completed");
    expect(data).not.toContain(prompt);
    expect(data).toContain('"errorCode":"unknown"');
  } finally {
    await reader.cancel();
  }
});

test("overview returns daemon job metadata without prompt, result or working directory", async () => {
  const env = newEnv();
  const h = api(env);
  const job = await call(h, post("/v1/dispatch", {
    adapter: "plain", prompt: "private-prompt", cwd: env.dir, wait: true,
  }));
  expect(job.body.jobId).toBeString();
  const { status, body } = await call(h, get("/v1/overview"));
  expect(status).toBe(200);
  expect(body).toMatchObject({
    ok: true, version: "9.9.9-test", instanceId: env.rt.jobStore.instanceId,
    jobs: { total: 1, running: 0, recent: [{ jobId: job.body.jobId, adapter: "plain" }] },
    plugins: { loaded: 0, skipped: 0 }, spend: { ledgerAvailable: true },
  });
  expect(arr(body.pools).length).toBeGreaterThan(0);
  expect(body.profiles).toBeNumber();
  expect(JSON.stringify(body)).not.toContain("private-prompt");
  expect(JSON.stringify(body)).not.toContain(env.dir);
});

test("plugins reports daemon bundles and skips without exposing free-form metadata", async () => {
  const env = newEnv();
  const good = join(env.dir, "good");
  const bad = join(env.dir, "bad");
  mkdirSync(good);
  mkdirSync(bad);
  writeFileSync(join(good, "adapter.ts"), PLAIN_ADAPTER("extra") + `
    export const capabilities = {
      default: { injectContract, buildArgs, parseResult },
      "private-value in arbitrary text": { injectContract, buildArgs, parseResult },
    };
  `);
  writeFileSync(join(good, "sdd-plugin.json"), JSON.stringify({
    name: "demo", version: "1.2.3", adapters: ["adapter.ts"], envAllowlist: ["TOKEN=private-value"],
    preflight: [{ name: "tool", binary: "tool", installHint: "private-value", versionArgs: ["private-value"] }],
  }));
  writeFileSync(join(bad, "sdd-plugin.json"), JSON.stringify({ name: "bad", adapters: ["private-value.ts"] }));
  env.rt.pluginDirs = [good, bad];
  const h = api(env);
  const { status, body } = await call(h, get("/v1/plugins"));
  expect(status).toBe(200);
  expect(body).toMatchObject({
    ok: true, dirs: [good, bad], skipped: [{ dir: bad }],
    plugins: [{ name: "demo", version: "1.2.3", dir: good, adapters: [{ name: "extra", kinds: ["default", "unknown"] }] }],
  });
  expect(JSON.stringify(body)).not.toContain("private-value");
  expect((await call(h, get("/v1/overview"))).body.plugins).toEqual({ loaded: 1, skipped: 1 });
});

for (const path of ["/v1/overview", "/v1/plugins"]) {
  test(path + " accepts only GET without parameters", async () => {
    const h = api(newEnv());
    expect((await call(h, get(path + "?refresh=true"))).status).toBe(400);
    expect((await call(h, post(path, {}))).status).toBe(405);
  });
}

test("dispatch cap and settled replay metadata cross the job API but stay out of SSE", async () => {
  const env = newEnv();
  const h = api(env);
  const path = join(realpathSync(env.dir), "private-artifact");
  writeFileSync(path, "cached");
  const artifactDigests = { [path]: "sha256:" + createHash("sha256").update("cached").digest("hex") };
  const replay = { cacheHit: true, artifacts: [path], artifactDigests };
  writeFileSync(join(env.rt.adaptersDir, "paid.ts"), PLAIN_ADAPTER("paid").replace("artifacts: []", `...${JSON.stringify(replay)}`) +
    "export const estimateCost = () => ({costUsd: 1});");
  writeFileSync(env.paths.budgetPath, JSON.stringify({ paid: { dailyUsd: 2, monthlyUsd: 2 } }));
  const exec = createRuntimeExecutor(env.rt);
  const args = { adapter: "paid", prompt: "secret-replay-prompt", cwd: env.dir };
  await expect(exec.executeHarness({ ...args, maxCostUsd: 0.5 })).rejects.toMatchObject({ code: "budget_refused" });
  const out = await exec.executeHarness({ ...args, maxCostUsd: 1 });
  expect(out).toMatchObject({ ...replay, usage: { costUsd: 1, unknownCalls: 1 } });
  const client = createSddHttpClient({ fetch: async (url, init) => {
    const res = await h.handle(new Request(url, init));
    if (!res) throw new Error("unmatched route");
    return res;
  } });
  const expected = { result: replay, usage: out.usage };
  expect((await client.getJob(out.jobId)).job).toMatchObject(expected);
  const jobBackend = new DaemonJobBackend(client);
  expect(await jobBackend.get(out.jobId)).toMatchObject(expected);
  const result = await createResultTool({ ...env.rt, jobBackend }).handler({ jobId: out.jobId });
  expect(result.structuredContent).toMatchObject({ ...replay, usage: out.usage });
  const reader = (await h.handle(get("/v1/events?afterSeq=0")))?.body?.getReader();
  if (!reader) throw new Error("no stream");
  const events = await readUntil(reader, "event: job.completed");
  await reader.cancel();
  for (const secret of [path, args.prompt, "artifactDigests", artifactDigests[path]!, "sha256:"]) {
    expect(events).not.toContain(secret);
  }
});

test("accounts routes expose only metadata and validate switches", async () => {
  const env = newEnv();
  env.rt.accountsConfigPath = join(freshDir("accounts-"),"accounts.json");
  writeFileSync(env.rt.accountsConfigPath, JSON.stringify({version:1,active:{},accounts:{plain:{work:{kind:"env_file",envFile:"/SECRET"}}}}));
  const h = api(env);
  const list = await call(h,get("/v1/accounts"));
  expect(list.body.accounts).toEqual({plain:{work:{kind:"env_file"}}});
  expect(JSON.stringify(list.body)).not.toContain("SECRET");
  expect((await call(h,post("/v1/accounts/plain/use",{account:"missing"}))).status).toBe(400);
  const used = await call(h,post("/v1/accounts/plain/use",{account:"work"}));
  expect(used.body.active).toEqual({plain:"work"});
  expect(JSON.stringify(used.body)).not.toContain("SECRET");
  const calls = newDaemonCalls();
  await call(api(env,{daemon:fakeDaemon(calls)}),post("/v1/sessions/s/turns",{prompt:"hi",account:"work"}));
  expect(calls.turns[0]?.req.account).toBe("work");
});

test("accounts and overview expose additive capacity metadata only", async () => {
  const env = newEnv();
  env.rt.accountsConfigPath = join(freshDir("accounts-meta-"), "accounts.json");
  writeFileSync(env.rt.accountsConfigPath, JSON.stringify({ version: 1, active: { plain: "work" }, accounts: { plain: {
    work: { kind: "env_file", envFile: "/SECRET/.env", label: "me@example.org", planTier: "pro", capacity: { weekly: 5 },
      priority: 1, explicitOnly: false, reservePct: 20 },
  } } }));
  const h = api(env);
  const list = await call(h, get("/v1/accounts"));
  expect(list.status).toBe(200);
  expect(list.body.accounts).toEqual({ plain: { work: {
    kind: "env_file", planTier: "pro", capacity: { weekly: 5 }, priority: 1, explicitOnly: false, reservePct: 20,
  } } });
  const overview = await call(h, get("/v1/overview"));
  expect(overview.status).toBe(200);
  expect(Array.isArray(overview.body.poolTotals)).toBe(true);
  for (const pool of arr(overview.body.pools)) {
    expect(pool).toHaveProperty("planTier");
    expect(pool).toHaveProperty("capacitySummary");
    expect(pool).toHaveProperty("resetsAt");
  }
  for (const body of [list.body, overview.body]) {
    const text = JSON.stringify(body);
    for (const leak of ["SECRET", "me@example.org", env.dir]) expect(text).not.toContain(leak);
  }
});

test("retired HTTP routes always report unsupported", async () => {
  for (const daemon of [undefined, fakeDaemon(newDaemonCalls())]) {
    const h = api(newEnv(), { daemon });
    for (const req of [post("/v1/workflows/r/start", {}), get("/v1/workflows/r"), post("/v1/workflows/r/signal", { name: "go" })]) {
      expect(await call(h, req)).toMatchObject({ status: 501, body: { code: "unsupported" } });
    }
  }
});

// ── Stateless Streamable HTTP /mcp across daemon restarts ───────────────────

describe("stateless Streamable HTTP /mcp", () => {
  test("initialize, tools/list, and tools/call succeed across daemon restarts on the same port without stale Mcp-Session-Id", async () => {
    const token = "sdd-test-bearer-token-9f8e7d";
    const env1 = newEnv();
    const worker1 = await startStandaloneWorker({
      exec: createRuntimeExecutor(env1.rt),
      port: 0,
      api: { runtime: env1.rt, mcpToken: token },
    });
    const port = worker1.port;
    const mcpUrl = `${worker1.url}/mcp`;

    const sendMcp = (
      id: number,
      method: string,
      params: Record<string, unknown>,
      headers: Record<string, string> = {},
    ) =>
      fetch(mcpUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });

    let worker2: Awaited<ReturnType<typeof startStandaloneWorker>> | undefined;
    try {
      // Security rejections: missing bearer token, non-loopback Origin, missing cwd.
      const noAuth = await sendMcp(1, "tools/list", {}, { authorization: "" });
      expect(noAuth.status).toBe(401);
      expect(await noAuth.json()).toMatchObject({ ok: false, code: "unauthorized" });

      const badOrigin = await sendMcp(2, "tools/list", {}, { origin: "https://evil.example" });
      expect(badOrigin.status).toBe(403);
      expect(await badOrigin.json()).toMatchObject({ ok: false, code: "forbidden_remote_client" });

      const missingCwd = await sendMcp(3, "tools/call", {
        name: "list_adapters",
        arguments: { callerDepth: 0 },
      });
      expect(missingCwd.status).toBe(200);
      expect(await missingCwd.json()).toMatchObject({ result: { isError: true } });

      // Full happy path: initialize -> tools/list -> tools/call (with explicit cwd + callerDepth).
      const initRes = await sendMcp(4, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "e2e-client", version: "1.0.0" },
      });
      expect(initRes.status).toBe(200);
      expect(initRes.headers.has("mcp-session-id")).toBe(false);
      expect(await initRes.json()).toMatchObject({
        jsonrpc: "2.0",
        id: 4,
        result: { serverInfo: { name: "sdd" } },
      });

      const listRes = await sendMcp(5, "tools/list", {});
      expect(listRes.status).toBe(200);
      expect(listRes.headers.has("mcp-session-id")).toBe(false);
      const listJson = rec(await listRes.json());
      const toolNames = arr(rec(listJson.result).tools).map((t) => String(rec(t).name));
      expect(toolNames).toContain("list_adapters");
      expect(toolNames).toContain("dispatch");

      const callRes = await sendMcp(6, "tools/call", {
        name: "list_adapters",
        arguments: { cwd: env1.dir, callerDepth: 0 },
      });
      expect(callRes.status).toBe(200);
      expect(callRes.headers.has("mcp-session-id")).toBe(false);
      const callJson = rec(await callRes.json());
      expect(rec(callJson.result).isError).not.toBe(true);
      expect(arr(rec(rec(callJson.result).structuredContent).adapters).length).toBeGreaterThan(0);

      // Smoke check helper reports healthy stateless MCP before restart.
      const checkBefore = await checkMcpEndpoint({ workerUrl: worker1.url, token });
      expect(checkBefore).toMatchObject({
        ok: true,
        endpoint: mcpUrl,
        tokenSource: "env",
        stateless: true,
        initialize: { ok: true, serverName: "sdd", sessionIdHeader: false },
        toolsList: { ok: true, sessionIdHeader: false },
      });
      expect(checkBefore.toolsList.toolCount).toBeGreaterThan(0);
      expect(JSON.stringify(checkBefore)).not.toContain(token);

      // Stop daemon and restart a brand-new daemon instance on the SAME port.
      await worker1.stop();
      const env2 = newEnv();
      worker2 = await startStandaloneWorker({
        exec: createRuntimeExecutor(env2.rt),
        port,
        api: { runtime: env2.rt, mcpToken: token },
      });
      expect(worker2.port).toBe(port);

      // Immediately send tools/list and tools/call with a stale Mcp-Session-Id (no re-initialize).
      const afterRestartList = await sendMcp(7, "tools/list", {}, { "mcp-session-id": "stale-session-before-restart" });
      expect(afterRestartList.status).toBe(200);
      expect(afterRestartList.headers.has("mcp-session-id")).toBe(false);
      expect(arr(rec(rec(await afterRestartList.json()).result).tools).length).toBeGreaterThan(0);

      const afterRestartCall = await sendMcp(
        8,
        "tools/call",
        { name: "dispatch", arguments: { adapter: "plain", prompt: "after-restart", cwd: env2.dir, callerDepth: 0 } },
        { "mcp-session-id": "stale-session-before-restart" },
      );
      expect(afterRestartCall.status).toBe(200);
      expect(afterRestartCall.headers.has("mcp-session-id")).toBe(false);
      const dispatchJson = rec(await afterRestartCall.json());
      expect(rec(dispatchJson.result).isError).not.toBe(true);
      expect(typeof rec(rec(dispatchJson.result).structuredContent).jobId).toBe("string");
    } finally {
      await worker1.stop();
      if (worker2) await worker2.stop();
    }
  });

  test("resolveLocalMcpToken reads env, owner-only .env, and LaunchAgent plist in priority order", () => {
    const dir = freshDir("sdd-mcp-token-");
    const envFile = join(dir, ".env");
    const plistFile = join(dir, "dev.ryanthedev.sdd.worker.plist");

    writeFileSync(envFile, 'export SDD_MCP_TOKEN="from-dotenv"\n', "utf8");
    chmodSync(envFile, 0o600);
    writeFileSync(
      plistFile,
      `<plist><dict><key>SDD_MCP_TOKEN</key>\n    <string>from&amp;plist</string></dict></plist>`,
      "utf8",
    );
    chmodSync(plistFile, 0o600);

    expect(resolveLocalMcpToken({ env: { SDD_MCP_TOKEN: "from-env" }, envFilePath: envFile, launchAgentPlistPath: plistFile })).toEqual({
      token: "from-env",
      source: "env",
    });
    expect(resolveLocalMcpToken({ env: {}, envFilePath: envFile, launchAgentPlistPath: plistFile })).toEqual({
      token: "from-dotenv",
      source: "env_file",
    });
    expect(resolveLocalMcpToken({ env: {}, envFilePath: join(dir, "missing.env"), launchAgentPlistPath: plistFile })).toEqual({
      token: "from&plist",
      source: "launch_agent",
    });
    expect(resolveLocalMcpToken({ env: {}, envFilePath: join(dir, "missing.env"), launchAgentPlistPath: join(dir, "missing.plist") })).toEqual({
      token: null,
      source: "missing",
    });
  });

  test("checkMcpEndpoint fails closed when token is missing, auth fails, or Mcp-Session-Id is returned", async () => {
    const missing = await checkMcpEndpoint({
      workerUrl: "http://127.0.0.1:9080",
      env: {},
      envFilePath: join(freshDir("sdd-no-env-"), "missing"),
      launchAgentPlistPath: join(freshDir("sdd-no-plist-"), "missing"),
    });
    expect(missing.ok).toBe(false);
    expect(missing.tokenSource).toBe("missing");

    const stateful = await checkMcpEndpoint({
      workerUrl: "http://127.0.0.1:9080",
      token: "secret-token-xyz",
      fetch: async () =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "sdd" }, tools: [] } }), {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "bad-stateful-id" },
        }),
    });
    expect(stateful.ok).toBe(false);
    expect(stateful.stateless).toBe(false);
    expect(stateful.initialize.sessionIdHeader).toBe(true);
    expect(JSON.stringify(stateful)).not.toContain("secret-token-xyz");
  });
});
