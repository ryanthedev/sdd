/**
 * `sdd wait` (src/cli/wait.ts) — hermetic.
 *
 * The HTTP client is the real `createSddHttpClient` with a scripted `fetch`
 * (or one that hands requests to an in-process `/v1` handler), and the clock is
 * fake, so no test opens a socket or touches 127.0.0.1:9080.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSddHttpClient } from "../src/client.ts";
import { runCliCommand } from "../src/cli/sdd.ts";
import {
  runWait,
  WAIT_EXIT_DONE,
  WAIT_EXIT_FAILED,
  WAIT_EXIT_TIMEOUT,
  WAIT_EXIT_USAGE,
  type WaitCliDeps,
} from "../src/cli/wait.ts";
import { createHttpApiHandler } from "../src/daemon/http-api.ts";
import { createDispatchTool } from "../src/tools/dispatch.ts";
import { createRuntime, type Runtime } from "../src/tools/runtime.ts";

const BUN = process.execPath;
const tmpDirs: string[] = [];
const runtimes: Runtime[] = [];

afterEach(async () => {
  for (const rt of runtimes.splice(0)) await rt.jobStore.shutdown();
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface WaitBody {
  jobIds: string[];
  mode: "all" | "any";
  timeoutMs: number;
}

type Reply = Response | Error;

/** Scripted daemon: `health` answers from a queue of instance ids, `jobs/wait` from a queue of replies. */
function scripted(opts: {
  health?: (string | Error)[];
  waits: ((body: WaitBody) => Reply)[];
  clock?: { t: number };
  /** Fake time each wait chunk "takes" (min of this and the requested timeout). */
  chunkCostMs?: number;
}) {
  const health = [...(opts.health ?? ["inst-1"])];
  const waits = [...opts.waits];
  const waitBodies: WaitBody[] = [];
  let healthCalls = 0;
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const path = new URL(url).pathname;
    if (path === "/v1/health") {
      healthCalls++;
      const next = health.length > 1 ? health.shift() : health[0];
      if (next === undefined) throw new Error("no health scripted");
      if (next instanceof Error) throw next;
      return Response.json({ ok: true, instanceId: next, apiVersion: "v1", version: "t", services: [], endpoints: [] });
    }
    if (path === "/v1/jobs/wait") {
      const raw: unknown = JSON.parse(String(init.body));
      if (typeof raw !== "object" || raw === null) throw new Error("bad body");
      const body: WaitBody = {
        jobIds: "jobIds" in raw && Array.isArray(raw.jobIds) ? raw.jobIds.map(String) : [],
        mode: "mode" in raw && raw.mode === "any" ? "any" : "all",
        timeoutMs: "timeoutMs" in raw && typeof raw.timeoutMs === "number" ? raw.timeoutMs : -1,
      };
      waitBodies.push(body);
      if (opts.clock) opts.clock.t += Math.min(body.timeoutMs, opts.chunkCostMs ?? body.timeoutMs);
      const step = waits.shift();
      if (step === undefined) throw new Error("wait script exhausted");
      const reply = step(body);
      if (reply instanceof Error) throw reply;
      return reply;
    }
    throw new Error(`unexpected ${path}`);
  };
  return { fetch, waitBodies, healthCalls: () => healthCalls };
}

function waitReply(p: {
  done?: string[];
  stillRunning?: string[];
  unknown?: string[];
  failed?: string[];
}): Response {
  const done = p.done ?? [];
  return Response.json({
    ok: true,
    message: "m",
    done,
    stillRunning: p.stillRunning ?? [],
    unknown: p.unknown ?? [],
    results: done.map((jobId) => ({
      jobId,
      adapter: "plain",
      kind: "default",
      status: p.failed?.includes(jobId) ? "failed" : "done",
      summary: `summary of ${jobId}`,
      artifacts: [],
      logPath: `/tmp/${jobId}.log`,
    })),
  });
}

function harness(fetch: (url: string, init: RequestInit) => Promise<Response>, clock = { t: 0 }, chunkMs = 1_000) {
  const out: string[] = [];
  const errOut: string[] = [];
  const urls: (string | undefined)[] = [];
  const deps: WaitCliDeps = {
    createClient: async (baseUrl) => {
      urls.push(baseUrl);
      return createSddHttpClient({ baseUrl: baseUrl ?? "http://127.0.0.1:9080", fetch });
    },
    now: () => clock.t,
    chunkMs,
    chunkGraceMs: 5_000,
    healthTimeoutMs: 5_000,
  };
  const io = { stdout: (s: string) => out.push(s), stderr: (s: string) => errOut.push(s) };
  return {
    run: (argv: string[]) => runWait(argv, io, deps),
    stdout: () => out.join(""),
    stderr: () => errOut.join(""),
    urls,
    deps,
    io,
  };
}

