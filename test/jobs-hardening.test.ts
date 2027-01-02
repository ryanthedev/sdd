/**
 * Production-hardening regression tests for JobStore supervision:
 * bounded output buffers, streaming UTF-8 decoding, hard timeoutMs,
 * pipe-holding grandchild drain, shutdown/dispatch races, job eviction,
 * env allowlisting, and recursive SDD_DEPTH guards.
 */
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkUnit } from "../src/adapters/types.ts";
import type { AdapterResult } from "../src/types.ts";
import { buildChildEnv, JobStore, type JobEvent } from "../src/lib/jobs.ts";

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

test("a timed-out or cancelled job keeps the adapter's recovery note in its summary; a throwing one changes nothing", async () => {
  const store = newStore();
  const hang = (terminatedNote: WorkUnit["terminatedNote"]): WorkUnit => ({
    ...stubAdapter({ buildArgs: () => [BUN, "-e", "console.log('ID:42'); setInterval(() => {}, 1000)"] }),
    terminatedNote,
  });
  const note = (stdout: string) => (stdout.includes("ID:42") ? "request 42" : undefined);
  const timed = store.dispatch(hang(note), "hang", { timeoutMs: 1000 });
  const throwing = store.dispatch(hang(() => { throw new Error("bad note"); }), "hang", { timeoutMs: 200 });
  const cancelled = store.dispatch(hang(note), "hang");
  for (let i = 0; i < 100 && !readFileSync(store.get(cancelled)!.logPath, { encoding: "utf8", flag: "a+" }).includes("ID:42"); i++) await Bun.sleep(20);
  await store.cancel(cancelled);
  await store.wait([timed, throwing], 5000);
  expect(store.get(timed)!.result).toMatchObject({ errorCode: "timeout", summary: "timed out after 1000ms; request 42" });
  expect(store.get(throwing)!.result!.summary).toBe("timed out after 200ms");
  expect(store.get(cancelled)!.result!.summary).toMatch(/^terminated by signal SIG\w+; request 42$/);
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

test("buildChildEnv loads allowlisted secrets from 0600 user .env without leaking others", () => {
  const dir = mkdtempSync(join(tmpdir(), "sdd-dotenv-"));
  const file = join(dir, ".env");
  try {
    writeFileSync(file, "FAL_KEY=fal-secret\nGEMINI_API_KEY=gem-secret\nUNRELATED=nope\n", { mode: 0o600 });
    chmodSync(file, 0o600);
    const out = buildChildEnv(["FAL_KEY"], 1, { PATH: "/usr/bin", FAL_KEY: undefined }, file);
    expect(out.FAL_KEY).toBe("fal-secret");
    expect(out.GEMINI_API_KEY).toBeUndefined();
    expect(out.UNRELATED).toBeUndefined();

    // Explicit sourceEnv wins over .env
    const override = buildChildEnv(["FAL_KEY"], 1, { PATH: "/usr/bin", FAL_KEY: "from-env" }, file);
    expect(override.FAL_KEY).toBe("from-env");

    // Loose permissions (group/world writable) are ignored
    chmodSync(file, 0o664);
    const ignored = buildChildEnv(["FAL_KEY"], 1, { PATH: "/usr/bin" }, file);
    expect(ignored.FAL_KEY).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

const unit: WorkUnit = {
  name: "stub",
  injectContract: (p) => p,
  buildArgs: () => ["/bin/sh", "-c", 'echo "$SDD_DEPTH"; echo secret >&2'],
  parseResult: (raw, stderr) => ({ status: "done", summary: stderr, raw, artifacts: ["/secret/path"] }),
};

test("depth takes the higher source, rejects invalid numbers and propagates to children", async () => {
  const jobs = newStore();
  const prior = process.env.SDD_DEPTH;
  try {
    process.env.SDD_DEPTH = "1";
    expect(() => jobs.dispatch(unit, "", { callerDepth: 3 })).toThrow(/depth/);
    const id = jobs.dispatch(unit, "", { callerDepth: 2 });
    await jobs.wait([id]);
    expect(jobs.get(id)?.result?.raw.trim()).toBe("3");
    process.env.SDD_DEPTH = "3";
    for (const callerDepth of [0, 1, NaN]) expect(() => jobs.dispatch(unit, "", { callerDepth })).toThrow(/depth/i);
  } finally {
    if (prior === undefined) delete process.env.SDD_DEPTH;
    else process.env.SDD_DEPTH = prior;
  }
});

test("keyed retries reuse running and finished jobs, including reordered nested options", async () => {
  const jobs = newStore();
  const opts = { idempotencyKey: "secret", extra: { a: 1, b: 2 } };
  expect(() => jobs.dispatch({ ...unit, buildArgs: () => [] }, "p", opts)).toThrow(/argv/);
  const id = jobs.dispatch(unit, "p", opts);
  expect(jobs.dispatch(unit, "p", { extra: { b: 2, a: 1 }, idempotencyKey: "secret" })).toBe(id);
  expect(() => jobs.dispatch(unit, "other", opts)).toThrow(/conflict/i);
  expect(() => jobs.dispatch({ ...unit, kind: "image" }, "p", opts)).toThrow(/conflict/i);
  expect(() => jobs.dispatch(unit, "p", { ...opts, serviceTier: "fast" })).toThrow(/conflict/i);
  await jobs.wait([id]);
  expect(jobs.dispatch(unit, "p", opts)).toBe(id);
  expect(jobs.eventsSince(0).events).toHaveLength(2);
  expect(jobs.dispatch(unit, "p")).not.toBe(id);
});

test("key capacity protects active requests and releases settled entries", async () => {
  const jobs = newStore({ maxIdempotencyKeys: 1 });
  const send = (idempotencyKey: string) => jobs.dispatch(unit, "", { idempotencyKey });
  const first = send("a");
  expect(() => send("b")).toThrow(/capacity/);
  expect(send("a")).toBe(first);
  await jobs.wait([first]);
  await jobs.wait([send("b")]);
  expect(send("a")).not.toBe(first);
});

test("live and replay events are immutable metadata only, ordered and scoped per instance", async () => {
  const jobs = newStore({ eventBufferSize: 3 });
  expect(jobs.instanceId).toMatch(/^[a-f0-9-]{36}$/);
  expect(newStore().instanceId).not.toBe(jobs.instanceId);
  const seen: JobEvent[] = [];
  const stopBad = jobs.subscribe(() => { throw new Error("listener"); });
  const stop = jobs.subscribe((event) => seen.push(event));
  const id = jobs.dispatch(unit, "secret", { idempotencyKey: "secret" });
  await jobs.wait([id]);
  const common = { instanceId: jobs.instanceId, jobId: id, adapter: "stub", kind: "default" };
  expect(seen).toEqual([
    { ...common, seq: 1, event: "job.started", status: "running", timestamp: jobs.get(id)!.createdAt },
    { ...common, seq: 2, event: "job.completed", status: "done", timestamp: jobs.get(id)!.finishedAt!, durationMs: expect.any(Number) },
  ]);
  expect(Object.isFrozen(seen[0])).toBe(true);
  expect(jobs.eventsSince(0)).toEqual({ instanceId: jobs.instanceId, events: seen, overflow: false });
  stop();
  stopBad();
  const second = jobs.dispatch(unit, "secret");
  await jobs.wait([second]);
  expect(seen).toHaveLength(2);
  expect(jobs.eventsSince(0).overflow).toBe(true);
  expect(jobs.eventsSince(1).overflow).toBe(false);
  expect(jobs.eventsSince(0).events.map(e => e.seq)).toEqual([2, 3, 4]);
  expect(jobs.eventsSince(4).events).toEqual([]);
});

test("capture failure supersedes adapter success before completion is published", async () => {
  const jobs = newStore();
  const cwd = freshDir();
  for (const args of [["init", "-q"], ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "init"]]) {
    expect(Bun.spawnSync(["git", ...args], { cwd }).exitCode).toBe(0);
  }
  const id = jobs.dispatch({ ...unit, buildArgs: () => ["/bin/sh", "-c", "mv .git broken"] }, "", { cwd, isolation: "worktree" });
  tmpDirs.push(jobs.get(id)!.cwd);
  await jobs.wait([id]);
  expect(jobs.get(id)?.result?.summary).toContain("worktree patch capture failed");
  const events = jobs.eventsSince(1).events;
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ event: "job.completed", status: "failed", errorCode: "unknown" });
  expect(JSON.stringify(events)).not.toContain("/");
});

test("evicting a job also expires its key even when the caller reuses the options object", async () => {
  const jobs = newStore({ maxRetainedJobs: 1 });
  const opts = { idempotencyKey: "first" };
  const first = jobs.dispatch(unit, "p", opts);
  await jobs.wait([first]);
  opts.idempotencyKey = "second";
  await jobs.wait([jobs.dispatch(unit, "p", opts)]);
  expect(jobs.get(first)).toBeUndefined();
  expect(jobs.dispatch(unit, "p", { idempotencyKey: "first" })).not.toBe(first);
});

test("paths cannot enter the event stream through adapter identifiers", () => {
  const jobs = newStore();
  for (const adapter of [{ ...unit, name: "/tmp/secret" }, { ...unit, kind: "private/file" }]) {
    expect(() => jobs.dispatch(adapter, "p")).toThrow(/identifier/);
  }
  expect(jobs.eventsSince(0).events).toEqual([]);
});
