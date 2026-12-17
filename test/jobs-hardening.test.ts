/**
 * Production-hardening regression tests for JobStore supervision:
 * bounded output buffers, streaming UTF-8 decoding, hard timeoutMs,
 * pipe-holding grandchild drain, shutdown/dispatch races, job eviction,
 * env allowlisting, and recursive SDD_DEPTH guards.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkUnit } from "../src/adapters/types.ts";
import type { AdapterResult } from "../src/types.ts";
import { buildChildEnv, JobStore } from "../src/lib/jobs.ts";

const BUN = process.execPath;
const tmpDirs: string[] = [];
const stores: JobStore[] = [];

function freshDir(prefix = "sdd-hard-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

function newStore(opts: Partial<ConstructorParameters<typeof JobStore>[0]> = {}): JobStore {
  const store = new JobStore({ logDir: freshDir("sdd-hard-logs-"), ...opts });
  stores.push(store);
  return store;
}

afterEach(async () => {
  for (const store of stores.splice(0)) await store.shutdown();
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function stubAdapter(parts: Partial<WorkUnit> & { buildArgs: WorkUnit["buildArgs"] }): WorkUnit {
  return {
    name: parts.name ?? "stub",
    buildArgs: parts.buildArgs,
    injectContract: parts.injectContract ?? ((p) => p),
    parseResult:
      parts.parseResult ??
      ((stdout): AdapterResult => ({ status: "done", summary: stdout, artifacts: [], raw: stdout })),
    envAllowlist: parts.envAllowlist,
  };
}

test("bounded stdout buffer preserves trailing marker while full output lands in logPath", async () => {
  const store = newStore({ maxOutputChars: 512 });
  const adapter = stubAdapter({
    buildArgs: () => [
      BUN,
      "-e",
      "process.stdout.write('A'.repeat(20_000) + '\\nVERDICT: ok\\n## Findings\\nNone.\\n')",
    ],
    parseResult: (stdout) => ({
      status: stdout.includes("VERDICT: ok") ? "done" : "failed",
      summary: stdout,
      artifacts: [],
      raw: stdout,
    }),
  });

  const id = store.dispatch(adapter, "go");
  await store.wait([id], 5000);
  const job = store.get(id)!;
  expect(job.state).toBe("done");
  expect(job.result!.raw.length).toBeLessThanOrEqual(512);
  expect(job.result!.raw).toContain("VERDICT: ok");
  expect(readFileSync(job.logPath, "utf8").length).toBeGreaterThan(20_000);
});

test("streaming UTF-8 decoder does not corrupt multi-byte characters across chunks", async () => {
  const store = newStore();
  // Write a 2-byte UTF-8 char ('é' = 0xC3 0xA9) split across two separate writes.
  const adapter = stubAdapter({
    buildArgs: () => [
      BUN,
      "-e",
      "const b = Buffer.from('café\\n', 'utf8'); process.stdout.write(b.subarray(0, 4)); setTimeout(() => process.stdout.write(b.subarray(4)), 20);",
    ],
  });

  const id = store.dispatch(adapter, "utf8");
  await store.wait([id], 5000);
  const job = store.get(id)!;
  expect(job.state).toBe("done");
  expect(job.result!.raw).toBe("café\n");
  expect(job.result!.raw).not.toContain("\uFFFD");
});

test("opts.timeoutMs enforces a hard wall-clock kill on hung children", async () => {
  const store = newStore({ killGraceMs: 100 });
  const adapter = stubAdapter({
    buildArgs: () => [BUN, "-e", "setInterval(() => {}, 1000)"],
  });

  const t0 = Date.now();
  const id = store.dispatch(adapter, "hang", { timeoutMs: 200 });
  const res = await store.wait([id], 5000);
  const elapsed = Date.now() - t0;

  expect(res.done).toEqual([id]);
  expect(elapsed).toBeLessThan(3000);
  const job = store.get(id)!;
  expect(job.state).toBe("failed");
  expect(job.result!.summary).toContain("timed out after 200ms");
});

test("exit + pipe-drain grace prevents a pipe-holding descendant from hanging cancel/shutdown", async () => {
  const store = newStore({ killGraceMs: 100, pipeDrainGraceMs: 150 });
  // Child spawns a detached sleeper that inherits stdout, then child exits immediately.
  const adapter = stubAdapter({
    buildArgs: () => [
      BUN,
      "-e",
      "const { spawn } = require('node:child_process'); const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], { detached: true, stdio: ['ignore', 1, 2] }); c.unref(); process.stdout.write('DONE'); process.exit(0);",
    ],
  });

  const t0 = Date.now();
  const id = store.dispatch(adapter, "pipe-holder");
  const res = await store.wait([id], 5000);
  const elapsed = Date.now() - t0;

  expect(res.done).toEqual([id]);
  expect(elapsed).toBeLessThan(4000);
  expect(store.get(id)!.state).toBe("done");
  expect(store.get(id)!.result!.raw).toContain("DONE");
});

test("oversized timeoutMs is clamped instead of overflowing setTimeout to 1ms", async () => {
  const store = newStore();
  const adapter = stubAdapter({
    buildArgs: () => [BUN, "-e", "setTimeout(() => process.stdout.write('ok'), 50)"],
  });

  const id = store.dispatch(adapter, "clamped", { timeoutMs: 3_000_000_000 });
  await store.wait([id], 5000);
  expect(store.get(id)!.state).toBe("done");
});

test("dispatch rejects during shutdown and concurrent shutdown calls share completion", async () => {
  const store = newStore({ killGraceMs: 100 });
  const adapter = stubAdapter({
    buildArgs: () => [BUN, "-e", "setInterval(() => {}, 1000)"],
  });

  const id = store.dispatch(adapter, "run");
  const p1 = store.shutdown();
  const p2 = store.shutdown();

  expect(() => store.dispatch(adapter, "late")).toThrow(/shutting down/i);

  await Promise.all([p1, p2]);
  expect(store.get(id)!.state).toBe("failed");
});

test("maxRetainedJobs counts only terminal jobs and never evicts running jobs", async () => {
  const store = newStore({ maxRetainedJobs: 2 });
  const fast = stubAdapter({ buildArgs: () => [BUN, "-e", "process.stdout.write('ok')"] });
  const slow = stubAdapter({ buildArgs: () => [BUN, "-e", "setInterval(() => {}, 1000)"] });

  const slow1 = store.dispatch(slow, "slow1");
  const slow2 = store.dispatch(slow, "slow2");
  const id1 = store.dispatch(fast, "1");
  await store.wait([id1], 5000);
  const id2 = store.dispatch(fast, "2");
  await store.wait([id2], 5000);
  // Two running + two terminal = 2 terminal, so id1 and id2 BOTH survive.
  expect(store.get(id1)!.state).toBe("done");
  expect(store.get(id2)!.state).toBe("done");
  const id3 = store.dispatch(fast, "3");
  await store.wait([id3], 5000);

  expect(store.get(slow1)!.state).toBe("running");
  expect(store.get(slow2)!.state).toBe("running");
  expect(store.get(id1)).toBeUndefined();
  expect(store.get(id2)!.state).toBe("done");
  expect(store.get(id3)!.state).toBe("done");
});

test("buildChildEnv filters secrets to base + allowlist + SDD_EXTRA_ENV and increments SDD_DEPTH", () => {
  const fakeEnv: NodeJS.ProcessEnv = {
    PATH: "/usr/bin",
    HOME: "/Users/test",
    LC_ALL: "en_US.UTF-8",
    SDD_EXTRA_ENV: "CUSTOM_TOKEN, MY_APP_*",
    CUSTOM_TOKEN: "ok",
    MY_APP_URL: "https://internal",
    UNRELATED_DB_PASSWORD: "super-secret",
    GEMINI_API_KEY: "gem-key",
    ANTHROPIC_API_KEY: "ant-key",
  };
  const filtered = buildChildEnv(["ANTHROPIC_*", "CLAUDE_*"], 2, fakeEnv);
  expect(filtered.PATH).toBe("/usr/bin");
  expect(filtered.HOME).toBe("/Users/test");
  expect(filtered.LC_ALL).toBe("en_US.UTF-8");
  expect(filtered.ANTHROPIC_API_KEY).toBe("ant-key");
  expect(filtered.CUSTOM_TOKEN).toBe("ok");
  expect(filtered.MY_APP_URL).toBe("https://internal");
  expect(filtered.UNRELATED_DB_PASSWORD).toBeUndefined();
  expect(filtered.GEMINI_API_KEY).toBeUndefined();
  expect(filtered.SDD_DEPTH).toBe("2");
});

test("SDD_DEPTH limit prevents unbounded recursive nesting", () => {
  const prev = process.env.SDD_DEPTH;
  process.env.SDD_DEPTH = "3";
  try {
    const store = newStore({ maxDepth: 3 });
    const adapter = stubAdapter({ buildArgs: () => [BUN, "-e", ""] });
    expect(() => store.dispatch(adapter, "nested")).toThrow(/depth limit/i);
  } finally {
    if (prev === undefined) delete process.env.SDD_DEPTH;
    else process.env.SDD_DEPTH = prev;
  }
});
