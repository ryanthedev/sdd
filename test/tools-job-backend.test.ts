/**
 * JobBackend seam (src/tools/job-backend.ts) — hermetic.
 *
 * The daemon plane is exercised end-to-end WITHOUT a socket: a "daemon" Runtime
 * sits behind `createHttpApiHandler`, and the client's `fetch` hands each
 * request straight to `handler.handle()`. Nothing here talks to 127.0.0.1:9080.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSddHttpClient, SddHttpError } from "../src/client.ts";
import { createHttpApiHandler } from "../src/daemon/http-api.ts";
import { clearCooldowns } from "../src/lib/cooldown.ts";
import { createCancelTool } from "../src/tools/cancel.ts";
import { createDispatchTool } from "../src/tools/dispatch.ts";
import type { Job } from "../src/types.ts";
import {
  buildDaemonDispatchRequest,
  DaemonJobBackend,
  type JobBackend,
  jobBackendOf,
  type JobWaitOutcome,
  LocalJobBackend,
  resolveJobPlane,
  withLocalJobBackend,
} from "../src/tools/job-backend.ts";
import { createListJobsTool } from "../src/tools/list-jobs.ts";
import { createResultTool } from "../src/tools/result.ts";
import { createRuntime, type Runtime } from "../src/tools/runtime.ts";
import { createStatusTool } from "../src/tools/status.ts";
import { createWaitTool, HEARTBEAT_LOOKUP_CONCURRENCY } from "../src/tools/wait.ts";

const BUN = process.execPath;
const tmpDirs: string[] = [];
const runtimes: Runtime[] = [];

afterEach(async () => {
  clearCooldowns();
  for (const rt of runtimes.splice(0)) await rt.jobStore.shutdown();
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function freshDir(prefix: string): string {
  const d = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  tmpDirs.push(d);
  return d;
}

const PLAIN_ADAPTER = `
export const name = "plain";
export const binary = "sh";
export function injectContract(prompt) { return prompt; }
export function buildArgs(prompt) { return [${JSON.stringify(BUN)}, "-e", "process.stdout.write(process.argv[1])", "ok " + prompt]; }
export function parseResult(stdout, stderr, exitCode) { return { status: exitCode === 0 ? "done" : "failed", summary: stdout, artifacts: [], raw: stdout }; }
`;

const SLOW_ADAPTER = `
export const name = "slow";
export const binary = "sh";
export function injectContract(prompt) { return prompt; }
export function buildArgs() { return [${JSON.stringify(BUN)}, "-e", "setTimeout(() => process.stdout.write('late'), 30000)"]; }
export function parseResult(stdout) { return { status: "done", summary: stdout, artifacts: [], raw: stdout }; }
`;

function newRuntime(): { rt: Runtime; dir: string } {
  const dir = freshDir("sdd-jobbackend-");
  const adaptersDir = join(dir, "adapters");
  mkdirSync(adaptersDir);
  writeFileSync(join(adaptersDir, "plain.ts"), PLAIN_ADAPTER, "utf8");
  writeFileSync(join(adaptersDir, "slow.ts"), SLOW_ADAPTER, "utf8");
  const rt = createRuntime({
    adaptersDir,
    ledgerPath: join(dir, "ledger.jsonl"),
    budgetPath: join(dir, "budget.json"),
    cooldownPath: join(dir, "cooldowns.json"),
    quotaSamplesPath: join(dir, "quota-samples.jsonl"),
    routerConfigPath: join(dir, "router.json"),
    routeHistoryPath: join(dir, "route-history.jsonl"),
    jobStoreOptions: { logDir: join(dir, "logs") },
  });
  runtimes.push(rt);
  return { rt, dir };
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** A daemon runtime behind the real HTTP handler, plus a client runtime on the daemon plane. */
function daemonPair(opts: { cwd?: string; sddDepth?: string; keys?: string[] } = {}) {
  const daemon = newRuntime();
  const client = newRuntime();
  const handler = createHttpApiHandler({ runtime: daemon.rt, version: "test", binaryPresent: () => true });
  const requests: { method: string; path: string; body: unknown }[] = [];
  const fetch: Fetch = async (url, init) => {
    const req = new Request(url, init);
    const body: unknown = init.body === undefined ? undefined : JSON.parse(String(init.body));
    requests.push({ method: req.method, path: new URL(req.url).pathname + new URL(req.url).search, body });
    const res = await handler.handle(req);
    if (res === null) throw new Error(`unrouted ${req.url}`);
    return res;
  };
  const keys = [...(opts.keys ?? [])];
  const backend = new DaemonJobBackend(createSddHttpClient({ baseUrl: "http://127.0.0.1:9080", fetch }), {
    cwd: () => opts.cwd ?? client.dir,
    sddDepth: () => opts.sddDepth,
    ...(opts.keys !== undefined ? { newIdempotencyKey: () => keys.shift() ?? "exhausted" } : {}),
  });
  client.rt.jobBackend = backend;
  return { daemon, client, requests, backend };
}