describe("exit codes", () => {
  test("0 when every job finished done", async () => {
    const s = scripted({ waits: [() => waitReply({ done: ["a", "b"] })] });
    const h = harness(s.fetch);
    expect(await h.run(["a", "b"])).toBe(WAIT_EXIT_DONE);
    expect(h.stdout()).toContain("done: 2, stillRunning: 0, unknown: 0");
    expect(h.stdout()).toContain("- a [plain/default] done: summary of a");
    expect(s.waitBodies[0]).toMatchObject({ jobIds: ["a", "b"], mode: "all" });
  });

  test("1 when at least one returned job failed", async () => {
    const s = scripted({ waits: [() => waitReply({ done: ["a", "b"], failed: ["b"] })] });
    const h = harness(s.fetch);
    expect(await h.run(["a", "b"])).toBe(WAIT_EXIT_FAILED);
    expect(h.stdout()).toContain("- b [plain/default] failed");
  });

  test("2 on usage errors, without contacting the daemon", async () => {
    for (const argv of [[], ["--timeout-ms", "0", "a"], ["--timeout-ms", "abc", "a"], ["--timeout-ms", "1.5", "a"], ["--bogus", "a"], ["", "a"]]) {
      const s = scripted({ waits: [] });
      const h = harness(s.fetch);
      expect(await h.run(argv)).toBe(WAIT_EXIT_USAGE);
      expect(h.stderr()).toContain("Usage: sdd wait");
      expect(s.healthCalls()).toBe(0);
      expect(s.waitBodies).toEqual([]);
    }
  });

  test("2 on a non-loopback --url", async () => {
    const s = scripted({ waits: [] });
    const h = harness(s.fetch);
    expect(await h.run(["--url", "http://example.com", "a"])).toBe(WAIT_EXIT_USAGE);
    expect(h.stderr()).toContain("invalid daemon URL");
  });

  test("2 on an unknown job id (daemon unchanged)", async () => {
    const s = scripted({ waits: [() => waitReply({ unknown: ["ghost"], stillRunning: ["a"] })] });
    const h = harness(s.fetch);
    expect(await h.run(["--json", "a", "ghost"])).toBe(WAIT_EXIT_USAGE);
    const out = JSON.parse(h.stdout());
    expect(out).toMatchObject({ ok: false, outcome: "unknown_job", exitCode: 2, unknown: ["ghost"], instanceId: "inst-1" });
  });

  test("2 when the daemon is unreachable", async () => {
    const s = scripted({ health: [Object.assign(new Error("refused"), { code: "ConnectionRefused" })], waits: [] });
    const h = harness(s.fetch);
    expect(await h.run(["--json", "a"])).toBe(WAIT_EXIT_USAGE);
    expect(JSON.parse(h.stdout())).toMatchObject({ outcome: "daemon_unavailable", exitCode: 2 });
    expect(s.waitBodies).toEqual([]);
  });

  test("2 when the daemon refuses the request (4xx)", async () => {
    const s = scripted({
      waits: [() => Response.json({ ok: false, code: "invalid_request", error: "bad" }, { status: 400 })],
    });
    const h = harness(s.fetch);
    expect(await h.run(["--json", "a"])).toBe(WAIT_EXIT_USAGE);
    expect(JSON.parse(h.stdout())).toMatchObject({ outcome: "invalid_request" });
  });

  test("124 when the overall deadline passes with jobs still running", async () => {
    const clock = { t: 0 };
    const s = scripted({
      clock,
      waits: Array.from({ length: 10 }, () => () => waitReply({ stillRunning: ["a"] })),
    });
    const h = harness(s.fetch, clock, 1_000);
    expect(await h.run(["--timeout-ms", "2500", "--json", "a"])).toBe(WAIT_EXIT_TIMEOUT);
    // Chunks: 1000, 1000, then only the 500 ms left — never past the deadline.
    expect(s.waitBodies.map((b) => b.timeoutMs)).toEqual([1000, 1000, 500]);
    expect(JSON.parse(h.stdout())).toMatchObject({ outcome: "timeout", exitCode: 124, stillRunning: ["a"] });
    expect(h.stderr()).toContain("timed out after 2500ms");
  });
});

