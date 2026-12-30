/**
 * Tests for Slice 2:
 *   - Advisory review instruction presence/absence across dispatch, ensemble,
 *     session turns, and sdd/exec, with output markers kept last.
 *   - Permission-denial reporting across agy (default, image, vision), claude,
 *     codex, grok, kimi, mistral, qwen: names actual permission/tool (including
 *     read_file), includes available paths within first 300 chars, reports
 *     unparseable denials as "unknown", ignores model-authored stdout quotes,
 *     and never repeats bypass-flag hints.
 *   - No retry or fallback around a permission denial.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as agy from "../src/adapters/agy.ts";
import * as agyImage from "../src/adapters/_agy-image.ts";
import * as agyVision from "../src/adapters/_agy-vision.ts";
import * as claude from "../src/adapters/claude.ts";
import * as codex from "../src/adapters/codex.ts";
import * as grok from "../src/adapters/grok.ts";
import * as mistral from "../src/adapters/mistral.ts";
import * as qwen from "../src/adapters/qwen.ts";
import type { RunContext } from "../src/adapters/types.ts";
import { createSessionHandlers } from "../src/daemon/session.ts";
import type { DaemonExecutor } from "../src/daemon/executor.ts";
import type { HarnessDispatchInput, SessionState } from "../src/daemon/types.ts";
import { buildExecArgv } from "../src/exec/argv.ts";
import { scrubBypassHints } from "../src/lib/denial.ts";
import { classifyFailure } from "../src/lib/error-classify.ts";
import { JobStore } from "../src/lib/jobs.ts";
import { REVIEW_INSTRUCTION } from "../src/lib/review-contract.ts";
import { createDispatchTool } from "../src/tools/dispatch.ts";
import { createEnsembleTool } from "../src/tools/ensemble.ts";
import type { Runtime } from "../src/tools/runtime.ts";

const JETSKI_READ_FILE =
  'jetski: no output produced — a tool required the "read_file" permission that headless mode cannot prompt for, so it was auto-denied. Alternatively, re-run with --dangerously-skip-permissions to auto-approve all tools.\n';

const JETSKI_WRITE_FILE =
  'jetski: no output produced — a tool required the "write_file" permission that headless mode cannot prompt for, so it was auto-denied. Alternatively, re-run with --dangerously-skip-permissions to auto-approve all tools.\n';

const CTX: RunContext = {
  cwd: "/work/repo",
  opts: {
    addDir: "/work/extra",
    images: ["/work/media/a.png"],
    audio: ["/work/audio/b.wav"],
  },
  startedAtMs: Date.now(),
};

describe("denial reporting", () => {
  test("agy default, image, and vision report denied permission (incl. read_file/write_file) and available paths within 300 chars, with no bypass hint", () => {
    const def = agy.parseResult("", JETSKI_READ_FILE, 0, CTX);
    expect(def.status).toBe("failed");
    expect(def.summary.slice(0, 300)).toContain('"read_file"');
    expect(def.summary.slice(0, 300)).toContain("cwd=/work/repo");
    expect(def.summary.slice(0, 300)).toContain("addDir=/work/extra");
    expect(def.summary.slice(0, 300)).toContain("media=/work/media,/work/audio");
    expect(def.summary).not.toContain("--dangerously-skip-permissions");

    const img = agyImage.parseResult("", JETSKI_WRITE_FILE, 0, CTX);
    expect(img.status).toBe("failed");
    expect(img.summary.slice(0, 300)).toContain('"write_file"');
    expect(img.summary.slice(0, 300)).toContain("cwd=/work/repo");
    expect(img.summary).not.toContain("--dangerously-skip-permissions");

    const vis = agyVision.parseResult("", JETSKI_WRITE_FILE, 1, CTX);
    expect(vis.status).toBe("failed");
    expect(vis.summary.slice(0, 300)).toContain('"write_file"');
    expect(vis.summary.slice(0, 300)).toContain("cwd=/work/repo");
    expect(vis.summary).not.toContain("--dangerously-skip-permissions");
  });

  test("claude reports structured permission_denials and ignores model-authored stdout quotes", () => {
    const envWithDenial = JSON.stringify({
      session_id: "sess-1",
      result: "Could not complete.",
      is_error: false,
      permission_denials: [{ tool_name: "read_file", tool_use_id: "tu_1" }],
    });
    const r = claude.parseResult(envWithDenial, "", 0, CTX);
    expect(r.status).toBe("failed");
    expect(r.summary.slice(0, 300)).toContain('"read_file"');
    expect(r.summary.slice(0, 300)).toContain("cwd=/work/repo");
    expect(r.vendorSessionId).toBe("sess-1");

    // Unparseable denial entry -> "unknown", never guessed.
    const envUnknown = JSON.stringify({
      session_id: "sess-2",
      result: "Stopped.",
      is_error: true,
      permission_denials: [{ unexpected: 123 }],
    });
    const ru = claude.parseResult(envUnknown, "", 0, CTX);
    expect(ru.status).toBe("failed");
    expect(ru.summary).toContain('"unknown"');

    // Model-authored stdout quoting a denial is NOT treated as a denial.
    const quoted = JSON.stringify({
      session_id: "sess-3",
      result: 'The log said: permission denied for tool "read_file" (auto-denied).',
      is_error: false,
    });
    const rq = claude.parseResult(quoted, "", 0, CTX);
    expect(rq.status).toBe("failed");
    expect(rq.summary).toContain("missing the required contract marker");
    expect(rq.summary).not.toContain("permission denied");
  });

  test("codex, grok, mistral, and qwen report stderr denials with paths and scrub bypass hints", () => {
    const codexRes = codex.parseResult(
      "",
      'error: tool "read_file" was denied by sandbox. Try --dangerously-bypass-approvals-and-sandbox.',
      1,
      CTX,
    );
    expect(codexRes.status).toBe("failed");
    expect(codexRes.summary.slice(0, 300)).toContain('"read_file"');
    expect(codexRes.summary.slice(0, 300)).toContain("cwd=/work/repo");
    expect(codexRes.summary).not.toContain("--dangerously-bypass-approvals-and-sandbox");

    const qwenRes = qwen.parseResult("", 'Error: tool "write_file" requires user approval. Re-run with --yolo.', 1, CTX);
    expect(qwenRes.status).toBe("failed");
    expect(qwenRes.summary.slice(0, 300)).toContain('"write_file"');
    expect(qwenRes.summary).not.toContain("--yolo");

    const vibeRes = mistral.parseResult("", "Error: permission denied. Use --auto-approve to bypass.", 1, CTX);
    expect(vibeRes.status).toBe("failed");
    expect(vibeRes.summary.slice(0, 300)).toContain('"unknown"');
    expect(vibeRes.summary).not.toContain("--auto-approve");

    const grokRes = grok.parseResult("", "Error: command failed. Run with --always-approve.", 1, CTX);
    expect(grokRes.status).toBe("failed");
    expect(grokRes.summary).not.toContain("--always-approve");
  });

  test("scrubBypassHints strips every forbidden bypass flag", () => {
    const raw =
      "Failed. Alternatively, re-run with --dangerously-skip-permissions or --yolo or --auto-approve or --always-approve or --allow-dangerously-skip-permissions or --dangerously-bypass-approvals-and-sandbox or bypassPermissions or danger-full-access.";
    const clean = scrubBypassHints(raw);
    for (const flag of [
      "--dangerously-skip-permissions",
      "--allow-dangerously-skip-permissions",
      "--dangerously-bypass-approvals-and-sandbox",
      "--yolo",
      "--auto-approve",
      "--always-approve",
      "bypassPermissions",
      "danger-full-access",
    ]) {
      expect(clean).not.toContain(flag);
    }
  });

  test("permission denials never classify as retryable quota/rate_limit errors", () => {
    const r = agy.parseResult("", JETSKI_READ_FILE, 0, CTX);
    const code = classifyFailure(r.summary);
    expect(code).not.toBe("quota");
    expect(code).not.toBe("rate_limit");
    expect(code).not.toBe("transient");
  });
});

describe("advisory review instruction", () => {
  test("sdd/exec with contract: review prepends instruction and keeps output markers last; contract: none omits it", () => {
    const dir = mkdtempSync(join(tmpdir(), "sdd-review-inst-"));
    try {
      for (const harness of ["claude", "codex", "agy"] as const) {
        const rev = buildExecArgv({ harness, prompt: "Inspect src/a.ts", cwd: dir, contract: "review" });
        expect(rev.finalPrompt.startsWith(REVIEW_INSTRUCTION)).toBe(true);
        expect(rev.finalPrompt).toContain("Inspect src/a.ts");
        const marker = harness === "agy" ? "AGY_RESULT: DONE" : "VERDICT:";
        expect(rev.finalPrompt.indexOf(REVIEW_INSTRUCTION)).toBeLessThan(rev.finalPrompt.indexOf(marker));
        expect(rev.finalPrompt.lastIndexOf(marker)).toBeGreaterThan(rev.finalPrompt.indexOf("Inspect src/a.ts"));

        const raw = buildExecArgv({ harness, prompt: "Inspect src/a.ts", cwd: dir, contract: "none" });
        expect(raw.finalPrompt).toBe("Inspect src/a.ts");
        expect(raw.finalPrompt).not.toContain(REVIEW_INSTRUCTION);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("dispatch attaches review instruction ONLY for review/visual/audio/video profiles, NOT default/fast/code/spec/deep/image/vision", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sdd-dispatch-rev-"));
    try {
      const adapterSrc = `
        export const name = "claude";
        export const modalities = { image: true, audio: true, video: true };
        export function buildArgs(prompt) { return ["echo", prompt]; }
        export function injectContract(p) { return p + "\\nVERDICT: ok\\n## Findings\\nNone."; }
        export function parseResult(s) { return { status: "done", summary: s, artifacts: [], raw: s }; }
      `;
      writeFileSync(join(dir, "claude.ts"), adapterSrc, "utf8");
      const store = new JobStore({ logDir: join(dir, "logs") });
      const rt: Runtime = {
        jobStore: store,
        adaptersDir: dir,
        routerConfigPath: join(dir, "router.json"),
        routeHistoryPath: join(dir, "history.jsonl"),
      };
      const spy = spyOn(store, "dispatch").mockImplementation(() => "job-stub");
      const tool = createDispatchTool(rt);

      for (const profile of ["review", "visual", "audio", "video"]) {
        spy.mockClear();
        await tool.handler({ adapter: "claude", profile, prompt: "check file.ts" });
        expect(spy).toHaveBeenCalledTimes(1);
        const promptArg = spy.mock.calls[0]![1];
        expect(promptArg.startsWith(REVIEW_INSTRUCTION)).toBe(true);
        expect(promptArg).toContain("check file.ts");
      }

      for (const profile of ["default", "fast", "code", "spec", "deep", "image", "vision"]) {
        spy.mockClear();
        await tool.handler({ adapter: "claude", profile, prompt: "do work" });
        expect(spy).toHaveBeenCalledTimes(1);
        const promptArg = spy.mock.calls[0]![1];
        expect(promptArg).toBe("do work");
        expect(promptArg).not.toContain(REVIEW_INSTRUCTION);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ensemble always attaches review instruction", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sdd-ens-rev-"));
    try {
      for (const n of ["alpha", "beta"]) {
        writeFileSync(
          join(dir, `${n}.ts`),
          `export const name = "${n}";
           export const supportsReadOnly = true;
           export function buildArgs(prompt) { return ["echo", prompt]; }
           export function injectContract(p) { return p; }
           export function parseResult(s) { return { status: "done", summary: s, artifacts: [], raw: s }; }`,
          "utf8",
        );
      }
      const store = new JobStore({ logDir: join(dir, "logs") });
      const rt: Runtime = { jobStore: store, adaptersDir: dir };
      const spy = spyOn(store, "dispatch").mockImplementation(() => "job-stub");
      spyOn(store, "wait").mockResolvedValue({ done: ["job-stub"], stillRunning: [], unknown: [] });
      const tool = createEnsembleTool(rt);

      await tool.handler({ adapters: ["alpha", "beta"], prompt: "review diff" });
      expect(spy).toHaveBeenCalledTimes(2);
      for (const call of spy.mock.calls) {
        expect(call[1].startsWith(REVIEW_INSTRUCTION)).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("session turns attach review instruction for review/visual/audio/video profiles and omit it for code/default", async () => {
    const seen: HarnessDispatchInput[] = [];
    const exec: DaemonExecutor = {
      async route(req) {
        return { allow: true, reason: "ok", adapter: "claude", profile: req.profile ?? "default", headroomPct: 100 };
      },
      async probeLimits() {
        return {
          adapter: "claude",
          healthy: true,
          reason: "ok",
          headroomPct: 100,
          limitReached: null,
          cooldownUntilMs: null,
          probedAtMs: 1000,
          windows: [],
        };
      },
      async recordCooldown(poolKey: string, reason: string) {
        return { adapter: poolKey, reason, untilMs: 2000 };
      },
      async recordRouteCommit() {},
      async listAdapters() {
        return [];
      },
      async executeHarness(input) {
        seen.push(input);
        return {
          jobId: "j1",
          adapter: input.adapter,
          kind: input.kind ?? "default",
          status: "done",
          summary: "VERDICT: ok\n## Findings\nNone.",
          artifacts: [],
          logPath: "/tmp/j1.log",
          exitCode: 0,
          vendorSessionId: "vs-1",
          startedAtMs: 1,
          finishedAtMs: 2,
        };
      },
    };
    const handlers = createSessionHandlers(exec);

    for (const [profile, want] of [
      ["review", true],
      ["visual", true],
      ["audio", true],
      ["video", true],
      ["code", false],
      ["default", false],
    ] as const) {
      seen.length = 0;
      let state: SessionState | null = null;
      const ctx = {
        key: `sess-${profile}`,
        get: async () => state,
        set: (_k: "state", v: SessionState) => {
          state = v;
        },
        date: { now: async () => 1000 },
        rand: { uuidv4: () => "uuid-1" },
        run: async <T>(_n: string, fn: () => Promise<T>) => await fn(),
        sleep: async () => {},
      };
      await handlers.turn(ctx, { prompt: "check src/a.ts", profile });
      expect(seen).toHaveLength(1);
      expect(seen[0]!.prompt.startsWith(REVIEW_INSTRUCTION)).toBe(want);
    }
  });
});
