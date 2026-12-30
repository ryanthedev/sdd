/**
 * Unit tests for `sdd/exec` (`src/exec/`) and adapter usage-telemetry wiring.
 *
 * Covers:
 *   - Live stream decoding across claude, codex, and agy (`onEvent` / `onOutput`)
 *   - All 3 watchdog timers (`wallMs`, `idleMs`, `toolStallMs` with `tool_progress`
 *     heartbeats distinguished from stalls) + `turnEndGraceMs` post-turn reap
 *   - Large stdin prompt delivery (>130 KiB, avoiding Linux 128 KiB MAX_ARG_STRLEN)
 *   - Token & cost parsing across claude, codex, and agy + resumed-session baseline subtraction
 *   - Raw mode (`contract: "none"`) vs review mode (`contract: "review"`)
 *   - Haiku-safe read-only Claude flags
 *   - Explicit worker env hygiene (`FLOOR_WORKER=1`, `DEVICEPOOL_OWNER`, Claude toggles)
 *   - Descendant leak auditing & reaping
 *   - Adapter `parseUsage` wiring into `JobStore` ledger
 *   - Zero dependency on Restate or the HTTP daemon
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as agy from "../src/adapters/agy.ts";
import * as claude from "../src/adapters/claude.ts";
import * as codex from "../src/adapters/codex.ts";
import {
  EXEC_VERSION,
  STDIN_AUTO_THRESHOLD_BYTES,
  WORKER_ENV_ALLOWLIST,
  WatchdogController,
  buildExecArgv,
  buildExecEnv,
  createStreamDecoder,
  estimateCostUsd,
  execHarness,
  parseAgyUsage,
  parseClaudeUsage,
  parseCodexUsage,
  subtractUsageBaseline,
  toUsageRecord,
  type StreamEvent,
} from "../src/exec/index.ts";
import { JobStore } from "../src/lib/jobs.ts";
import type { LedgerInput } from "../src/lib/ledger.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "sdd-exec-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Create an executable Bun shim script in `dir` to simulate a harness binary. */
function makeFakeCli(dir: string, name: string, jsBody: string): string {
  const scriptPath = join(dir, name);
  const bunPath = process.execPath;
  writeFileSync(scriptPath, `#!${bunPath}\n${jsBody}\n`, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

describe("sdd/exec module boundaries & export", () => {
  test("exports version and has zero dependency on Restate or HTTP daemon", () => {
    expect(typeof EXEC_VERSION).toBe("string");
    expect(EXEC_VERSION.length).toBeGreaterThan(0);

    const execDir = join(import.meta.dir, "..", "src", "exec");
    for (const file of ["index.ts", "types.ts", "argv.ts", "env.ts", "stream.ts", "usage.ts", "watchdog.ts", "process.ts"]) {
      const src = readFileSync(join(execDir, file), "utf8");
      expect(src).not.toContain("@restatedev");
      expect(src).not.toContain("../daemon/");
      expect(src).not.toContain("@modelcontextprotocol");
      expect(src).not.toContain("console.log(");
    }

    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as {
      exports?: Record<string, string>;
    };
    expect(pkg.exports?.["./exec"]).toBe("./src/exec/index.ts");
  });
});

describe("argv builder: raw mode, native permissions, streaming & stdin auto-threshold", () => {
  test("claude argv emits streaming + model without bypass flags and rejects obsolete readOnly/haikuSafeReadOnly", () => {
    const dir = makeTempDir();
    const built = buildExecArgv({
      harness: "claude",
      prompt: "inspect src/index.ts",
      cwd: dir,
      model: "haiku",
    });
    expect(built.argv).not.toContain("--permission-mode");
    expect(built.argv).not.toContain("plan");
    expect(built.argv).not.toContain("--dangerously-skip-permissions");
    expect(built.argv).toContain("--output-format");
    expect(built.argv).toContain("stream-json");
    expect(built.argv).toContain("--verbose");
    expect(built.argv).toContain("--include-partial-messages");
    expect(built.argv).toContain("--model");
    expect(built.argv).toContain("haiku");
    expect(built.finalPrompt).toBe("inspect src/index.ts");
    expect(built.finalPrompt).not.toContain("VERDICT:");

    expect(() =>
      buildExecArgv({ harness: "claude", prompt: "p", cwd: dir, ...({ readOnly: true } as Record<string, unknown>) }),
    ).toThrow(TypeError);
    expect(() =>
      buildExecArgv({ harness: "claude", prompt: "p", cwd: dir, ...({ readOnly: false } as Record<string, unknown>) }),
    ).toThrow(TypeError);
    expect(() =>
      buildExecArgv({ harness: "claude", prompt: "p", cwd: dir, ...({ haikuSafeReadOnly: true } as Record<string, unknown>) }),
    ).toThrow(TypeError);
  });

  test("raw mode (contract: none) leaves prompt verbatim while contract: review injects markers", () => {
    const dir = makeTempDir();
    const rawClaude = buildExecArgv({ harness: "claude", prompt: "return JSON only", cwd: dir, contract: "none" });
    expect(rawClaude.finalPrompt).toBe("return JSON only");
    expect(rawClaude.finalPrompt).not.toContain("VERDICT:");

    const reviewClaude = buildExecArgv({ harness: "claude", prompt: "review diff", cwd: dir, contract: "review" });
    expect(reviewClaude.finalPrompt).toContain("VERDICT:");
    expect(reviewClaude.finalPrompt).toContain("## Findings");

    const reviewAgy = buildExecArgv({ harness: "agy", prompt: "review diff", cwd: dir, contract: "review" });
    expect(reviewAgy.finalPrompt).toContain("AGY_RESULT: DONE");

    const rawAgy = buildExecArgv({ harness: "agy", prompt: "raw task", cwd: dir, contract: "none" });
    expect(rawAgy.finalPrompt).toBe("raw task");
  });

  test("auto stdin prompt switches to stdin above STDIN_AUTO_THRESHOLD_BYTES (>130 KiB)", () => {
    const dir = makeTempDir();
    const largePrompt = "A".repeat(135 * 1024);
    expect(Buffer.byteLength(largePrompt, "utf8")).toBeGreaterThan(130 * 1024);
    expect(Buffer.byteLength(largePrompt, "utf8")).toBeGreaterThan(STDIN_AUTO_THRESHOLD_BYTES);

    const claudeCmd = buildExecArgv({ harness: "claude", prompt: largePrompt, cwd: dir });
    expect(claudeCmd.stdinText).toBe(largePrompt);
    expect(claudeCmd.argv.at(-1)).toBe("-p");
    expect(claudeCmd.argv).not.toContain(largePrompt);

    const codexCmd = buildExecArgv({ harness: "codex", prompt: largePrompt, cwd: dir });
    expect(codexCmd.stdinText).toBe(largePrompt);
    expect(codexCmd.argv.at(-1)).toBe("-");
    expect(codexCmd.argv).not.toContain(largePrompt);

    const agyCmd = buildExecArgv({ harness: "agy", prompt: largePrompt, cwd: dir });
    expect(agyCmd.stdinText).toBe(largePrompt);
    expect(agyCmd.argv.at(-1)).toBe("--print");
    expect(agyCmd.argv).not.toContain(largePrompt);
  });
});

describe("explicit worker env hygiene", () => {
  test("passes allowlisted FLOOR_WORKER=1, FLOOR_RUN_ID, DEVICEPOOL_OWNER, FLOOR_SCRATCH and Claude toggles", () => {
    const sourceEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/home",
      SECRET_UNRELATED_KEY: "must-not-leak",
      ANTHROPIC_API_KEY: "sk-ant-test",
      OPENAI_API_KEY: "sk-openai-leak",
      FLOOR_WORKER: "1",
    };

    const env = buildExecEnv("claude", {
      sourceEnv,
      overrides: {
        FLOOR_WORKER: "1",
        FLOOR_RUN_ID: "run_abc123",
        DEVICEPOOL_OWNER: "mini-01",
        FLOOR_SCRATCH: "/tmp/floor/scratch/run_abc123",
      },
      disableBackgroundTasks: true,
      disableAdvisorTool: true,
      forcePromptCaching5m: true,
    });

    expect(env.FLOOR_WORKER).toBe("1");
    expect(env.FLOOR_RUN_ID).toBe("run_abc123");
    expect(env.DEVICEPOOL_OWNER).toBe("mini-01");
    expect(env.FLOOR_SCRATCH).toBe("/tmp/floor/scratch/run_abc123");
    expect(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
    expect(env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL).toBe("1");
    expect(env.FORCE_PROMPT_CACHING_5M).toBe("1");
    expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-test");
    expect(env.SECRET_UNRELATED_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(WORKER_ENV_ALLOWLIST).toContain("FLOOR_WORKER");
    expect(WORKER_ENV_ALLOWLIST).toContain("DEVICEPOOL_OWNER");
  });

  test("rejects non-allowlisted override keys with TypeError", () => {
    expect(() =>
      buildExecEnv("claude", {
        sourceEnv: { PATH: "/usr/bin" },
        overrides: { LD_PRELOAD: "/tmp/evil.so" } as Record<string, string>,
      }),
    ).toThrow(TypeError);
  });
});

describe("token & cost telemetry parsing across claude, codex, and agy", () => {
  test("parses Claude stream-json result with full token breakdown and native cost", () => {
    const stdout = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "sess-1", model: "claude-sonnet-5-5" }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        session_id: "sess-1",
        is_error: false,
        num_turns: 2,
        total_cost_usd: 0.0425,
        result: "Done.",
        usage: {
          input_tokens: 1200,
          output_tokens: 450,
          cache_read_input_tokens: 8000,
          cache_creation_input_tokens: 600,
          thinking_tokens: 200,
        },
      }),
    ].join("\n");

    const usage = parseClaudeUsage(stdout);
    expect(usage).not.toBeNull();
    expect(usage!.input).toBe(1200);
    // output_tokens (450) includes thinking_tokens (200) -> split cleanly into 250 + 200
    expect(usage!.output).toBe(250);
    expect(usage!.cacheRead).toBe(8000);
    expect(usage!.cacheWrite).toBe(600);
    expect(usage!.thinking).toBe(200);
    expect(usage!.totalTokens).toBe(10250);
    expect(usage!.costUsd).toBe(0.0425);
    expect(usage!.costIsEstimate).toBe(false);
    expect(usage!.model).toBe("claude-sonnet-5-5");
    expect(usage!.turns).toBe(2);

    const record = toUsageRecord(usage);
    expect(record).toEqual({
      model: "claude-sonnet-5-5",
      calls: 2,
      items: null,
      ok: null,
      failed: null,
      inputTokens: 9800,
      outputTokens: 450,
      costUsd: 0.0425,
      costIsEstimate: false,
    });
  });

  test("parses Codex --json JSONL turns with cached & reasoning tokens and estimates USD", () => {
    const stdout = [
      JSON.stringify({ type: "thread.started", thread_id: "thr-1", model: "gpt-5-codex" }),
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 5000, cached_input_tokens: 3000, output_tokens: 800, reasoning_output_tokens: 400 },
      }),
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 2000, cached_input_tokens: 1000, output_tokens: 200, reasoning_output_tokens: 100 },
      }),
    ].join("\n");

    const usage = parseCodexUsage(stdout);
    expect(usage).not.toBeNull();
    expect(usage!.input).toBe(3000); // non-cached: (5000-3000) + (2000-1000)
    expect(usage!.cacheRead).toBe(4000);
    // output_tokens (800+200=1000) includes reasoning_output_tokens (400+100=500) -> 500 non-thinking + 500 thinking
    expect(usage!.output).toBe(500);
    expect(usage!.thinking).toBe(500);
    expect(usage!.totalTokens).toBe(8000);
    expect(usage!.turns).toBe(2);
    expect(usage!.costIsEstimate).toBe(true);
    expect(usage!.costUsd).toBeGreaterThan(0);
    expect(usage!.costUsd).toBe(
      estimateCostUsd("gpt-5-codex", { input: 3000, output: 500, cacheRead: 4000, cacheWrite: 0, thinking: 500 }),
    );
    expect(toUsageRecord(usage)?.outputTokens).toBe(1000);
  });

  test("parses repo agy 1.6.1 fixture without double-counting thinking_tokens", () => {
    const fixturePath = join(import.meta.dir, "fixtures", "agy", "agy-1.6.1-session-success.json");
    const fixtureStdout = readFileSync(fixturePath, "utf8");

    // Fixture has: input_tokens=24435, output_tokens=48, thinking_tokens=39, cache_read_tokens=0, total_tokens=24483
    // output_tokens (48) already includes thinking_tokens (39), so non-thinking output is 9 and totalTokens is 24483.
    const usage = parseAgyUsage(fixtureStdout);
    expect(usage).not.toBeNull();
    expect(usage!.input).toBe(24435);
    expect(usage!.output).toBe(9);
    expect(usage!.thinking).toBe(39);
    expect(usage!.cacheRead).toBe(0);
    expect(usage!.cacheWrite).toBe(0);
    expect(usage!.totalTokens).toBe(24483);
    expect(usage!.turns).toBe(1);

    const record = agy.parseUsage(fixtureStdout, "");
    expect(record).toEqual({
      model: null,
      calls: 1,
      items: null,
      ok: null,
      failed: null,
      inputTokens: 24435,
      outputTokens: 48,
      costUsd: null,
      costIsEstimate: true,
    });
  });

  test("parses agy cache_read_tokens without double-counting when total_tokens includes them", () => {
    const stdout = JSON.stringify({
      conversation_id: "conv-cache",
      status: "SUCCESS",
      model: "gemini-4-neon-high",
      num_turns: 1,
      response: "ok\nAGY_RESULT: DONE",
      usage: {
        input_tokens: 10000,
        output_tokens: 100,
        thinking_tokens: 40,
        cache_read_tokens: 6000,
        total_tokens: 10100,
      },
    });
    const usage = parseAgyUsage(stdout)!;
    expect(usage.input).toBe(4000);
    expect(usage.cacheRead).toBe(6000);
    expect(usage.output).toBe(60);
    expect(usage.thinking).toBe(40);
    expect(usage.totalTokens).toBe(10100);
    expect(toUsageRecord(usage)).toMatchObject({
      inputTokens: 10000,
      outputTokens: 100,
    });
  });

  test("parses AGY stream-json and JSON envelope token counts including thoughts/cache", () => {
    const stdout = JSON.stringify({
      conversation_id: "conv-99",
      status: "COMPLETED",
      model: "gemini-4-neon-high",
      num_turns: 3,
      response: "All good.\nAGY_RESULT: DONE",
      usage: {
        promptTokenCount: 4000,
        candidatesTokenCount: 900,
        cachedContentTokenCount: 1500,
        thoughtsTokenCount: 600,
      },
    });

    const usage = parseAgyUsage(stdout);
    expect(usage).not.toBeNull();
    expect(usage!.input).toBe(4000);
    expect(usage!.output).toBe(900);
    expect(usage!.cacheRead).toBe(1500);
    expect(usage!.thinking).toBe(600);
    expect(usage!.turns).toBe(3);
    expect(usage!.costIsEstimate).toBe(true);
    expect(usage!.costUsd).toBeGreaterThan(0);
  });

  test("subtracts resumed-session baseline so ledger records per-turn delta", () => {
    const cumulative = parseClaudeUsage(
      JSON.stringify({
        type: "result",
        session_id: "sess-resumed",
        num_turns: 5,
        total_cost_usd: 0.12,
        usage: {
          input_tokens: 3000,
          output_tokens: 1000,
          cache_read_input_tokens: 10000,
          cache_creation_input_tokens: 1000,
          thinking_tokens: 500,
        },
      }),
    )!;

    const delta = subtractUsageBaseline(cumulative, {
      input: 2000,
      output: 300,
      cacheRead: 7000,
      cacheWrite: 1000,
      thinking: 200,
      costUsd: 0.08,
      turns: 3,
    });

    // cumulative output_tokens=1000 with thinking_tokens=500 -> output=500, thinking=500
    expect(delta.input).toBe(1000);
    expect(delta.output).toBe(200);
    expect(delta.cacheRead).toBe(3000);
    expect(delta.cacheWrite).toBe(0);
    expect(delta.thinking).toBe(300);
    expect(delta.totalTokens).toBe(4500);
    expect(delta.costUsd).toBe(0.04);
    expect(delta.turns).toBe(2);
  });
});