describe("chunked waiting", () => {
  test("never stops after a single server chunk: keeps waiting until all jobs finish", async () => {
    const clock = { t: 0 };
    const s = scripted({
      clock,
      waits: [
        () => waitReply({ stillRunning: ["a", "b"] }),
        () => waitReply({ done: ["a"], stillRunning: ["b"] }),
        () => waitReply({ done: ["a"], stillRunning: ["b"] }),
        () => waitReply({ done: ["a", "b"] }),
      ],
    });
    const h = harness(s.fetch, clock, 1_000);
    expect(await h.run(["a", "b"])).toBe(WAIT_EXIT_DONE);
    expect(s.waitBodies).toHaveLength(4);
    expect(s.waitBodies.every((b) => b.timeoutMs === 1_000)).toBe(true);
  });

  test("a server chunk that returns early (before its timeout) is not treated as a deadline", async () => {
    const clock = { t: 0 };
    const s = scripted({
      clock,
      chunkCostMs: 10,
      waits: [() => waitReply({ stillRunning: ["a"] }), () => waitReply({ done: ["a"] })],
    });
    const h = harness(s.fetch, clock, 1_000);
    expect(await h.run(["--timeout-ms", "5000", "a"])).toBe(WAIT_EXIT_DONE);
    expect(s.waitBodies.map((b) => b.timeoutMs)).toEqual([1000, 1000]);
  });

  test("--any completes as soon as one job is done and forwards mode any", async () => {
    const s = scripted({
      waits: [() => waitReply({ stillRunning: ["a", "b"] }), () => waitReply({ done: ["b"], stillRunning: ["a"] })],
    });
    const h = harness(s.fetch);
    expect(await h.run(["--any", "a", "b"])).toBe(WAIT_EXIT_DONE);
    expect(s.waitBodies.map((b) => b.mode)).toEqual(["any", "any"]);
    expect(s.waitBodies).toHaveLength(2);
  });

  test("--any with the first finished job failed exits 1", async () => {
    const s = scripted({ waits: [() => waitReply({ done: ["a"], failed: ["a"], stillRunning: ["b"] })] });
    const h = harness(s.fetch);
    expect(await h.run(["--any", "a", "b"])).toBe(WAIT_EXIT_FAILED);
  });

  test("chunk length is clamped to the server's 10-minute cap", async () => {
    const s = scripted({ waits: [() => waitReply({ done: ["a"] })] });
    const h = harness(s.fetch, { t: 0 }, 10_000_000);
    expect(await h.run(["a"])).toBe(WAIT_EXIT_DONE);
    expect(s.waitBodies[0]?.timeoutMs).toBe(600_000);
  });

  test("--url is passed to the client factory", async () => {
    const s = scripted({ waits: [() => waitReply({ done: ["a"] })] });
    const h = harness(s.fetch);
    expect(await h.run(["--url", "http://127.0.0.1:9999", "a"])).toBe(WAIT_EXIT_DONE);
    expect(h.urls).toEqual(["http://127.0.0.1:9999"]);
  });
});

describe("daemon restart detection", () => {
  test("ids gone after a restart are reported as a restart, not an unknown job", async () => {
    const s = scripted({
      health: ["inst-1", "inst-2"],
      waits: [() => waitReply({ stillRunning: ["a"] }), () => waitReply({ unknown: ["a"] })],
    });
    const h = harness(s.fetch);
    expect(await h.run(["--json", "a"])).toBe(WAIT_EXIT_USAGE);
    const out = JSON.parse(h.stdout());
    expect(out).toMatchObject({ outcome: "daemon_restarted", exitCode: 2 });
    expect(out.error).toContain("inst-1");
    expect(out.error).toContain("inst-2");
  });

  test("a transport failure mid-wait followed by a new instance id is a restart", async () => {
    const s = scripted({
      health: ["inst-1", "inst-2"],
      waits: [() => waitReply({ stillRunning: ["a"] }), () => new Error("socket hang up")],
    });
    const h = harness(s.fetch);
    expect(await h.run(["--json", "a"])).toBe(WAIT_EXIT_USAGE);
    expect(JSON.parse(h.stdout())).toMatchObject({ outcome: "daemon_restarted" });
  });

  test("a transport failure with the daemon gone is daemon_unavailable", async () => {
    const s = scripted({
      health: ["inst-1", new Error("refused")],
      waits: [() => new Error("socket hang up")],
    });
    const h = harness(s.fetch);
    expect(await h.run(["--json", "a"])).toBe(WAIT_EXIT_USAGE);
    expect(JSON.parse(h.stdout())).toMatchObject({ outcome: "daemon_unavailable" });
  });

  test("a 5xx with the same instance is daemon_unavailable, not a restart", async () => {
    const s = scripted({
      health: ["inst-1"],
      waits: [() => Response.json({ ok: false, code: "internal_error", error: "x" }, { status: 500 })],
    });
    const h = harness(s.fetch);
    expect(await h.run(["--json", "a"])).toBe(WAIT_EXIT_USAGE);
    expect(JSON.parse(h.stdout())).toMatchObject({ outcome: "daemon_unavailable", instanceId: "inst-1" });
  });
});

