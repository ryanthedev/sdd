/**
 * Tests for Phase B & C superchargers:
 * - Unified error classification (errorCode)
 * - waitAny mode & list_jobs tool + logPath surfacing
 * - Managed worktree isolation (isolation: "worktree")
 * - Orphan PID reaping (pid-registry)
 * - Quota cooldown & fallback routing on dispatch
 * - `sdd` CLI entrypoint
 */
import { afterEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { WorkUnit } from "../src/adapters/types.ts";
import { activeCooldown, clearCooldowns, parseResetDurationMs, recordCooldown } from "../src/lib/cooldown.ts";
import { classifyFailure } from "../src/lib/error-classify.ts";
import { JobStore } from "../src/lib/jobs.ts";
import { reapOrphanedPids, registerActivePid } from "../src/lib/pid-registry.ts";
import { createDispatchTool } from "../src/tools/dispatch.ts";
import { createListJobsTool } from "../src/tools/list-jobs.ts";
import { createResultTool } from "../src/tools/result.ts";
import { createRuntime } from "../src/tools/runtime.ts";
import { createStatusTool } from "../src/tools/status.ts";
import { createWaitTool } from "../src/tools/wait.ts";

const BUN = process.execPath;
const CLI_PATH = fileURLToPath(new URL("../src/cli/sdd.ts", import.meta.url));
const tmpDirs: string[] = [];
const stores: JobStore[] = [];

function freshDir(prefix = "sdd-sup-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

function newStore(opts: Partial<ConstructorParameters<typeof JobStore>[0]> = {}): JobStore {
  const store = new JobStore({ logDir: freshDir("sdd-sup-logs-"), ...opts });
  stores.push(store);
  return store;
}

afterEach(async () => {
  clearCooldowns();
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
      ((stdout) => ({ status: "done", summary: stdout, artifacts: [], raw: stdout })),
  };
}

test("classifyFailure maps common failure strings to stable error codes", () => {
  expect(classifyFailure("timed out after 5000ms")).toBe("timeout");
  expect(classifyFailure("cancelled (exit code 143)")).toBe("cancelled");
  expect(classifyFailure("spawn error: ENOENT")).toBe("spawn_error");
  expect(classifyFailure("claude output is missing the required contract marker(s)")).toBe("contract_missing");
  expect(classifyFailure("agy: QUOTA_EXHAUSTED (resets in 1h)")).toBe("quota");
  expect(classifyFailure("codex exited 1", "HTTP 429 Too Many Requests")).toBe("rate_limit");
  expect(classifyFailure("claude exited 1", "401 Unauthorized: invalid api key")).toBe("auth");
  expect(classifyFailure("codex exited 1", "Error: unknown model gpt-99")).toBe("invalid_model");
  expect(classifyFailure("grok exited 1", "503 Service Unavailable")).toBe("transient");
  expect(classifyFailure("something unexpected happened")).toBe("unknown");
});

test("wait(mode: 'any') returns as soon as the fast job completes without waiting for stragglers", async () => {
  const store = newStore();
  const fast = stubAdapter({ buildArgs: () => [BUN, "-e", "process.stdout.write('fast')"] });
  const slow = stubAdapter({ buildArgs: () => [BUN, "-e", "setInterval(() => {}, 1000)"] });

  const fastId = store.dispatch(fast, "f");
  const slowId = store.dispatch(slow, "s");

  const t0 = Date.now();
  const res = await store.wait([fastId, slowId], 5000, "any");
  expect(Date.now() - t0).toBeLessThan(2000);
  expect(res.done).toEqual([fastId]);
  expect(res.stillRunning).toEqual([slowId]);
});

test("list_jobs, status, result, and wait surface logPath and errorCode", async () => {
  const adaptersDir = freshDir("sdd-ad-");
  writeFileSync(
    join(adaptersDir, "failer.ts"),
    `export const name = "failer";
export const binary = ${JSON.stringify(BUN)};
export function buildArgs() { return [${JSON.stringify(BUN)}, "-e", "console.error('401 Unauthorized'); process.exit(1)"]; }
export function injectContract(p) { return p; }
export function parseResult(stdout, stderr, code) {
  return { status: "failed", summary: "failer exited " + code + ": " + stderr.trim(), artifacts: [], raw: stdout };
}`,
  );
  const rt = createRuntime({ adaptersDir, jobStoreOptions: { logDir: freshDir("sdd-rt-logs-") } });
  stores.push(rt.jobStore);

  const disp = await createDispatchTool(rt).handler({ adapter: "failer", prompt: "go" });
  const jobId = (disp.structuredContent as { jobId: string }).jobId;

  const waited = await createWaitTool(rt).handler({ jobIds: [jobId], timeoutMs: 5000, mode: "any" });
  const wBody = waited.structuredContent as { results: Array<{ logPath: string; errorCode?: string }> };
  expect(wBody.results[0]?.errorCode).toBe("auth");
  expect(typeof wBody.results[0]?.logPath).toBe("string");

  const st = await createStatusTool(rt).handler({ jobId });
  expect(typeof (st.structuredContent as { logPath: string }).logPath).toBe("string");

  const res = await createResultTool(rt).handler({ jobId });
  expect((res.structuredContent as { errorCode?: string }).errorCode).toBe("auth");

  const listed = await createListJobsTool(rt).handler({ state: "failed" });
  const jobs = (listed.structuredContent as { jobs: Array<{ jobId: string; errorCode?: string }> }).jobs;
  expect(jobs.length).toBe(1);
  expect(jobs[0]?.jobId).toBe(jobId);
  expect(jobs[0]?.errorCode).toBe("auth");
});

test("isolation: 'worktree' captures committed changes, uncommitted edits, and binary files, and removes worktree", async () => {
  const repo = freshDir("sdd-repo-");
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  spawnSync("git", ["config", "user.name", "Test"], { cwd: repo });
  writeFileSync(join(repo, "hello.txt"), "original\n");
  spawnSync("git", ["add", "."], { cwd: repo });
  spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

  const store = newStore();
  const writer = stubAdapter({
    buildArgs: () => [
      BUN,
      "-e",
      [
        "const fs = require('node:fs');",
        "const { spawnSync } = require('node:child_process');",
        "fs.writeFileSync('hello.txt', 'committed\\n');",
        "spawnSync('git', ['add', 'hello.txt']);",
        "spawnSync('git', ['commit', '-q', '-m', 'worker commit']);",
        "fs.writeFileSync('bin.dat', Buffer.from([0x00, 0x01, 0x02, 0xff]));",
        "process.stdout.write('ok');",
      ].join(" "),
    ],
  });

  const id = store.dispatch(writer, "edit", { cwd: repo, isolation: "worktree" });
  await store.wait([id], 5000);
  const job = store.get(id)!;

  expect(job.state).toBe("done");
  // Main repo is completely untouched!
  expect(readFileSync(join(repo, "hello.txt"), "utf8")).toBe("original\n");
  expect(existsSync(join(repo, "bin.dat"))).toBe(false);
  // Disposable worktree was cleaned up!
  expect(existsSync(job.cwd)).toBe(false);
  // Patch artifact captures BOTH the worker's commit AND the binary file!
  const patchPath = job.result!.artifacts.find((a) => a.endsWith(".patch"));
  expect(patchPath).toBeDefined();
  const patch = readFileSync(patchPath!, "utf8");
  expect(patch).toContain("-original");
  expect(patch).toContain("+committed");
  expect(patch).toContain("GIT binary patch");
});

test("reapOrphanedPids verifies OS start time: kills genuine orphan, ignores reused PID", async () => {
  const regDir = freshDir("sdd-pids-");

  // 1. Reused PID: record current process with a bogus start time and dead serverPid.
  registerActivePid(regDir, {
    jobId: "job-reused",
    pid: process.pid,
    pgid: process.pid,
    serverPid: 999_999,
    startedAt: Date.now() - 60_000,
    lstart: "Mon Jan  1 00:00:00 1990",
  });
  expect(reapOrphanedPids(regDir)).toBe(0);
  expect(readdirSync(regDir)).toEqual([]);

  // 2. Genuine detached orphan: real start time matches, dead serverPid.
  const orphan = spawn(BUN, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: "ignore",
  });
  const orphanExited = new Promise<void>((res) => orphan.once("exit", () => res()));
  try {
    registerActivePid(regDir, {
      jobId: "job-orphan",
      pid: orphan.pid!,
      pgid: orphan.pid!,
      serverPid: 999_999,
      startedAt: Date.now(),
    });
    expect(reapOrphanedPids(regDir)).toBe(1);
    await orphanExited;
    expect(readdirSync(regDir)).toEqual([]);
  } finally {
    try {
      process.kill(-orphan.pid!, "SIGKILL");
    } catch {
      /* already dead */
    }
  }
});

test("cooldown duration parsing and dispatch fallback routing work end-to-end", async () => {
  expect(parseResetDurationMs("QUOTA_EXHAUSTED, resets in 1h 30m")).toBe(90 * 60 * 1000);
  expect(parseResetDurationMs("resets in 15m")).toBe(15 * 60 * 1000);

  const adaptersDir = freshDir("sdd-fb-");
  for (const n of ["primary", "backup"]) {
    writeFileSync(
      join(adaptersDir, `${n}.ts`),
      `export const name = ${JSON.stringify(n)};
export const binary = ${JSON.stringify(BUN)};
export function buildArgs() { return [${JSON.stringify(BUN)}, "-e", "process.stdout.write('${n}')"]; }
export function injectContract(p) { return p; }
export function parseResult(stdout) { return { status: "done", summary: stdout, artifacts: [], raw: stdout }; }`,
    );
  }

  recordCooldown("primary", "QUOTA_EXHAUSTED resets in 10m");
  expect(activeCooldown("primary")).toBeDefined();

  const rt = createRuntime({ adaptersDir, jobStoreOptions: { logDir: freshDir("sdd-fb-logs-") } });
  stores.push(rt.jobStore);

  const res = await createDispatchTool(rt).handler({
    adapter: "primary",
    fallback: ["backup"],
    prompt: "hello",
  });
  const body = res.structuredContent as { jobId: string; adapter: string; routedFrom?: string };
  expect(body.adapter).toBe("backup");
  expect(body.routedFrom).toBe("primary");

  await rt.jobStore.wait([body.jobId], 5000);
  expect(rt.jobStore.get(body.jobId)?.result?.summary).toBe("backup");
});

test("sdd CLI --help and list-adapters run cleanly", async () => {
  const help = Bun.spawn([BUN, "run", CLI_PATH, "--help"], { stdout: "pipe", stderr: "pipe" });
  expect(await help.exited).toBe(0);
  expect(await new Response(help.stdout).text()).toContain("list-adapters");

  const list = Bun.spawn([BUN, "run", CLI_PATH, "list-adapters"], { stdout: "pipe", stderr: "pipe" });
  expect(await list.exited).toBe(0);
  expect(await new Response(list.stdout).text()).toContain("codex");
});
