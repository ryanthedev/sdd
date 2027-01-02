/**
 * Comprehensive verification for Slice 3:
 *   - Exact argv across every adapter kind and `sdd/exec` harness, plus global
 *     forbidden-bypass-flag check.
 *   - Rejection of obsolete `readOnly` (true and false) across MCP stdio, HTTP
 *     `/mcp`, `/v1/*` (including nested fields), direct `JobStore.dispatch`,
 *     `sdd session turn --read-only`, `buildExecArgv`, and `execHarness`, with
 *     proof that no child was spawned.
 *   - Obsolete stored state (`router.json` profiles/targets and stored sessions)
 *     refused cleanly without mutating files/rows.
 *   - Former `readOnly` filtering no longer excludes `kimi` or `qwen`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as agy from "../src/adapters/agy.ts";
import * as claude from "../src/adapters/claude.ts";
import * as codex from "../src/adapters/codex.ts";
import * as grok from "../src/adapters/grok.ts";
import * as kimi from "../src/adapters/kimi.ts";
import * as mistral from "../src/adapters/mistral.ts";
import * as qwen from "../src/adapters/qwen.ts";
import { createHttpApiHandler } from "../src/daemon/http-api.ts";
import { createSessionHandlers, SessionError } from "../src/daemon/session.ts";
import type { DaemonExecutor } from "../src/daemon/executor.ts";
import type { SessionState } from "../src/daemon/types.ts";
import { buildExecArgv, execHarness } from "../src/exec/index.ts";
import { classifyFailure } from "../src/lib/error-classify.ts";
import { JobStore } from "../src/lib/jobs.ts";
import { READ_ONLY_REMOVED_CODE, ReadOnlyRemovedError } from "../src/lib/read-only-removed.ts";
import { createDispatchTool } from "../src/tools/dispatch.ts";
import { createEnsembleTool } from "../src/tools/ensemble.ts";
import { createRuntime, type Runtime } from "../src/tools/runtime.ts";
import { createSessionTool } from "../src/tools/session.ts";
import { createWorkflowTool } from "../src/tools/workflow.ts";
import { runCliCommand } from "../src/cli/sdd.ts";

const FORBIDDEN_FLAGS = [
  "--dangerously-skip-permissions",
  "--allow-dangerously-skip-permissions",
  "--yolo",
  "--auto-approve",
  "--always-approve",
  "bypassPermissions",
  "danger-full-access",
  "--dangerously-bypass-approvals-and-sandbox",
] as const;

const dirs: string[] = [];
const runtimes: Runtime[] = [];

function freshDir(prefix = "sdd-ro-removed-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  while (runtimes.length > 0) await runtimes.pop()!.jobStore.shutdown();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function assertNoForbiddenFlag(argv: readonly string[], label: string): void {
  for (const flag of FORBIDDEN_FLAGS) {
    expect(argv, `${label} must not contain ${flag}`).not.toContain(flag);
    for (const arg of argv) {
      expect(arg, `${label} arg must not embed ${flag}`).not.toContain(flag);
    }
  }
}

describe("exact argv and forbidden-flag check across every adapter kind and sdd/exec", () => {
  test("every agent adapter kind and sdd/exec emits exact expected argv with zero bypass flags", () => {
    const dir = freshDir();
    const img = join(dir, "pic.png");
    const aud = join(dir, "clip.wav");
    const vid = join(dir, "mov.mp4");
    const extra = join(dir, "extra");
    const outPng = join(dir, "out.png");
    const outJson = join(dir, "out.json");
    mkdirSync(extra, { recursive: true });
    writeFileSync(img, "x");
    writeFileSync(aud, "x");
    writeFileSync(vid, "x");

    const review = buildExecArgv({ harness: "codex", prompt: "p", contract: "review", cwd: dir });
    const built: Array<[string, string[]]> = [
      ["exec:codex:review", review.argv],
      ["claude:plain", claude.buildArgs("p", {})],
      ["claude:full", claude.buildArgs("p", { model: "opus", effort: "high", addDir: extra, images: [img], resumeSessionId: "s1", cwd: dir })],
      ["codex:plain", codex.buildArgs("p", {})],
      ["codex:full", codex.buildArgs("p", { model: "gpt-6.3-astra", effort: "high", serviceTier: "fast", addDir: extra, images: [img], cwd: dir })],
      ["codex:resume", codex.buildArgs("p", { resumeSessionId: "thr-1", model: "o3", cwd: dir })],
      ["codex:image", codex.capabilities.image!.buildArgs("draw", { outputPath: outPng, model: "gpt-6.3-astra", cwd: dir })],
      ["agy:plain", agy.buildArgs("p", {})],
      ["agy:full", agy.buildArgs("p", { model: "gemini-4-neon-high", addDir: extra, images: [img], audio: [aud], video: [vid], resumeSessionId: "c1", cwd: dir })],
      ["agy:image", agy.capabilities.image!.buildArgs("draw", { outputPath: outPng, model: "gemini-4-neon-high", cwd: dir })],
      ["agy:vision", agy.capabilities.vision!.buildArgs("fuse", { addDir: extra, outputPath: outJson, cwd: dir })],
      ["grok:plain", grok.buildArgs("p", {})],
      ["grok:full", grok.buildArgs("p", { model: "grok-4.5", addDir: extra, cwd: dir })],
      ["kimi:plain", kimi.buildArgs("p", {})],
      ["kimi:full", kimi.buildArgs("p", { model: "kimi-k2", addDir: extra, cwd: dir })],
      ["mistral:plain", mistral.buildArgs("p", {})],
      ["mistral:full", mistral.buildArgs("p", { addDir: extra, cwd: dir })],
      ["qwen:plain", qwen.buildArgs("p", {})],
      ["exec:claude:stream", buildExecArgv({ harness: "claude", prompt: "p", cwd: dir, model: "sonnet", effort: "high", addDir: extra, images: [img] }).argv],
      ["exec:claude:stdin", buildExecArgv({ harness: "claude", prompt: "p", cwd: dir, stdinPrompt: true, stream: false, resumeSessionId: "s1" }).argv],
      ["exec:codex:stdin", buildExecArgv({ harness: "codex", prompt: "p", cwd: dir, stdinPrompt: true }).argv],
      ["exec:codex:stream", buildExecArgv({ harness: "codex", prompt: "p", cwd: dir, model: "o3", effort: "high", addDir: extra, images: [img] }).argv],
      ["exec:codex:resume", buildExecArgv({ harness: "codex", prompt: "p", cwd: dir, resumeSessionId: "t1", stdinPrompt: true }).argv],
      ["exec:agy:stream", buildExecArgv({ harness: "agy", prompt: "p", cwd: dir, model: "gemini-4-carbon-high", addDir: extra, images: [img] }).argv],
      ["exec:agy:resume", buildExecArgv({ harness: "agy", prompt: "p", cwd: dir, resumeSessionId: "c1", stdinPrompt: true, stream: false }).argv],
    ];

    for (const [label, argv] of built) {
      assertNoForbiddenFlag(argv, label);
      if (argv[0] === "codex") {
        expect(argv).not.toContain("--sandbox");
        expect(argv).not.toContain("-s");
        for (const arg of argv) expect(arg).not.toContain("sandbox_mode");
      }
    }

    const byLabel = new Map(built);

    // Exact argv assertions for every adapter kind and sdd/exec harness case:
    expect(byLabel.get("claude:plain")).toEqual([
      "claude", "--no-session-persistence", "--output-format", "json", "-p", "p",
    ]);
    expect(byLabel.get("claude:full")).toEqual([
      "claude", "--resume", "s1", "--output-format", "json",
      "--model", "opus", "--effort", "high",
      "--add-dir", extra, "--add-dir", dir,
      "-p", `p\n\nAttached image file(s) to inspect:\n- ${img}`,
    ]);
    expect(byLabel.get("codex:plain")).toEqual([
      "codex", "exec", "--json", "p",
    ]);
    expect(byLabel.get("codex:full")).toEqual([
      "codex", "exec",
      "-m", "gpt-6.3-astra", "-c", "model_reasoning_effort=high", "-c", "service_tier=fast",
      "--add-dir", extra, "--skip-git-repo-check", "--json", "-i", img, "p",
    ]);
    expect(byLabel.get("codex:resume")).toEqual([
      "codex", "exec", "resume",
      "-m", "o3", "--skip-git-repo-check", "--json", "thr-1", "p",
    ]);
    expect(byLabel.get("codex:image")).toEqual([
      "codex", "exec", "-m", "gpt-6.3-astra", "--skip-git-repo-check", "--json",
      `draw\n\nAbsolute save path (use exactly this, save nowhere else): ${outPng}`,
    ]);
    expect(byLabel.get("agy:plain")).toEqual([
      "agy", "--sandbox", "--output-format", "json", "--print", "p",
    ]);
    expect(byLabel.get("agy:full")).toEqual([
      "agy", "--sandbox", "--model", "gemini-4-neon-high",
      "--add-dir", extra, "--add-dir", dir,
      "--output-format", "json", "--conversation", "c1",
      "--print",
      `p\n\nAttached media files (inspect natively via read_file using these exact absolute paths):\n- ${img}\n- ${aud}\n- ${vid}`,
    ]);
    expect(byLabel.get("agy:image")).toEqual([
      "agy", "--sandbox", "--model", "gemini-4-neon-high", "--print",
      `draw\n\nAbsolute save path (use exactly this, save nowhere else): ${outPng}`,
    ]);
    expect(byLabel.get("agy:vision")).toEqual([
      "agy", "--sandbox", "--add-dir", extra, "--model", "gemini-4-carbon-high", "--print",
      `fuse\n\nAbsolute save path (use exactly this, save nowhere else): ${outJson}`,
    ]);
    expect(byLabel.get("grok:plain")).toEqual(["grok", "-p", "p"]);
    expect(byLabel.get("grok:full")).toEqual(["grok", "-m", "grok-4.5", "--add-dir", extra, "-p", "p"]);
    expect(byLabel.get("kimi:plain")).toEqual(["kimi", "-p", "p"]);
    expect(byLabel.get("kimi:full")).toEqual(["kimi", "-m", "kimi-k2", "--add-dir", extra, "-p", "p"]);
    expect(byLabel.get("mistral:plain")).toEqual(["vibe", "-p", "p"]);
    expect(byLabel.get("mistral:full")).toEqual(["vibe", "--add-dir", extra, "-p", "p"]);
    expect(byLabel.get("qwen:plain")).toEqual(["qwen", "-p", "p"]);
    expect(byLabel.get("exec:claude:stream")).toEqual([
      "claude", "--no-session-persistence",
      "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--model", "sonnet", "--effort", "high",
      "--add-dir", extra, "--add-dir", dir,
      "-p", `p\n\nAttached image file(s) to inspect:\n- ${img}`,
    ]);
    expect(byLabel.get("exec:claude:stdin")).toEqual([
      "claude", "--resume", "s1", "--output-format", "json", "-p",
    ]);
    expect(byLabel.get("exec:codex:review")).toEqual(["codex", "exec", "--skip-git-repo-check", "--json", review.finalPrompt]);
    expect(byLabel.get("exec:codex:stdin")).toEqual(["codex", "exec", "--skip-git-repo-check", "--json", "-"]);
    expect(byLabel.get("exec:codex:stream")).toEqual([
      "codex", "exec", "-m", "o3", "-c", "model_reasoning_effort=high",
      "--add-dir", extra, "--skip-git-repo-check", "--json", "-i", img,
      "p",
    ]);
    expect(byLabel.get("exec:codex:resume")).toEqual([
      "codex", "exec", "resume", "--skip-git-repo-check", "--json",
      "t1", "-",
    ]);
    expect(byLabel.get("exec:agy:stream")).toEqual([
      "agy", "--sandbox", "--model", "gemini-4-carbon-high",
      "--add-dir", extra, "--add-dir", dir,
      "--output-format", "stream-json", "--print",
      `p\n\nAttached media files (inspect natively via read_file using these exact absolute paths):\n- ${img}`,
    ]);
    expect(byLabel.get("exec:agy:resume")).toEqual([
      "agy", "--sandbox", "--output-format", "json", "--conversation", "c1", "--print",
    ]);
  });
});

describe("obsolete readOnly requests fail closed with read_only_removed and zero spawns", () => {
  test("direct JobStore.dispatch throws ReadOnlyRemovedError for readOnly true and false", () => {
    const store = new JobStore({ logDir: freshDir() });
    const unit = {
      name: "stub",
      buildArgs: () => {
        throw new Error("must not be called");
      },
      injectContract: (p: string) => p,
      parseResult: (s: string) => ({ status: "done" as const, summary: s, artifacts: [], raw: s }),
    };
    for (const val of [true, false]) {
      try {
        store.dispatch(unit, "p", { readOnly: val } as Record<string, unknown>);
        throw new Error("expected throw");
      } catch (e) {
        expect(e).toBeInstanceOf(ReadOnlyRemovedError);
        expect((e as ReadOnlyRemovedError).code).toBe(READ_ONLY_REMOVED_CODE);
      }
    }
    expect(store.list()).toHaveLength(0);
  });

  test("buildExecArgv and execHarness throw TypeError when readOnly or haikuSafeReadOnly is present", async () => {
    const dir = freshDir();
    for (const bad of [{ readOnly: true }, { readOnly: false }, { haikuSafeReadOnly: true }, { haikuSafeReadOnly: false }]) {
      const opts = { harness: "claude" as const, prompt: "p", cwd: dir, ...bad } as Parameters<typeof buildExecArgv>[0];
      expect(() => buildExecArgv(opts)).toThrow(TypeError);
      await expect(execHarness(opts)).rejects.toThrow(TypeError);
    }
  });

  test("MCP tool handlers reject readOnly true/false (including nested workflow steps) before spawn", async () => {
    const dir = freshDir();
    const rt = createRuntime({ adaptersDir: dir, jobStoreOptions: { logDir: join(dir, "logs") } });
    runtimes.push(rt);

    for (const val of [true, false]) {
      const d = await createDispatchTool(rt).handler({ adapter: "claude", prompt: "p", readOnly: val } as never);
      expect(d.isError).toBe(true);
      expect(d.structuredContent?.code).toBe(READ_ONLY_REMOVED_CODE);

      const e = await createEnsembleTool(rt).handler({ adapters: ["claude", "codex"], prompt: "p", readOnly: val } as never);
      expect(e.isError).toBe(true);
      expect(e.structuredContent?.code).toBe(READ_ONLY_REMOVED_CODE);

      const s = await createSessionTool(rt).handler({ action: "turn", prompt: "p", readOnly: val } as never);
      expect(s.isError).toBe(true);
      expect(s.structuredContent?.code).toBe(READ_ONLY_REMOVED_CODE);

      const w = await createWorkflowTool(rt).handler({
        action: "start",
        steps: [{ key: "s1", kind: "dispatch", prompt: "p", readOnly: val }],
      } as never);
      expect(w.isError).toBe(true);
      expect(w.structuredContent?.code).toBe(READ_ONLY_REMOVED_CODE);
    }
    expect(rt.jobStore.list()).toHaveLength(0);
  });

  test("real stdio MCP server rejects readOnly on dispatch/ensemble/session/workflow without stripping it", async () => {
    const stateDir = freshDir("sdd-mcp-state-");
    const serverPath = join(import.meta.dir, "..", "src", "server.ts");
    const child = spawn(process.execPath, ["run", serverPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, XDG_STATE_HOME: stateDir },
    });
    const responses = new Map<number, Record<string, unknown>>();
    let buf = "";
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>();

    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      for (;;) {
        const idx = buf.indexOf("\n");
        if (idx === -1) break;
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (typeof msg.id === "number") {
          const w = waiters.get(msg.id);
          if (w) {
            waiters.delete(msg.id);
            w(msg);
          } else {
            responses.set(msg.id, msg);
          }
        }
      }
    });

    const rpc = (id: number, method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout waiting for rpc ${id} (${method})`)), 10_000);
        const done = (msg: Record<string, unknown>) => {
          clearTimeout(timer);
          resolve(msg);
        };
        if (responses.has(id)) {
          done(responses.get(id)!);
        } else {
          waiters.set(id, done);
        }
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      await rpc(1, "initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0" },
      });

      const calls: Array<[number, string, Record<string, unknown>]> = [
        [2, "dispatch", { adapter: "claude", prompt: "p", readOnly: true }],
        [3, "dispatch", { adapter: "claude", prompt: "p", readOnly: false }],
        [4, "ensemble", { adapters: ["claude", "codex"], prompt: "p", readOnly: true }],
        [5, "session", { action: "turn", prompt: "p", readOnly: false }],
        [6, "workflow", { action: "start", steps: [{ key: "k1", kind: "dispatch", prompt: "p", readOnly: true }] }],
      ];
      for (const [id, name, args] of calls) {
        const res = await rpc(id, "tools/call", { name, arguments: args });
        const result = res.result as { isError?: boolean; structuredContent?: { code?: string }; content?: Array<{ text?: string }> };
        expect(result.isError).toBe(true);
        expect(result.structuredContent?.code).toBe(READ_ONLY_REMOVED_CODE);
        expect(result.content?.[0]?.text).toContain("native harness permissions");
      }

      // Confirm zero jobs were created.
      const jobsRes = await rpc(7, "tools/call", { name: "list_jobs", arguments: {} });
      const jobs = ((jobsRes.result as { structuredContent?: { jobs?: unknown[] } }).structuredContent?.jobs ?? []);
      expect(jobs).toHaveLength(0);
    } finally {
      child.kill("SIGTERM");
      await new Promise((r) => child.once("exit", r));
    }
  });

  test("HTTP /v1/* rejects readOnly top-level and nested with 400 read_only_removed", async () => {
    const dir = freshDir();
    const rt = createRuntime({ adaptersDir: dir, jobStoreOptions: { logDir: join(dir, "logs") } });
    runtimes.push(rt);
    const handler = createHttpApiHandler({ runtime: rt });

    const requests: Array<[string, Record<string, unknown>]> = [
      ["/v1/dispatch", { adapter: "claude", prompt: "p", cwd: dir, readOnly: true }],
      ["/v1/dispatch", { adapter: "claude", prompt: "p", cwd: dir, readOnly: false }],
      ["/v1/ensemble", { adapters: ["claude", "codex"], prompt: "p", cwd: dir, readOnly: true }],
      ["/v1/sessions/s1/turn", { prompt: "p", readOnly: false }],
      ["/v1/workflows/w1/start", { steps: [{ key: "s1", kind: "dispatch", prompt: "p", readOnly: true }] }],
    ];

    for (const [path, body] of requests) {
      const req = new Request(`http://127.0.0.1:9080${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const res = await handler.handle(req);
      expect(res).not.toBeNull();
      expect(res!.status).toBe(400);
      const json = (await res!.json()) as { ok: boolean; code: string; error: string };
      expect(json.ok).toBe(false);
      expect(json.code).toBe(READ_ONLY_REMOVED_CODE);
      expect(json.error).toContain("native harness permissions");
    }
    expect(rt.jobStore.list()).toHaveLength(0);
  });

  test("sdd session turn --read-only exits 2 with explanation and starts nothing", async () => {
    let stdout = "";
    let stderr = "";
    let daemonContacted = false;
    const code = await runCliCommand(["session", "turn", "s1", "review", "--read-only"], {
      io: {
        stdout: (s: string) => { stdout += s; },
        stderr: (s: string) => { stderr += s; },
      },
      daemon: {
        createDaemonClient: () => {
          daemonContacted = true;
          throw new Error("must not contact daemon");
        },
      },
    });
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("removed");
    expect(stderr).toContain("native harness permissions");
    expect(daemonContacted).toBe(false);
  });
});

describe("obsolete stored state", () => {
  test("router.json profile or target setting readOnly is refused naming configPath; other profiles work; file never rewritten", async () => {
    const dir = freshDir();
    const cfgPath = join(dir, "router.json");
    const rawJson = JSON.stringify({
      billingTier: { alpha: "prepaid" },
      profiles: {
        legacyProfile: { readOnly: true, targets: [{ adapter: "alpha" }] },
        legacyTarget: { targets: [{ adapter: "alpha", readOnly: false }] },
        good: { targets: [{ adapter: "alpha" }] },
      },
    }, null, 2);
    writeFileSync(cfgPath, rawJson, "utf8");
    writeFileSync(
      join(dir, "alpha.ts"),
      `export const name = "alpha";
       export const binary = ${JSON.stringify(process.execPath)};
       export function buildArgs() { return [${JSON.stringify(process.execPath)}, "-e", "console.log('OK')"]; }
       export function injectContract(p) { return p; }
       export function parseResult(s) { return { status: "done", summary: s.trim(), artifacts: [], raw: s }; }`,
      "utf8",
    );

    const rt = createRuntime({
      adaptersDir: dir,
      routerConfigPath: cfgPath,
      jobStoreOptions: { logDir: join(dir, "logs") },
    });
    runtimes.push(rt);
    const dispatch = createDispatchTool(rt);

    for (const prof of ["legacyProfile", "legacyTarget"]) {
      const r = await dispatch.handler({ adapter: "auto", profile: prof, prompt: "p", cwd: dir });
      expect(r.isError).toBe(true);
      expect(r.structuredContent?.code).toBe(READ_ONLY_REMOVED_CODE);
      expect(r.content[0]?.text).toContain(cfgPath);
    }

    // Other profiles keep working.
    const ok = await dispatch.handler({ adapter: "auto", profile: "good", prompt: "p", cwd: dir });
    expect(ok.isError).toBeUndefined();

    // File is never rewritten.
    expect(readFileSync(cfgPath, "utf8")).toBe(rawJson);
  });

  test("resuming a stored session whose saved target has readOnly fails with read_only_removed and leaves row intact", async () => {
    let executed = false;
    const exec: DaemonExecutor = {
      async route() {
        throw new Error("must not route");
      },
      async probeLimits() {
        throw new Error("must not probe");
      },
      async recordCooldown() {
        throw new Error("must not cooldown");
      },
      async recordRouteCommit() {},
      async listAdapters() {
        return [];
      },
      async executeHarness() {
        executed = true;
        throw new Error("must not execute");
      },
    };
    const handlers = createSessionHandlers(exec);
    const initial: SessionState = {
      sessionId: "sess-old",
      cwd: "/repo",
      status: "active",
      currentAdapter: "claude",
      vendorSessionId: "vs-1",
      target: { adapter: "claude", ...({ readOnly: true } as Record<string, unknown>) },
      turns: [],
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    let stored: SessionState = structuredClone(initial);
    let setCalled = false;
    const ctx = {
      key: "sess-old",
      get: async () => structuredClone(stored),
      set: (_k: "state", v: SessionState) => {
        setCalled = true;
        stored = v;
      },
      date: { now: async () => 2000 },
      rand: { uuidv4: () => "u1" },
      run: async <T>(_n: string, fn: () => Promise<T>) => await fn(),
      sleep: async () => {},
    };

    try {
      await handlers.turn(ctx, { prompt: "continue" });
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(SessionError);
      expect((e as SessionError).reasonCode).toBe(READ_ONLY_REMOVED_CODE);
      expect((e as SessionError).message).toContain("Start a new session");
    }
    expect(executed).toBe(false);
    expect(setCalled).toBe(false);
    expect(stored).toEqual(initial);
  });
});

describe("compatibility: former readOnly filtering no longer excludes kimi or qwen", () => {
  test("dispatch routes to kimi and qwen on review profile without readOnly exclusion", async () => {
    const dir = freshDir();
    const cfgPath = join(dir, "router.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        billingTier: { kimi: "prepaid", qwen: "prepaid" },
        profiles: {
          review: { targets: [{ adapter: "kimi" }, { adapter: "qwen" }] },
        },
      }),
    );
    for (const n of ["kimi", "qwen"]) {
      writeFileSync(
        join(dir, `${n}.ts`),
        `export const name = ${JSON.stringify(n)};
         export const binary = ${JSON.stringify(process.execPath)};
         export function buildArgs() { return [${JSON.stringify(process.execPath)}, "-e", "console.log('VERDICT: ok\\n## Findings\\nNone.')"]; }
         export function injectContract(p) { return p; }
         export function parseResult(s) { return { status: "done", summary: s.trim(), artifacts: [], raw: s }; }`,
      );
    }
    const rt = createRuntime({
      adaptersDir: dir,
      routerConfigPath: cfgPath,
      jobStoreOptions: { logDir: join(dir, "logs") },
    });
    runtimes.push(rt);
    const dispatch = createDispatchTool(rt);

    const r1 = await dispatch.handler({ adapter: "auto", profile: "review", prompt: "check", cwd: dir });
    expect(r1.isError).toBeUndefined();
    expect(r1.structuredContent?.adapter).toBe("kimi");

    const r2 = await dispatch.handler({ adapter: "auto", profile: "review", exclude: ["kimi"], prompt: "check", cwd: dir });
    expect(r2.isError).toBeUndefined();
    expect(r2.structuredContent?.adapter).toBe("qwen");
  });

  test("obsolete default profile refuses auto/explicit default but allows explicit adapter without profile", async () => {
    const dir = freshDir();
    const cfgPath = join(dir, "router.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        billingTier: { alpha: "prepaid" },
        profiles: {
          default: { readOnly: true, targets: [{ adapter: "alpha" }] },
        },
      }),
    );
    writeFileSync(
      join(dir, "alpha.ts"),
      `export const name = "alpha";
       export const binary = ${JSON.stringify(process.execPath)};
       export function buildArgs() { return [${JSON.stringify(process.execPath)}, "-e", "console.log('OK')"]; }
       export function injectContract(p) { return p; }
       export function parseResult(s) { return { status: "done", summary: s.trim(), artifacts: [], raw: s }; }`,
    );
    const rt = createRuntime({
      adaptersDir: dir,
      routerConfigPath: cfgPath,
      jobStoreOptions: { logDir: join(dir, "logs") },
    });
    runtimes.push(rt);
    const dispatch = createDispatchTool(rt);

    const autoRes = await dispatch.handler({ adapter: "auto", prompt: "p", cwd: dir });
    expect(autoRes.isError).toBe(true);
    expect(autoRes.structuredContent?.code).toBe(READ_ONLY_REMOVED_CODE);

    const explicitDefaultRes = await dispatch.handler({ adapter: "alpha", profile: "default", prompt: "p", cwd: dir });
    expect(explicitDefaultRes.isError).toBe(true);
    expect(explicitDefaultRes.structuredContent?.code).toBe(READ_ONLY_REMOVED_CODE);

    const explicitAdapterRes = await dispatch.handler({ adapter: "alpha", prompt: "p", cwd: dir });
    expect(explicitAdapterRes.isError).toBeUndefined();
  });

  test("claude and codex do not let an earlier permission denial mask a quota or rate_limit failure", () => {
    const claudeEnvelope = JSON.stringify({
      session_id: "s1",
      is_error: true,
      result: "Rate limit exceeded (429)",
      permission_denials: [{ tool_name: "Edit" }],
    });
    const claudeRes = claude.parseResult(claudeEnvelope, "", 0);
    expect(claudeRes.status).toBe("failed");
    expect(classifyFailure(claudeRes.summary, "")).toBe("rate_limit");

    const codexJsonl = [
      JSON.stringify({ type: "thread.started", thread_id: "t1" }),
      JSON.stringify({ type: "turn.failed", error: { message: "quota exceeded for this billing period" } }),
    ].join("\n");
    const codexRes = codex.parseResult(codexJsonl, 'tool "Bash" was denied by policy\n', 1);
    expect(codexRes.status).toBe("failed");
    expect(classifyFailure(codexRes.summary, "")).toBe("quota");
  });
});

describe("sdd/exec denial reporting and bypass-hint scrubbing", () => {
  function writeStubScript(dir: string, filename: string, body: string): string {
    const p = join(dir, filename);
    writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
    return p;
  }

  test("execHarness reports agy read_file denial with available paths on exit 0 empty stdout (contract: none) and scrubs bypass hints", async () => {
    const dir = freshDir();
    const extra = join(dir, "extra");
    mkdirSync(extra, { recursive: true });
    const bin = writeStubScript(
      dir,
      "fake-agy.sh",
      `echo 'Action auto-denied: required the "read_file" permission that headless mode cannot prompt for. Re-run with --yolo to bypass.' >&2\nexit 0`,
    );
    const res = await execHarness({
      harness: "agy",
      binary: bin,
      prompt: "inspect",
      cwd: dir,
      addDir: extra,
      contract: "none",
      auditDescendants: false,
    });
    expect(res.status).toBe("failed");
    expect(res.summary.slice(0, 300)).toContain('"read_file"');
    expect(res.summary.slice(0, 300)).toContain(`cwd=${dir}`);
    expect(res.summary.slice(0, 300)).toContain(`addDir=${extra}`);
    expect(res.summary).not.toContain("--yolo");
  });

  test("execHarness reports agy read_file denial on contract: review instead of missing marker", async () => {
    const dir = freshDir();
    const bin = writeStubScript(
      dir,
      "fake-agy-review.sh",
      `echo 'Action auto-denied: required the "read_file" permission that headless mode cannot prompt for.' >&2\nexit 0`,
    );
    const res = await execHarness({
      harness: "agy",
      binary: bin,
      prompt: "inspect",
      cwd: dir,
      contract: "review",
      auditDescendants: false,
    });
    expect(res.status).toBe("failed");
    expect(res.summary.slice(0, 300)).toContain('"read_file"');
    expect(res.summary).not.toContain("missing AGY_RESULT marker");
  });

  test("execHarness scrubs bypass-flag hints from non-zero stderr without denial", async () => {
    const dir = freshDir();
    const bin = writeStubScript(
      dir,
      "fake-claude-err.sh",
      `echo 'Fatal error: try running with --dangerously-skip-permissions to continue.' >&2\nexit 1`,
    );
    const res = await execHarness({
      harness: "claude",
      binary: bin,
      prompt: "check",
      cwd: dir,
      auditDescendants: false,
    });
    expect(res.status).toBe("failed");
    expect(res.summary).not.toContain("--dangerously-skip-permissions");
  });

  test("execHarness surfaces claude permission_denials from stream-json result event", async () => {
    const dir = freshDir();
    const bin = writeStubScript(
      dir,
      "fake-claude-deny.sh",
      `printf '%s\\n' '{"type":"result","session_id":"s1","is_error":true,"result":"denied","permission_denials":[{"tool_name":"Edit"}]}'\nexit 0`,
    );
    const res = await execHarness({
      harness: "claude",
      binary: bin,
      prompt: "edit",
      cwd: dir,
      auditDescendants: false,
    });
    expect(res.status).toBe("failed");
    expect(res.summary.slice(0, 300)).toContain('"Edit"');
    expect(res.summary.slice(0, 300)).toContain(`cwd=${dir}`);
  });
});