describe("stalled daemon", () => {
  /** Accepts the wait request but never answers until the request is aborted. */
  function stalled() {
    let waits = 0;
    const fetch = async (url: string, init: RequestInit): Promise<Response> => {
      if (new URL(url).pathname === "/v1/health") {
        return Response.json({ ok: true, instanceId: "inst-1", apiVersion: "v1", version: "t", services: [], endpoints: [] });
      }
      waits++;
      const signal = init.signal;
      return new Promise<Response>((_, reject) => {
        if (!signal) return;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    };
    return { fetch, waits: () => waits };
  }

  test("--timeout-ms is honored even when the daemon never answers: exits 124 near the deadline", async () => {
    const s = stalled();
    const h = harness(s.fetch);
    h.deps.now = () => Date.now();
    h.deps.chunkGraceMs = 20;
    const started = Date.now();
    expect(await h.run(["--timeout-ms", "50", "--json", "a"])).toBe(WAIT_EXIT_TIMEOUT);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(s.waits()).toBe(1);
    expect(JSON.parse(h.stdout())).toMatchObject({ outcome: "timeout", stillRunning: ["a"] });
  });

  test("without --timeout-ms a chunk that overruns its grace is reported as daemon_unavailable", async () => {
    const s = stalled();
    const h = harness(s.fetch, { t: 0 }, 30);
    h.deps.chunkGraceMs = 20;
    expect(await h.run(["--json", "a"])).toBe(WAIT_EXIT_USAGE);
    expect(JSON.parse(h.stdout())).toMatchObject({ outcome: "daemon_unavailable" });
  });
});

describe("stalled health check", () => {
  /** `/v1/health` never answers until aborted; counts any wait that slips through. */
  function stalledHealth() {
    let waits = 0;
    let healthCalls = 0;
    const fetch = async (url: string, init: RequestInit): Promise<Response> => {
      if (new URL(url).pathname !== "/v1/health") {
        waits++;
        return waitReply({ done: ["a"] });
      }
      healthCalls++;
      const signal = init.signal;
      return new Promise<Response>((_, reject) => {
        if (!signal) return;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    };
    return { fetch, waits: () => waits, healthCalls: () => healthCalls };
  }

  test("regression: a stalled initial /v1/health with --timeout-ms exits 124 promptly", async () => {
    const s = stalledHealth();
    const h = harness(s.fetch);
    h.deps.now = () => Date.now();
    // The health cap is far beyond the deadline: only the deadline may bound it.
    h.deps.healthTimeoutMs = 60_000;
    const started = Date.now();
    expect(await h.run(["--timeout-ms", "50", "--json", "a"])).toBe(WAIT_EXIT_TIMEOUT);
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(s.healthCalls()).toBe(1);
    expect(s.waits()).toBe(0);
    expect(JSON.parse(h.stdout())).toMatchObject({ outcome: "timeout", exitCode: 124, stillRunning: ["a"] });
  });

  test("without --timeout-ms a stalled /v1/health is bounded by the health cap and reported unavailable", async () => {
    const s = stalledHealth();
    const h = harness(s.fetch);
    h.deps.healthTimeoutMs = 30;
    const started = Date.now();
    expect(await h.run(["--json", "a"])).toBe(WAIT_EXIT_USAGE);
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(s.waits()).toBe(0);
    expect(JSON.parse(h.stdout())).toMatchObject({ outcome: "daemon_unavailable" });
  });

  test("a stalled restart check after an unknown id cannot outlive --timeout-ms", async () => {
    let healthCalls = 0;
    const fetch = async (url: string, init: RequestInit): Promise<Response> => {
      if (new URL(url).pathname === "/v1/health") {
        healthCalls++;
        if (healthCalls === 1) {
          return Response.json({ ok: true, instanceId: "inst-1", apiVersion: "v1", version: "t", services: [], endpoints: [] });
        }
        const signal = init.signal;
        return new Promise<Response>((_, reject) => {
          if (!signal) return;
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return waitReply({ unknown: ["a"] });
    };
    const h = harness(fetch);
    h.deps.now = () => Date.now();
    h.deps.healthTimeoutMs = 60_000;
    const started = Date.now();
    expect(await h.run(["--timeout-ms", "80", "--json", "a"])).toBe(WAIT_EXIT_TIMEOUT);
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(healthCalls).toBe(2);
  });

  test("with --timeout-ms a wait chunk's abort never extends past the deadline (no grace)", async () => {
    let waits = 0;
    const fetch = async (url: string, init: RequestInit): Promise<Response> => {
      if (new URL(url).pathname === "/v1/health") {
        return Response.json({ ok: true, instanceId: "inst-1", apiVersion: "v1", version: "t", services: [], endpoints: [] });
      }
      waits++;
      const signal = init.signal;
      return new Promise<Response>((_, reject) => {
        if (!signal) return;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    };
    const h = harness(fetch, { t: 0 }, 10_000);
    h.deps.now = () => Date.now();
    h.deps.chunkGraceMs = 60_000;
    const started = Date.now();
    expect(await h.run(["--timeout-ms", "60", "--json", "a"])).toBe(WAIT_EXIT_TIMEOUT);
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(waits).toBe(1);
  });
});

describe("against the real /v1 handler", () => {
  const PLAIN = (name: string, code: number) => `
export const name = ${JSON.stringify(name)};
export const binary = "sh";
export function injectContract(prompt) { return prompt; }
export function buildArgs(prompt) { return [${JSON.stringify(BUN)}, "-e", "setTimeout(() => { process.stdout.write('ok'); process.exit(${code}); }, 150)"]; }
export function parseResult(stdout, stderr, exitCode) { return { status: exitCode === 0 ? "done" : "failed", summary: stdout, artifacts: [], raw: stdout }; }
`;

  function daemon() {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "sdd-cli-wait-"));
    tmpDirs.push(dir);
    const adaptersDir = join(dir, "adapters");
    mkdirSync(adaptersDir);
    writeFileSync(join(adaptersDir, "good.ts"), PLAIN("good", 0), "utf8");
    writeFileSync(join(adaptersDir, "bad.ts"), PLAIN("bad", 3), "utf8");
    const rt = createRuntime({
      adaptersDir,
      ledgerPath: join(dir, "ledger.jsonl"),
      budgetPath: join(dir, "budget.json"),
      cooldownPath: join(dir, "cooldowns.json"),
      quotaSamplesPath: join(dir, "q.jsonl"),
      routerConfigPath: join(dir, "router.json"),
      routeHistoryPath: join(dir, "rh.jsonl"),
      jobStoreOptions: { logDir: join(dir, "logs") },
    });
    runtimes.push(rt);
    const handler = createHttpApiHandler({ runtime: rt, version: "t", binaryPresent: () => true });
    const fetch = async (url: string, init: RequestInit): Promise<Response> => {
      const res = await handler.handle(new Request(url, init));
      if (res === null) throw new Error("unrouted");
      return res;
    };
    return { rt, dir, fetch };
  }

  test("waits across short chunks for real jobs and reports success / failure", async () => {
    const d = daemon();
    const tool = createDispatchTool(d.rt);
    const good = (await tool.handler({ adapter: "good", prompt: "p", cwd: d.dir })).structuredContent?.jobId;
    const bad = (await tool.handler({ adapter: "bad", prompt: "p", cwd: d.dir })).structuredContent?.jobId;
    if (typeof good !== "string" || typeof bad !== "string") throw new Error("no job ids");

    const ok = harness(d.fetch, { t: 0 }, 20);
    ok.deps.now = () => Date.now();
    expect(await ok.run(["--timeout-ms", "20000", good])).toBe(WAIT_EXIT_DONE);

    const mixed = harness(d.fetch, { t: 0 }, 20);
    mixed.deps.now = () => Date.now();
    expect(await mixed.run(["--json", good, bad])).toBe(WAIT_EXIT_FAILED);
    const out = JSON.parse(mixed.stdout());
    expect(out.done.sort()).toEqual([good, bad].sort());

    const unknown = harness(d.fetch);
    expect(await unknown.run(["nope"])).toBe(WAIT_EXIT_USAGE);
  });
});

test("sdd CLI routes `wait` to runWait with injected deps and lists it in --help", async () => {
  const s = scripted({ waits: [() => waitReply({ done: ["a"] })] });
  const h = harness(s.fetch);
  expect(await runCliCommand(["wait", "a"], { io: h.io, wait: h.deps })).toBe(WAIT_EXIT_DONE);
  expect(h.stdout()).toContain("done: 1");
  const help: string[] = [];
  await runCliCommand(["--help"], { io: { stdout: (t) => help.push(t), stderr: () => {} } });
  expect(help.join("")).toContain("wait [--any] [--timeout-ms N] [--json] [--url <url>] <jobId...>");
});