describe("live stream decoding across claude, codex, and agy", () => {
  test("decodes Claude stream-json partial deltas, tool_start, tool_progress, tool_end, and result", () => {
    const events: StreamEvent[] = [];
    const decoder = createStreamDecoder("claude", (e) => events.push(e));

    const lines = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "c-1", model: "claude-haiku-5-5" }),
      JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello " } },
      }),
      JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_start", content_block: { type: "tool_use", id: "t1", name: "Read" } },
      }),
      JSON.stringify({ type: "tool_progress", tool_use_id: "t1", tool_name: "Read", elapsed_time_seconds: 1.5 }),
      JSON.stringify({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "file contents" }] },
      }),
      JSON.stringify({
        type: "result",
        session_id: "c-1",
        is_error: false,
        result: "Hello world",
        total_cost_usd: 0.005,
        usage: { input_tokens: 100, output_tokens: 50 },
      }),
    ];

    // Feed in fragmented chunks to verify line buffering.
    const joined = lines.join("\n") + "\n";
    decoder.push(joined.slice(0, 45));
    decoder.push(joined.slice(45));
    const state = decoder.finish();

    expect(events.map((e) => e.type)).toEqual([
      "init",
      "text",
      "tool_start",
      "tool_progress",
      "tool_end",
      "usage",
      "turn_end",
    ]);
    expect(state.sessionId).toBe("c-1");
    expect(state.finalText).toBe("Hello world");
    expect(state.turnEnded).toBe(true);
    expect(state.usage?.costUsd).toBe(0.005);
  });

  test("decodes Codex and AGY streams cleanly", () => {
    const codexEvents: StreamEvent[] = [];
    const codexDec = createStreamDecoder("codex", (e) => codexEvents.push(e));
    codexDec.push(
      [
        JSON.stringify({ type: "thread.started", thread_id: "th-7" }),
        JSON.stringify({ type: "item.started", item: { id: "cmd1", type: "command_execution", command: "bun test" } }),
        JSON.stringify({ type: "item.updated", item: { id: "cmd1", type: "command_execution", status: "running" } }),
        JSON.stringify({ type: "item.completed", item: { id: "cmd1", type: "command_execution", exit_code: 0 } }),
        JSON.stringify({ type: "item.completed", item: { id: "msg1", type: "agent_message", text: "All tests pass." } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 500, output_tokens: 100 } }),
      ].join("\n") + "\n",
    );
    const cState = codexDec.finish();
    expect(codexEvents.map((e) => e.type)).toEqual([
      "init",
      "tool_start",
      "tool_progress",
      "tool_end",
      "text",
      "usage",
      "turn_end",
    ]);
    expect(cState.sessionId).toBe("th-7");
    expect(cState.finalText).toBe("All tests pass.");

    const agyEvents: StreamEvent[] = [];
    const agyDec = createStreamDecoder("agy", (e) => agyEvents.push(e));
    agyDec.push(
      [
        JSON.stringify({ type: "init", conversation_id: "agy-3", model: "gemini-4-neon-high" }),
        JSON.stringify({ type: "delta", delta: "Checking..." }),
        JSON.stringify({ type: "result", conversation_id: "agy-3", status: "COMPLETED", response: "Checking... done." }),
      ].join("\n") + "\n",
    );
    const aState = agyDec.finish();
    expect(agyEvents.map((e) => e.type)).toEqual(["init", "text", "turn_end"]);
    expect(aState.sessionId).toBe("agy-3");
    expect(aState.finalText).toBe("Checking... done.");
  });
});