function sc(r: { structuredContent?: Record<string, unknown> }): Record<string, unknown> {
  if (r.structuredContent === undefined) throw new Error("missing structuredContent");
  return r.structuredContent;
}

describe("plane selection", () => {
  test("createRuntime always builds the local plane over its own JobStore, whatever SDD_JOB_PLANE says", () => {
    const prev = process.env.SDD_JOB_PLANE;
    process.env.SDD_JOB_PLANE = "daemon";
    try {
      const { rt } = newRuntime();
      expect(rt.jobBackend).toBeInstanceOf(LocalJobBackend);
      const b = jobBackendOf(rt);
      expect(b.plane).toBe("local");
      if (b instanceof LocalJobBackend) expect(b.jobStore).toBe(rt.jobStore);
    } finally {
      if (prev === undefined) delete process.env.SDD_JOB_PLANE;
      else process.env.SDD_JOB_PLANE = prev;
    }
  });

  test("a hand-built Runtime without jobBackend is local", () => {
    const { rt } = newRuntime();
    const bare: Runtime = { jobStore: rt.jobStore, adaptersDir: rt.adaptersDir };
    const b = jobBackendOf(bare);
    expect(b.plane).toBe("local");
  });

  test("resolveJobPlane: only explicit 'daemon' opts in; unknown values are refused", () => {
    expect(resolveJobPlane(undefined)).toBe("local");
    expect(resolveJobPlane("")).toBe("local");
    expect(resolveJobPlane("local")).toBe("local");
    expect(resolveJobPlane("daemon")).toBe("daemon");
    expect(() => resolveJobPlane("Daemon")).toThrow(/invalid SDD_JOB_PLANE/);
    expect(() => resolveJobPlane("auto")).toThrow(/invalid SDD_JOB_PLANE/);
  });

  test("withLocalJobBackend pins a daemon-plane runtime back to its own JobStore", () => {
    const { client } = daemonPair();
    expect(jobBackendOf(client.rt).plane).toBe("daemon");
    const pinned = withLocalJobBackend(client.rt);
    expect(jobBackendOf(pinned).plane).toBe("local");
    expect(pinned.jobStore).toBe(client.rt.jobStore);
  });
});