describe("3-limit watchdogs & turn-end grace reap", () => {
  test("WatchdogController: tool_progress heartbeats reset toolStallMs and prevent false stall", async () => {
    const reasons: string[] = [];
    const wd = new WatchdogController({ toolStallMs: 120, idleMs: 500, wallMs: 2000 }, (r) => reasons.push(r));
    wd.start();
    wd.onEvent({ type: "tool_start", toolId: "t1", toolName: "Bash" });

    // Emit heartbeats every 50ms for 200ms (longer than toolStallMs=120ms) — must NOT trigger!
    for (let i = 0; i < 4; i++) {
      await Bun.sleep(50);
      wd.onEvent({ type: "tool_progress", toolId: "t1", toolName: "Bash", elapsedMs: (i + 1) * 50 });
    }
    expect(reasons).toEqual([]);

    // Now stop sending heartbeats — tool_stall must fire.
    await Bun.sleep(180);
    expect(reasons).toEqual(["tool_stall"]);
    wd.dispose();
  });

  test("execHarness enforces wallMs watchdog", async () => {
    const dir = makeTempDir();
    const bin = makeFakeCli(
      dir,
      "fake-claude-wall",
      `
      setInterval(() => {
        process.stdout.write(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "." } } }) + "\\n");
      }, 30);
      `,
    );

    const res = await execHarness({
      harness: "claude",
      binary: bin,
      prompt: "loop forever",
      cwd: dir,
      watchdogs: { wallMs: 150, idleMs: 2000, killGraceMs: 100 },
    });

    expect(res.status).toBe("failed");
    expect(res.killReason).toBe("wall");
  });

  test("execHarness enforces idleMs watchdog on silence", async () => {
    const dir = makeTempDir();
    const bin = makeFakeCli(dir, "fake-claude-idle", `setTimeout(() => {}, 10_000);`);

    const res = await execHarness({
      harness: "claude",
      binary: bin,
      prompt: "hang silently",
      cwd: dir,
      watchdogs: { idleMs: 120, wallMs: 5000, killGraceMs: 100 },
    });

    expect(res.status).toBe("failed");
    expect(res.killReason).toBe("idle");
  });

  test("execHarness enforces toolStallMs when a tool stalls without tool_progress heartbeats", async () => {
    const dir = makeTempDir();
    const bin = makeFakeCli(
      dir,
      "fake-claude-stall",
      `
      process.stdout.write(JSON.stringify({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", id: "t1", name: "Bash" } } }) + "\\n");
      setTimeout(() => {}, 10_000);
      `,
    );

    const res = await execHarness({
      harness: "claude",
      binary: bin,
      prompt: "run tool that hangs",
      cwd: dir,
      watchdogs: { toolStallMs: 120, idleMs: 5000, wallMs: 5000, killGraceMs: 100 },
    });

    expect(res.status).toBe("failed");
    expect(res.killReason).toBe("tool_stall");
  });

  test("execHarness turnEndGraceMs reaps hanging background tasks while preserving completed turn result", async () => {
    const dir = makeTempDir();
    const bin = makeFakeCli(
      dir,
      "fake-claude-bg",
      `
      import { spawn } from "node:child_process";
      // Spawn a background descendant holding stdout open, then emit final result.
      spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "inherit" });
      process.stdout.write(JSON.stringify({
        type: "result",
        session_id: "sess-bg",
        is_error: false,
        result: "Task finished cleanly",
        total_cost_usd: 0.01,
        usage: { input_tokens: 200, output_tokens: 80 },
      }) + "\\n");
      // Keep parent alive too to simulate hanging background task.
      setTimeout(() => {}, 30000);
      `,
    );

    const res = await execHarness({
      harness: "claude",
      binary: bin,
      prompt: "do work",
      cwd: dir,
      contract: "none",
      watchdogs: { turnEndGraceMs: 150, wallMs: 5000, killGraceMs: 100 },
    });

    expect(res.status).toBe("done");
    expect(res.killReason).toBe("turn_end_grace");
    expect(res.text).toBe("Task finished cleanly");
    expect(res.sessionId).toBe("sess-bg");
    expect(res.usage?.costUsd).toBe(0.01);
  });
});

describe("end-to-end stdin large prompt (>130 KiB), env passthrough & live callbacks", () => {
  test("delivers >130 KiB prompt over stdin, passes FLOOR_WORKER=1, and streams onOutput/onEvent", async () => {
    const dir = makeTempDir();
    const largePrompt = `HEADER:${"X".repeat(135 * 1024)}:FOOTER`;
    const bin = makeFakeCli(
      dir,
      "fake-claude-stdin",
      `
      const chunks = [];
      for await (const c of process.stdin) chunks.push(c);
      const stdinText = Buffer.concat(chunks).toString("utf8");
      const summary = JSON.stringify({
        len: stdinText.length,
        startsWithHeader: stdinText.startsWith("HEADER:"),
        endsWithFooter: stdinText.endsWith(":FOOTER"),
        floorWorker: process.env.FLOOR_WORKER,
        deviceOwner: process.env.DEVICEPOOL_OWNER,
        disableBg: process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS,
      });
      process.stdout.write(JSON.stringify({
        type: "result",
        session_id: "sess-big",
        is_error: false,
        result: summary,
        total_cost_usd: 0.02,
        usage: { input_tokens: 35000, output_tokens: 50 },
      }) + "\\n");
      `,
    );

    const seenEvents: StreamEvent[] = [];
    const seenOutput: string[] = [];

    const res = await execHarness({
      harness: "claude",
      binary: bin,
      prompt: largePrompt,
      cwd: dir,
      contract: "none",
      env: {
        overrides: {
          FLOOR_WORKER: "1",
          DEVICEPOOL_OWNER: "linux-box-2",
        },
        disableBackgroundTasks: true,
      },
      onEvent: (e) => seenEvents.push(e),
      onOutput: (c) => seenOutput.push(c.text),
    });

    expect(res.status).toBe("done");
    expect(seenOutput.join("").length).toBeGreaterThan(0);
    expect(seenEvents.some((e) => e.type === "turn_end")).toBe(true);
    const parsed = JSON.parse(res.text) as Record<string, unknown>;
    expect(parsed).toEqual({
      len: largePrompt.length,
      startsWithHeader: true,
      endsWithFooter: true,
      floorWorker: "1",
      deviceOwner: "linux-box-2",
      disableBg: "1",
    });
    expect(res.usageRecord?.inputTokens).toBe(35000);
    expect(res.usageRecord?.costUsd).toBe(0.02);
  });
});