describe("buildDaemonDispatchRequest", () => {
  const env = (cwd: string, sddDepth?: string) => ({ cwd, sddDepth, newKey: () => "k-fresh" });

  test("resolves cwd against the caller's process cwd and makes contained path fields absolute", () => {
    const base = freshDir("sdd-jb-base-");
    mkdirSync(join(base, "proj", "media"), { recursive: true });
    const req = buildDaemonDispatchRequest(
      {
        adapter: "plain",
        prompt: "p",
        cwd: "proj",
        params: { cwd: "nested", outputPath: "../opaque" },
        outputPath: "out/a.png",
        outputDir: "out",
        cookies: "cookies.txt",
        addDir: "media",
        images: ["media/a.png", "b.png"],
        audio: ["media/a.wav"],
        video: ["media/a.mp4"],
      },
      {},
      env(base, "3"),
    );
    const proj = join(base, "proj");
    expect(req.cwd).toBe(proj);
    expect(req.outputPath).toBe(join(proj, "out/a.png"));
    expect(req.outputDir).toBe(join(proj, "out"));
    expect(req.cookies).toBe(join(proj, "cookies.txt"));
    expect(req.addDir).toBe(join(proj, "media"));
    expect(req.images).toEqual([join(proj, "media/a.png"), join(proj, "b.png")]);
    expect(req.audio).toEqual([join(proj, "media/a.wav")]);
    expect(req.video).toEqual([join(proj, "media/a.mp4")]);
    expect(req.callerDepth).toBe(3);
    expect(req.params).toEqual({ cwd: "nested", outputPath: "../opaque" });
    expect(req.idempotencyKey).toBe("k-fresh");
    expect(req.prompt).toBe("p");
  });

  test("omitted cwd resolves to the process cwd; absolute cwd is kept", () => {
    const base = freshDir("sdd-jb-base-");
    expect(buildDaemonDispatchRequest({ adapter: "plain", prompt: "p" }, {}, env(base)).cwd).toBe(base);
    expect(buildDaemonDispatchRequest({ adapter: "plain", prompt: "p", cwd: "/abs/x" }, {}, env(base)).cwd).toBe("/abs/x");
  });

  test("an escaping path is sent unchanged so the daemon refuses it exactly as the local plane would", () => {
    const base = freshDir("sdd-jb-base-");
    const req = buildDaemonDispatchRequest({ adapter: "plain", prompt: "p", outputPath: "../escape.png" }, {}, env(base));
    expect(req.outputPath).toBe("../escape.png");
  });

  test("worktree isolation leaves relative paths for the daemon to resolve against the worktree", () => {
    const base = freshDir("sdd-jb-base-");
    const req = buildDaemonDispatchRequest(
      { adapter: "plain", prompt: "p", isolation: "worktree", outputPath: "a.png", images: ["b.png"] },
      {},
      env(base),
    );
    expect(req.cwd).toBe(base);
    expect(req.outputPath).toBe("a.png");
    expect(req.images).toEqual(["b.png"]);
  });

  test("callerDepth is parseDepth(SDD_DEPTH) (bad values = 0); an explicit identity key wins over a fresh one", () => {
    const base = freshDir("sdd-jb-base-");
    expect(buildDaemonDispatchRequest({ adapter: "plain", prompt: "p" }, {}, env(base)).callerDepth).toBe(0);
    expect(buildDaemonDispatchRequest({ adapter: "plain", prompt: "p" }, {}, env(base, "junk")).callerDepth).toBe(0);
    expect(buildDaemonDispatchRequest({ adapter: "plain", prompt: "p" }, {}, env(base, "-4")).callerDepth).toBe(0);
    expect(buildDaemonDispatchRequest({ adapter: "plain", prompt: "p" }, {}, env(base, "2")).callerDepth).toBe(2);
    const keyed = buildDaemonDispatchRequest({ adapter: "plain", prompt: "p" }, { idempotencyKey: "given" }, env(base));
    expect(keyed.idempotencyKey).toBe("given");
  });
});

describe("DaemonJobBackend end-to-end over the /v1 handler", () => {
  test("dispatch/status/result/wait/list_jobs run on the daemon's JobStore, never the caller's", async () => {
    const { daemon, client, requests } = daemonPair({ sddDepth: "1", keys: ["key-1"] });
    const r = await createDispatchTool(client.rt).handler({ adapter: "plain", prompt: "hello" });
    expect(r.isError).not.toBe(true);
    const jobId = sc(r).jobId;
    expect(typeof jobId).toBe("string");
    if (typeof jobId !== "string") throw new Error("no jobId");
    expect(sc(r).adapter).toBe("plain");

    // Job lives only in the daemon.
    expect(daemon.rt.jobStore.get(jobId)).toBeDefined();
    expect(client.rt.jobStore.get(jobId)).toBeUndefined();
    expect(client.rt.jobStore.list()).toEqual([]);

    const dispatchReq = requests.find((q) => q.path === "/v1/dispatch");
    expect(dispatchReq?.body).toMatchObject({ adapter: "plain", prompt: "hello", cwd: client.dir, callerDepth: 1, idempotencyKey: "key-1" });

    const w = await createWaitTool(client.rt).handler({ jobIds: [jobId], timeoutMs: 20_000 });
    expect(sc(w)).toMatchObject({ done: [jobId], stillRunning: [], unknown: [] });
    const results = sc(w).results;
    expect(Array.isArray(results) && results.length).toBe(1);
    expect(w.content[0]?.type === "text" && w.content[0].text).toContain(`${jobId} [plain/default] done: ok hello`);

    const s = await createStatusTool(client.rt).handler({ jobId });
    expect(s.isError).not.toBe(true);
    expect(sc(s)).toMatchObject({ jobId, state: "done" });

    const res = await createResultTool(client.rt).handler({ jobId });
    expect(res.isError).not.toBe(true);
    expect(sc(res)).toMatchObject({ jobId, status: "done", summary: "ok hello" });

    // Parity: the local plane over the daemon's own store answers identically.
    const localRes = await createResultTool(daemon.rt).handler({ jobId });
    expect(sc(res)).toEqual(sc(localRes));
    const localStatus = await createStatusTool(daemon.rt).handler({ jobId });
    expect(sc(s)).toEqual(sc(localStatus));

    const l = await createListJobsTool(client.rt).handler({ state: "done" });
    const rows = sc(l).jobs;
    expect(Array.isArray(rows) ? rows.map((x: { jobId: string }) => x.jobId) : []).toEqual([jobId]);
    expect(requests.some((q) => q.path === "/v1/jobs?state=done")).toBe(true);

    const c = await createCancelTool(client.rt).handler({ jobId });
    expect(sc(c)).toEqual({ jobId, cancelled: false });
  });

  test("each dispatch call carries a fresh idempotency key", async () => {
    const { client, requests } = daemonPair({ keys: ["k-a", "k-b"] });
    const tool = createDispatchTool(client.rt);
    await tool.handler({ adapter: "plain", prompt: "one" });
    await tool.handler({ adapter: "plain", prompt: "two" });
    const keys = requests.filter((q) => q.path === "/v1/dispatch").map((q) => (q.body as { idempotencyKey?: string }).idempotencyKey);
    expect(keys).toEqual(["k-a", "k-b"]);
  });

  test("cancel of a running daemon job reaches the daemon", async () => {
    const { daemon, client } = daemonPair();
    const r = await createDispatchTool(client.rt).handler({ adapter: "slow", prompt: "x" });
    const jobId = sc(r).jobId;
    if (typeof jobId !== "string") throw new Error("no jobId");
    const w = await createWaitTool(client.rt).handler({ jobIds: [jobId], timeoutMs: 50 });
    expect(sc(w)).toMatchObject({ done: [], stillRunning: [jobId] });
    const c = await createCancelTool(client.rt).handler({ jobId });
    expect(sc(c)).toEqual({ jobId, cancelled: true });
    expect(daemon.rt.jobStore.get(jobId)?.state).toBe("failed");
  });

  test("unknown ids keep local semantics: status/result unknown_job, cancel false, wait lists unknown", async () => {
    const { client } = daemonPair();
    const s = await createStatusTool(client.rt).handler({ jobId: "nope" });
    expect(s.isError).toBe(true);
    expect(sc(s).code).toBe("unknown_job");
    const r = await createResultTool(client.rt).handler({ jobId: "nope" });
    expect(sc(r).code).toBe("unknown_job");
    expect(sc(await createCancelTool(client.rt).handler({ jobId: "nope" }))).toEqual({ jobId: "nope", cancelled: false });
    const w = await createWaitTool(client.rt).handler({ jobIds: ["nope"], timeoutMs: 10 });
    expect(sc(w)).toMatchObject({ done: [], stillRunning: [], unknown: ["nope"] });
  });

  test("a daemon refusal (4xx) surfaces the daemon's own code", async () => {
    const { client, daemon } = daemonPair();
    const r = await createDispatchTool(client.rt).handler({ adapter: "no-such-adapter", prompt: "x" });
    expect(r.isError).toBe(true);
    expect(typeof sc(r).code).toBe("string");
    expect(sc(r).code).not.toBe("dispatch_outcome_unknown");
    expect(daemon.rt.jobStore.list()).toEqual([]);
    expect(client.rt.jobStore.list()).toEqual([]);
  });
});