describe("sdd adapter parseUsage wiring into ledger", () => {
  test("claude, codex, and agy adapters expose parseUsage and JobStore records real usage in ledger", async () => {
    const claudeOut = JSON.stringify({
      session_id: "s1",
      is_error: false,
      result: "VERDICT: ok\n## Findings\nNone.",
      total_cost_usd: 0.015,
      usage: { input_tokens: 500, output_tokens: 120, cache_read_input_tokens: 1000 },
    });
    expect(claude.parseUsage(claudeOut, "")).toMatchObject({
      inputTokens: 1500,
      outputTokens: 120,
      costUsd: 0.015,
      costIsEstimate: false,
    });

    const codexOut = [
      JSON.stringify({ type: "thread.started", thread_id: "t1", model: "gpt-5-codex" }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "VERDICT: ok\n## Findings\nNone." } }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 2000, cached_input_tokens: 500, output_tokens: 300 } }),
    ].join("\n");
    expect(codex.parseUsage(codexOut, "")).toMatchObject({
      model: "gpt-5-codex",
      inputTokens: 2000,
      outputTokens: 300,
      costIsEstimate: true,
    });

    const agyOut = JSON.stringify({
      conversation_id: "c1",
      status: "COMPLETED",
      model: "gemini-4-neon-high",
      response: "Done\nAGY_RESULT: DONE",
      usage: { input_tokens: 1000, output_tokens: 250 },
    });
    expect(agy.parseUsage(agyOut, "")).toMatchObject({
      model: "gemini-4-neon-high",
      inputTokens: 1000,
      outputTokens: 250,
      costIsEstimate: true,
    });

    // End-to-end JobStore ledger check using claude's parseUsage.
    const dir = makeTempDir();
    const ledgerEntries: LedgerInput[] = [];
    const store = new JobStore({
      logDir: join(dir, "logs"),
      ledger: (entry) => {
        ledgerEntries.push(entry);
        return true;
      },
    });

    const jobId = store.dispatch(
      {
        name: "claude",
        kind: "default",
        buildArgs: () => [process.execPath, "-e", `console.log(${JSON.stringify(claudeOut)})`],
        injectContract: claude.injectContract,
        parseResult: claude.parseResult,
        parseUsage: claude.parseUsage,
      },
      "check",
      { cwd: dir },
    );

    await store.wait([jobId], 5000);
    const job = store.get(jobId);
    expect(job?.state).toBe("done");
    expect(job?.usage?.inputTokens).toBe(1500);
    expect(job?.usage?.costUsd).toBe(0.015);
    expect(ledgerEntries).toHaveLength(1);
    expect(ledgerEntries[0]?.usage?.inputTokens).toBe(1500);
    expect(ledgerEntries[0]?.usage?.costUsd).toBe(0.015);
  });

  test("ordinary stateless dispatches of claude, codex, and agy request structured output and record non-null ledger usage", async () => {
    // 1. Verify ordinary (stateless) buildArgs requests structured JSON output on all 3 adapters.
    const claudeArgv = claude.buildArgs("check", {});
    expect(claudeArgv).toContain("--output-format");
    expect(claudeArgv[claudeArgv.indexOf("--output-format") + 1]).toBe("json");

    const codexArgv = codex.buildArgs("check", {});
    expect(codexArgv).toContain("--json");

    const agyArgv = agy.buildArgs("check", {});
    expect(agyArgv).toContain("--output-format");
    expect(agyArgv[agyArgv.indexOf("--output-format") + 1]).toBe("json");

    // 2. End-to-end JobStore dispatch for all 3 adapters verifying buildArgs requests
    //    structured output, parseResult succeeds, and ledger records non-null usage.
    const dir = makeTempDir();
    const claudePayload = JSON.stringify({
      session_id: "c-stateless",
      is_error: false,
      result: "VERDICT: ok\n## Findings\nNone.",
      total_cost_usd: 0.012,
      usage: { input_tokens: 600, output_tokens: 120, thinking_tokens: 40 },
    });
    const codexPayload = [
      JSON.stringify({ type: "thread.started", thread_id: "t-stateless", model: "gpt-5-codex" }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "VERDICT: ok\n## Findings\nNone." } }),
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 1500, cached_input_tokens: 500, output_tokens: 200, reasoning_output_tokens: 80 },
      }),
    ].join("\n");
    const agyPayload = readFileSync(join(import.meta.dir, "fixtures", "agy", "agy-1.6.1-session-success.json"), "utf8");

    const ledgerEntries: LedgerInput[] = [];
    const store = new JobStore({
      logDir: join(dir, "logs"),
      ledger: (entry) => {
        ledgerEntries.push(entry);
        return true;
      },
    });

    const cases = [
      {
        name: "claude",
        buildArgs: (p: string, o: Record<string, unknown>) => {
          const argv = claude.buildArgs(p, o);
          expect(argv).toContain("--output-format");
          return [process.execPath, "-e", `process.stdout.write(${JSON.stringify(claudePayload)})`];
        },
        injectContract: claude.injectContract,
        parseResult: claude.parseResult,
        parseUsage: claude.parseUsage,
        expectedInput: 600,
        expectedOutput: 120,
      },
      {
        name: "codex",
        buildArgs: (p: string, o: Record<string, unknown>) => {
          const argv = codex.buildArgs(p, o);
          expect(argv).toContain("--json");
          return [process.execPath, "-e", `process.stdout.write(${JSON.stringify(codexPayload)})`];
        },
        injectContract: codex.injectContract,
        parseResult: codex.parseResult,
        parseUsage: codex.parseUsage,
        expectedInput: 1500,
        expectedOutput: 200,
      },
      {
        name: "agy",
        buildArgs: (p: string, o: Record<string, unknown>) => {
          const argv = agy.buildArgs(p, o);
          expect(argv).toContain("--output-format");
          return [process.execPath, "-e", `process.stdout.write(${JSON.stringify(agyPayload)})`];
        },
        injectContract: agy.injectContract,
        parseResult: agy.parseResult,
        parseUsage: agy.parseUsage,
        expectedInput: 24435,
        expectedOutput: 48,
      },
    ];

    const jobIds = cases.map((c) =>
      store.dispatch(
        {
          name: c.name,
          kind: "default",
          buildArgs: c.buildArgs,
          injectContract: c.injectContract,
          parseResult: c.parseResult,
          parseUsage: c.parseUsage,
        },
        "review",
        { cwd: dir },
      ),
    );

    await store.wait(jobIds, 5000);
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i]!;
      const job = store.get(jobIds[i]!);
      expect(job?.state).toBe("done");
      expect(job?.usage).not.toBeNull();
      expect(job?.usage?.inputTokens).toBe(c.expectedInput);
      expect(job?.usage?.outputTokens).toBe(c.expectedOutput);
    }
    expect(ledgerEntries).toHaveLength(3);
    for (const entry of ledgerEntries) {
      expect(entry.usage).not.toBeNull();
    }
  });

  test("outputSchema validates unwrapped model text inside real claude, codex, and agy JSON envelopes", async () => {
    const dir = makeTempDir();
    const store = new JobStore({ logDir: join(dir, "logs") });
    const schema = {
      type: "object",
      required: ["verdict", "score"],
      properties: {
        verdict: { type: "string" },
        score: { type: "integer", minimum: 1, maximum: 10 },
      },
    };

    const claudeEnvelope = JSON.stringify({
      type: "result",
      subtype: "success",
      session_id: "c-schema-1",
      is_error: false,
      result: 'Review done.\nSDD_JSON_BEGIN\n{"verdict":"ok","score":9}\nSDD_JSON_END\nVERDICT: approve\n## Findings\nNone.',
      total_cost_usd: 0.01,
      usage: { input_tokens: 100, output_tokens: 30 },
    });

    const codexJsonl = [
      JSON.stringify({ type: "thread.started", thread_id: "t-schema-1", model: "gpt-5-codex" }),
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "m1",
          type: "agent_message",
          text: 'Analysis complete.\nSDD_JSON_BEGIN\n{"verdict":"ok","score":8}\nSDD_JSON_END\nVERDICT: approve\n## Findings\nNone.',
        },
      }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 200, output_tokens: 40 } }),
    ].join("\n");

    const agyEnvelope = JSON.stringify({
      conversation_id: "a-schema-1",
      status: "COMPLETED",
      response: 'All checks passed.\nSDD_JSON_BEGIN\n{"verdict":"ok","score":7}\nSDD_JSON_END\nAGY_RESULT: DONE',
      usage: { input_tokens: 300, output_tokens: 50 },
    });

    // Unfenced non-JSON answer inside a claude JSON envelope must fail schema
    // validation instead of accidentally parsing the outer CLI envelope JSON.
    const claudeUnfencedBad = JSON.stringify({
      session_id: "c-schema-bad",
      is_error: false,
      result: "Just prose, no JSON block.\nVERDICT: approve\n## Findings\nNone.",
      verdict: "spoofed-outer-envelope",
      score: 10,
    });

    const idClaude = store.dispatch(
      {
        name: "claude",
        buildArgs: () => [process.execPath, "-e", `process.stdout.write(${JSON.stringify(claudeEnvelope)})`],
        injectContract: claude.injectContract,
        parseResult: claude.parseResult,
        parseUsage: claude.parseUsage,
      },
      "check",
      { cwd: dir, outputSchema: schema },
    );
    const idCodex = store.dispatch(
      {
        name: "codex",
        buildArgs: () => [process.execPath, "-e", `process.stdout.write(${JSON.stringify(codexJsonl)})`],
        injectContract: codex.injectContract,
        parseResult: codex.parseResult,
        parseUsage: codex.parseUsage,
      },
      "check",
      { cwd: dir, outputSchema: schema },
    );
    const idAgy = store.dispatch(
      {
        name: "agy",
        buildArgs: () => [process.execPath, "-e", `process.stdout.write(${JSON.stringify(agyEnvelope)})`],
        injectContract: agy.injectContract,
        parseResult: agy.parseResult,
        parseUsage: agy.parseUsage,
      },
      "check",
      { cwd: dir, outputSchema: schema },
    );
    const idBad = store.dispatch(
      {
        name: "claude",
        buildArgs: () => [process.execPath, "-e", `process.stdout.write(${JSON.stringify(claudeUnfencedBad)})`],
        injectContract: claude.injectContract,
        parseResult: claude.parseResult,
        parseUsage: claude.parseUsage,
      },
      "check",
      { cwd: dir, outputSchema: schema },
    );

    await store.wait([idClaude, idCodex, idAgy, idBad], 5000);

    expect(store.get(idClaude)?.state).toBe("done");
    expect(store.get(idClaude)?.result?.structuredOutput).toEqual({ verdict: "ok", score: 9 });

    expect(store.get(idCodex)?.state).toBe("done");
    expect(store.get(idCodex)?.result?.structuredOutput).toEqual({ verdict: "ok", score: 8 });

    expect(store.get(idAgy)?.state).toBe("done");
    expect(store.get(idAgy)?.result?.structuredOutput).toEqual({ verdict: "ok", score: 7 });

    expect(store.get(idBad)?.state).toBe("failed");
    expect(store.get(idBad)?.result?.errorCode).toBe("contract_missing");
    expect(store.get(idBad)?.result?.summary).toContain("outputSchema validation failed");
  });

  test("JobStore forwards dispatched opts.model to parseUsage so stdout without model id gets a real cost estimate", async () => {
    const dir = makeTempDir();
    const store = new JobStore({ logDir: join(dir, "logs") });
    const agyFixture = readFileSync(join(import.meta.dir, "fixtures", "agy", "agy-1.6.1-session-success.json"), "utf8");
    const codexNoModel = [
      JSON.stringify({ type: "thread.started", thread_id: "t-nomodel" }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "VERDICT: ok\n## Findings\nNone." } }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 4000, cached_input_tokens: 1000, output_tokens: 500 } }),
    ].join("\n");

    const idAgy = store.dispatch(
      {
        name: "agy",
        buildArgs: () => [process.execPath, "-e", `process.stdout.write(${JSON.stringify(agyFixture)})`],
        injectContract: agy.injectContract,
        parseResult: agy.parseResult,
        parseUsage: agy.parseUsage,
      },
      "check",
      { cwd: dir, model: "gemini-4-neon-high" },
    );
    const idCodex = store.dispatch(
      {
        name: "codex",
        buildArgs: () => [process.execPath, "-e", `process.stdout.write(${JSON.stringify(codexNoModel)})`],
        injectContract: codex.injectContract,
        parseResult: codex.parseResult,
        parseUsage: codex.parseUsage,
      },
      "check",
      { cwd: dir, model: "gpt-5-codex" },
    );

    await store.wait([idAgy, idCodex], 5000);

    const agyJob = store.get(idAgy);
    expect(agyJob?.state).toBe("done");
    expect(agyJob?.usage?.model).toBe("gemini-4-neon-high");
    expect(typeof agyJob?.usage?.costUsd).toBe("number");
    expect(agyJob?.usage?.costUsd).toBeGreaterThan(0);

    const codexJob = store.get(idCodex);
    expect(codexJob?.state).toBe("done");
    expect(codexJob?.usage?.model).toBe("gpt-5-codex");
    expect(typeof codexJob?.usage?.costUsd).toBe("number");
    expect(codexJob?.usage?.costUsd).toBeGreaterThan(0);
  });
});