describe("DaemonJobBackend never falls back after sending", () => {
  function failingPair(fail: () => Promise<Response>) {
    const client = newRuntime();
    let calls = 0;
    const fetch: Fetch = async () => {
      calls++;
      return fail();
    };
    client.rt.jobBackend = new DaemonJobBackend(createSddHttpClient({ baseUrl: "http://127.0.0.1:9080", fetch }), {
      cwd: () => client.dir,
      sddDepth: () => undefined,
    });
    return { client, calls: () => calls };
  }

  test("connection refused → daemon_unavailable, nothing spawned locally, one attempt", async () => {
    const { client, calls } = failingPair(async () => {
      throw Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" });
    });
    const r = await createDispatchTool(client.rt).handler({ adapter: "plain", prompt: "x" });
    expect(r.isError).toBe(true);
    expect(sc(r).code).toBe("daemon_unavailable");
    expect(calls()).toBe(1);
    expect(client.rt.jobStore.list()).toEqual([]);
  });

  test("ambiguous transport failure → dispatch_outcome_unknown with the idempotency key, no local spawn", async () => {
    const { client, calls } = failingPair(async () => {
      throw new Error("socket hang up");
    });
    const r = await createDispatchTool(client.rt).handler({ adapter: "plain", prompt: "x" });
    expect(r.isError).toBe(true);
    expect(sc(r).code).toBe("dispatch_outcome_unknown");
    expect(typeof sc(r).idempotencyKey).toBe("string");
    expect(calls()).toBe(1);
    expect(client.rt.jobStore.list()).toEqual([]);
  });

  test("a 5xx from the daemon is also an unknown outcome", async () => {
    const { client } = failingPair(async () =>
      Response.json({ ok: false, code: "internal_error", error: "boom" }, { status: 500 }),
    );
    const r = await createDispatchTool(client.rt).handler({ adapter: "plain", prompt: "x" });
    expect(sc(r).code).toBe("dispatch_outcome_unknown");
    expect(client.rt.jobStore.list()).toEqual([]);
  });

  test("an invalid success body is an unknown outcome, not a local retry", async () => {
    const { client } = failingPair(async () => Response.json({ nope: true }, { status: 202 }));
    const r = await createDispatchTool(client.rt).handler({ adapter: "plain", prompt: "x" });
    expect(sc(r).code).toBe("dispatch_outcome_unknown");
    expect(client.rt.jobStore.list()).toEqual([]);
  });

  test("regression: a 202 {ok:true} without a jobId is dispatch_outcome_unknown, keeping the idempotency key", async () => {
    const { client, calls } = failingPair(async () => Response.json({ ok: true, message: "started" }, { status: 202 }));
    const r = await createDispatchTool(client.rt).handler({ adapter: "plain", prompt: "x" });
    expect(r.isError).toBe(true);
    expect(sc(r).code).toBe("dispatch_outcome_unknown");
    expect(typeof sc(r).idempotencyKey).toBe("string");
    expect(String(sc(r).idempotencyKey).length).toBeGreaterThan(0);
    expect(sc(r).jobId).toBeUndefined();
    expect(calls()).toBe(1);
    expect(client.rt.jobStore.list()).toEqual([]);
  });

  test("a 2xx with an empty jobId or no adapter is also an unknown outcome", async () => {
    for (const body of [
      { ok: true, message: "m", jobId: "", adapter: "plain" },
      { ok: true, message: "m", jobId: "   ", adapter: "plain" },
      { ok: true, message: "m", jobId: 42, adapter: "plain" },
      { ok: true, message: "m", jobId: "job-1" },
    ]) {
      const { client } = failingPair(async () => Response.json(body, { status: 202 }));
      const r = await createDispatchTool(client.rt).handler({ adapter: "plain", prompt: "x" });
      expect(sc(r).code).toBe("dispatch_outcome_unknown");
      expect(typeof sc(r).idempotencyKey).toBe("string");
    }
  });

  test("regression: invalid path ids are unknown_job / not cancelled, without an HTTP call", async () => {
    const { client, calls } = failingPair(async () => {
      throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
    });
    const backend = jobBackendOf(client.rt);
    const local = new LocalJobBackend(client.rt.jobStore);
    for (const id of ["", "   ", ".", "..", "a/b", "/", "../x"]) {
      expect(await backend.get(id)).toBeUndefined();
      expect(await backend.cancel(id)).toBe(false);
      // Same answers as the local plane.
      expect(await local.get(id)).toBeUndefined();
      expect(await local.cancel(id)).toBe(false);
      const status = await createStatusTool(client.rt).handler({ jobId: id });
      expect(sc(status).code).toBe("unknown_job");
      const cancel = await createCancelTool(client.rt).handler({ jobId: id });
      expect(cancel.structuredContent?.code).not.toBe("daemon_unavailable");
    }
    expect(calls()).toBe(0);
  });

  test("read tools report daemon_unavailable instead of answering from the local store", async () => {
    const { client } = failingPair(async () => {
      throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
    });
    // A job in the caller's local store must NOT be visible through the daemon plane.
    const local = await createDispatchTool(withLocalJobBackend(client.rt)).handler({ adapter: "plain", prompt: "x" });
    const localId = sc(local).jobId;
    if (typeof localId !== "string") throw new Error("no jobId");
    for (const r of [
      await createStatusTool(client.rt).handler({ jobId: localId }),
      await createResultTool(client.rt).handler({ jobId: localId }),
      await createWaitTool(client.rt).handler({ jobIds: [localId], timeoutMs: 10 }),
      await createCancelTool(client.rt).handler({ jobId: localId }),
      await createListJobsTool(client.rt).handler({}),
    ]) {
      expect(r.isError).toBe(true);
      expect(sc(r).code).toBe("daemon_unavailable");
    }
  });
});

describe("wait progress heartbeat", () => {
  /** A daemon-plane backend whose `get` lookups stay pending until released. */
  function slowBackend(waitMs: number) {
    const pending: (() => void)[] = [];
    let active = 0;
    let maxActive = 0;
    let gets = 0;
    const backend: JobBackend = {
      plane: "daemon",
      dispatch: async () => ({ content: [] }),
      list: async () => [],
      cancel: async () => false,
      get: (id: string) => {
        gets++;
        active++;
        maxActive = Math.max(maxActive, active);
        return new Promise<Job | undefined>((resolve) => {
          pending.push(() => {
            active--;
            resolve(undefined);
            void id;
          });
        });
      },
      wait: (jobIds: string[]) =>
        new Promise<JobWaitOutcome>((resolve) =>
          setTimeout(() => resolve({ done: [], stillRunning: [...jobIds], unknown: [], results: [] }), waitMs),
        ),
    };
    return {
      backend,
      release: () => {
        for (const r of pending.splice(0)) r();
      },
      gets: () => gets,
      maxActive: () => maxActive,
    };
  }

  test("regression: heartbeats never overlap, lookups are bounded, and nothing is sent after wait settles", async () => {
    const { rt } = newRuntime();
    const slow = slowBackend(120);
    rt.jobBackend = slow.backend;
    const ids = Array.from({ length: 10 }, (_, i) => `job-${i}`);
    const sent: unknown[] = [];
    const r = await createWaitTool(rt, { heartbeatMs: 10 }).handler(
      { jobIds: ids },
      { _meta: { progressToken: "t" }, sendNotification: async (n) => sent.push(n) },
    );
    expect(r.isError).toBeUndefined();
    // ~12 ticks fired while the first heartbeat's lookups were stuck: no new
    // heartbeat started, and the one in flight issued at most the bound.
    expect(slow.maxActive()).toBeLessThanOrEqual(HEARTBEAT_LOOKUP_CONCURRENCY);
    expect(slow.gets()).toBe(HEARTBEAT_LOOKUP_CONCURRENCY);
    // Let the stuck heartbeat finish after the wait settled: it must stay silent.
    for (let i = 0; i < 5; i++) {
      slow.release();
      await new Promise((res) => setTimeout(res, 5));
    }
    await new Promise((res) => setTimeout(res, 30));
    expect(sent).toEqual([]);
  });

  test("a heartbeat that completes before the wait settles still reports progress", async () => {
    const { rt } = newRuntime();
    const slow = slowBackend(150);
    rt.jobBackend = slow.backend;
    const sent: unknown[] = [];
    const releaser = setInterval(slow.release, 5);
    try {
      await createWaitTool(rt, { heartbeatMs: 20 }).handler(
        { jobIds: ["a", "b"] },
        { _meta: { progressToken: "t" }, sendNotification: async (n) => sent.push(n) },
      );
    } finally {
      clearInterval(releaser);
    }
    expect(sent.length).toBeGreaterThan(0);
    expect(sent[0]).toMatchObject({ method: "notifications/progress", params: { progressToken: "t" } });
    expect(slow.maxActive()).toBeLessThanOrEqual(2);
  });
});

describe("the /v1 handler always executes locally", () => {
  test("a daemon-plane runtime handed to createHttpApiHandler still spawns on its own JobStore and never calls out", async () => {
    const { rt, dir } = newRuntime();
    let outbound = 0;
    rt.jobBackend = new DaemonJobBackend(
      createSddHttpClient({
        baseUrl: "http://127.0.0.1:9080",
        fetch: async () => {
          outbound++;
          throw new Error("self-recursion");
        },
      }),
    );
    const handler = createHttpApiHandler({ runtime: rt, version: "test", binaryPresent: () => true });
    const post = (path: string, body: unknown) =>
      handler.handle(new Request(`http://127.0.0.1:9080${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }));
    const res = await post("/v1/dispatch", { adapter: "plain", prompt: "hi", cwd: dir });
    expect(res?.status).toBe(202);
    const body: unknown = await res?.json();
    const jobId = typeof body === "object" && body !== null && "jobId" in body ? body.jobId : undefined;
    if (typeof jobId !== "string") throw new Error("no jobId");
    expect(rt.jobStore.get(jobId)).toBeDefined();
    const wait = await post("/v1/jobs/wait", { jobIds: [jobId], timeoutMs: 20_000 });
    expect(wait?.status).toBe(200);
    for (const path of [`/v1/jobs/${jobId}`, "/v1/jobs"]) {
      const r = await handler.handle(new Request(`http://127.0.0.1:9080${path}`));
      expect(r?.status).toBe(200);
    }
    expect(outbound).toBe(0);
  });
});

describe("SddHttpError is matched structurally", () => {
  test("a 404 unknown_job from getJob maps to undefined", async () => {
    const backend = new DaemonJobBackend(
      createSddHttpClient({
        baseUrl: "http://127.0.0.1:9080",
        fetch: async () => Response.json({ ok: false, code: "unknown_job", error: "unknown" }, { status: 404 }),
      }),
    );
    expect(await backend.get("x")).toBeUndefined();
    expect(await backend.cancel("x")).toBe(false);
    expect(new SddHttpError(404, "unknown_job", "m", {}).name).toBe("SddHttpError");
  });
});
