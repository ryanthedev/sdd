/**
 * Centralized credit-router, Claude cli-stdout quota probe, rolling 24h pacing,
 * cross-process cooldown persistence, `gate` MCP tool, smart `dispatch` auto/fallback
 * routing, and `sdd gate` / `sdd route` CLI tests.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as claude from "../src/adapters/claude.ts";
import * as codex from "../src/adapters/codex.ts";
import { discoverAdapters } from "../src/adapters/discover.ts";
import {
  activeCooldown,
  allActiveCooldowns,
  clearCooldowns,
  parseResetDurationMs,
  recordCooldown,
} from "../src/lib/cooldown.ts";
import {
  appendQuotaSample,
  compareAccounts,
  type CandidateEvaluation,
  selectCodexWindows,
  DEFAULT_ROUTER_CONFIG,
  evaluateCandidate,
  evaluateGate,
  loadRouterConfig,
  mergeRouterConfig,
  type QuotaSample,
  readQuotaSamples,
  readPacingSamples,
  usedInWindow,
} from "../src/lib/credit-policy.ts";
import { clearLimitsCache, readAdapterLimits } from "../src/lib/limits.ts";
import { createDispatchTool } from "../src/tools/dispatch.ts";
import { createGateTool, formatGateDecision } from "../src/tools/gate.ts";
import { createRuntime } from "../src/tools/runtime.ts";

const tempDirs: string[] = [];
function freshDir(prefix = "sdd-credit-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearCooldowns();
  clearLimitsCache();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("claude cli-stdout quota probe", () => {
  test("parseLimits handles live claude /usage output including intermediate 'day X of 7' chip", () => {
    const sample = [
      "You are currently using your subscription to power your Claude Code usage",
      "",
      "Current week (all models): 3% used · day 4 of 7 · resets Dec 23 at 8am (America/Chicago)",
      "Current week (Fable): 12.5% used · resets Dec 23 at 8am (America/Chicago)",
      "",
      "Last 24h · 523 requests · 22 sessions",
    ].join("\n");

    const parsed = claude.parseLimits(sample);
    expect(parsed.plan).toBe("subscription");
    expect(parsed.limitReached).toBeNull();
    expect(parsed.windows).toHaveLength(2);
    expect(parsed.windows[0]!.name).toBe("weekly");
    expect(parsed.windows[0]!.usedPercent).toBe(3);
    expect(parsed.windows[0]!.windowMinutes).toBe(10080);
    expect(typeof parsed.windows[0]!.resetsAt).toBe("number");
    expect(parsed.windows[1]!.name).toBe("weekly-fable");
    expect(parsed.windows[1]!.usedPercent).toBe(12.5);
  });

  test("parseLimits marks limitReached at 100% and degrades cleanly on junk", () => {
    const full = claude.parseLimits("Current week (all models): 100% used · resets Dec 23 at 8am (UTC)");
    expect(full.limitReached).toBe("weekly");
    expect(full.windows[0]!.usedPercent).toBe(100);

    for (const junk of [null, undefined, 42, {}, "", "random text"]) {
      const res = claude.parseLimits(junk);
      expect(res.windows).toEqual([]);
      expect(res.limitReached).toBeNull();
    }
  });

  test("readAdapterLimits executes cli-stdout transport, handles non-zero exit, and enforces timeout", async () => {
    const okAdapter = {
      name: "fake-claude",
      readLimits: {
        transport: "cli-stdout" as const,
        binary: process.execPath,
        args: ["-e", 'console.log("Current week (all models): 18% used · resets Dec 23 at 8am (UTC)")'],
      },
      parseLimits: claude.parseLimits,
    };
    const r = await readAdapterLimits(okAdapter, { refresh: true });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.snapshot.windows[0]!.usedPercent).toBe(18);
    }

    const failAdapter = {
      name: "fake-claude-fail",
      readLimits: {
        transport: "cli-stdout" as const,
        binary: process.execPath,
        args: ["-e", 'console.error("not logged in"); process.exit(1)'],
      },
      parseLimits: claude.parseLimits,
    };
    const f = await readAdapterLimits(failAdapter, { refresh: true });
    expect(f.ok).toBe(false);
    if (!f.ok) expect(f.error).toContain("not logged in");

    const hangAdapter = {
      name: "fake-claude-hang",
      readLimits: {
        transport: "cli-stdout" as const,
        binary: process.execPath,
        args: ["-e", "setTimeout(() => {}, 60_000)"],
      },
      parseLimits: claude.parseLimits,
    };
    const h = await readAdapterLimits(hangAdapter, { refresh: true, timeoutMs: 150 });
    expect(h.ok).toBe(false);
    if (!h.ok) expect(h.error).toContain("within 150ms");
  });

  test("discoverAdapters accepts cli-stdout readLimits probes", () => {
    const dir = freshDir("sdd-disc-");
    writeFileSync(
      join(dir, "cli-lim.ts"),
      `export const name = "cli-lim";
export const readLimits = { transport: "cli-stdout", binary: "echo", args: ["hi"] };
export function parseLimits() { return { plan: null, windows: [], credits: null, limitReached: null }; }
export function buildArgs(p) { return ["echo", p]; }
export function injectContract(p) { return p; }
export function parseResult(s) { return { status: "done", summary: s, artifacts: [], raw: s }; }
`,
    );
    const found = discoverAdapters(dir);
    expect(found).toHaveLength(1);
    expect(found[0]!.readLimits?.transport).toBe("cli-stdout");
  });
});

describe("cross-process cooldown persistence", () => {
  test("persists active cooldowns to disk and prunes expired ones", () => {
    const dir = freshDir("sdd-cd-");
    const store = join(dir, "cooldowns.json");
    const t0 = 1_700_000_000_000;

    recordCooldown("agy", "QUOTA_EXHAUSTED resets in 30m", undefined, store, t0);
    expect(activeCooldown("agy", store, t0 + 5_000)?.reason).toContain("QUOTA_EXHAUSTED");
    expect(Object.keys(allActiveCooldowns(store, t0 + 5_000))).toEqual(["agy"]);

    // After 31m, expired
    expect(activeCooldown("agy", store, t0 + 31 * 60_000)).toBeUndefined();
    expect(allActiveCooldowns(store, t0 + 31 * 60_000)).toEqual({});
  });
});

describe("credit-policy pacing & routing", () => {
  test("usedInWindow tracks rolling 24h rise and resets on weekly drop or reset-date jump", () => {
    const now = 1_700_100_000;
    const samples: QuotaSample[] = [
      // Before weekly reset
      { t: now - 20 * 3600, adapter: "claude", windows: { weekly: { pct: 85, resetsAt: now - 10 * 3600 } } },
      // Reset happened (drop >= 10 pts)
      { t: now - 10 * 3600, adapter: "claude", windows: { weekly: { pct: 2, resetsAt: now + 6 * 86400 } } },
      { t: now - 4 * 3600, adapter: "claude", windows: { weekly: { pct: 9, resetsAt: now + 6 * 86400 } } },
      { t: now - 60, adapter: "claude", windows: { weekly: { pct: 15, resetsAt: now + 6 * 86400 } } },
    ];
    // Rise since reset: 15 - 2 = 13 (pre-reset 85% ignored)
    expect(usedInWindow(samples, "claude", "weekly", now, 86_400)).toBe(13);

    // Straddling window edge uses last sample before window start
    const straddle: QuotaSample[] = [
      { t: now - 30 * 3600, adapter: "claude", windows: { weekly: { pct: 10, resetsAt: now + 5 * 86400 } } },
      { t: now - 1 * 3600, adapter: "claude", windows: { weekly: { pct: 24, resetsAt: now + 5 * 86400 } } },
    ];
    expect(usedInWindow(straddle, "claude", "weekly", now, 86_400)).toBe(14);
  });

  test("evaluateGate returns Floor-compatible SHIFT recommendation when Claude is tight and Codex has headroom", () => {
    const nowMs = 1_700_100_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const samples: QuotaSample[] = [
      { t: nowSec - 12 * 3600, adapter: "claude", windows: { weekly: { pct: 55, resetsAt: nowSec + 3 * 86400 } } },
    ];

    const decision = evaluateGate({
      preferredAdapter: "claude",
      task: "code",
      samples,
      config: DEFAULT_ROUTER_CONFIG,
      nowMs,
      observations: [
        {
          adapter: "claude",
          binaryPresent: true,
          snapshot: {
            adapter: "claude",
            fetchedAt: nowMs,
            plan: "subscription",
            windows: [{ name: "weekly", usedPercent: 70, windowMinutes: 10080, resetsAt: nowSec + 3 * 86400 }],
            credits: null,
            limitReached: null,
            individualLimit: null,
            spendControlReached: null,
            resetCredits: null,
          },
        },
        {
          adapter: "codex",
          binaryPresent: true,
          snapshot: {
            adapter: "codex",
            fetchedAt: nowMs,
            plan: "pro",
            windows: [
              { name: "5h", usedPercent: 10, windowMinutes: 300, resetsAt: nowSec + 10000 },
              { name: "weekly", usedPercent: 18, windowMinutes: 10080, resetsAt: nowSec + 4 * 86400 },
            ],
            credits: null,
            limitReached: null,
            individualLimit: null,
            spendControlReached: null,
            resetCredits: null,
          },
        },
      ],
    });

    // Claude at 70% weekly + 15% 24h rise (>= 70% of 20% burst) -> tight, still RUN, recommends shift to codex
    expect(decision.allow).toBe(true);
    expect(decision.decision).toBe("RUN");
    expect(decision.recommendedAdapter).toBe("codex");
    expect(decision.shiftAdvisory?.on).toBe(true);
    // Floor compatibility: never emit a non-string `shift` property that collides with `recommendedAdapter ?? shift`
    expect((decision as unknown as Record<string, unknown>).shift).toBeUndefined();
  });

  test("evaluateGate returns STOP and fallback recommendation when preferred adapter exceeds hard stop", () => {
    const nowMs = 1_700_100_000_000;
    const nowSec = Math.floor(nowMs / 1000);

    const decision = evaluateGate({
      preferredAdapter: "claude",
      samples: [],
      config: DEFAULT_ROUTER_CONFIG,
      nowMs,
      observations: [
        {
          adapter: "claude",
          binaryPresent: true,
          snapshot: {
            adapter: "claude",
            fetchedAt: nowMs,
            plan: "subscription",
            windows: [{ name: "weekly", usedPercent: 92, windowMinutes: 10080, resetsAt: nowSec + 86400 }],
            credits: null,
            limitReached: null,
            individualLimit: null,
            spendControlReached: null,
            resetCredits: null,
          },
        },
        {
          adapter: "codex",
          binaryPresent: true,
          snapshot: {
            adapter: "codex",
            fetchedAt: nowMs,
            plan: "pro",
            windows: [
              { name: "5h", usedPercent: 20, windowMinutes: 300, resetsAt: nowSec + 10000 },
              { name: "weekly", usedPercent: 25, windowMinutes: 10080, resetsAt: nowSec + 4 * 86400 },
            ],
            credits: null,
            limitReached: null,
            individualLimit: null,
            spendControlReached: null,
            resetCredits: null,
          },
        },
      ],
    });

    expect(decision.allow).toBe(false);
    expect(decision.decision).toBe("STOP");
    expect(decision.recommendedAdapter).toBe("codex");
    expect(decision.reason).toContain("shift to codex");
  });

  test("auto-route respects prepaid-first (never auto-spills into metered grok unless allowMetered:true)", () => {
    const nowMs = 1_700_100_000_000;
    const obs = [
      { adapter: "claude", binaryPresent: false },
      { adapter: "codex", binaryPresent: true, cooldown: { untilMs: nowMs + 60_000, reason: "limit" } },
      { adapter: "grok", binaryPresent: true },
    ];

    const prepaidOnly = evaluateGate({
      preferredAdapter: "auto",
      observations: obs,
      samples: [],
      config: DEFAULT_ROUTER_CONFIG,
      allowMetered: false,
      nowMs,
    });
    expect(prepaidOnly.allow).toBe(false);

    const withMetered = evaluateGate({
      preferredAdapter: "auto",
      observations: obs,
      samples: [],
      config: DEFAULT_ROUTER_CONFIG,
      allowMetered: true,
      nowMs,
    });
    expect(withMetered.allow).toBe(true);
    expect(withMetered.recommendedAdapter).toBe("grok");
  });

  test("codex bucket-named windows (e.g. 'codex' 7d) compute headroom and enforce weeklyHardStop", () => {
    const nowMs = 1_700_100_000_000;
    const okEv = evaluateCandidate(
      {
        adapter: "codex",
        binaryPresent: true,
        snapshot: {
          adapter: "codex",
          fetchedAt: nowMs,
          plan: "prolite",
          windows: [{ name: "codex", usedPercent: 6, windowMinutes: 10080, resetsAt: null }],
          credits: null,
          limitReached: null,
          individualLimit: null,
          spendControlReached: null,
          resetCredits: null,
        },
      },
      [],
      DEFAULT_ROUTER_CONFIG,
      nowMs,
    );
    expect(okEv.healthy).toBe(true);
    expect(okEv.headroomPct).toBe(94);
    expect(okEv.reason).toBe("ok (codex 6%)");

    const stopEv = evaluateCandidate(
      {
        adapter: "codex",
        binaryPresent: true,
        snapshot: {
          adapter: "codex",
          fetchedAt: nowMs,
          plan: "prolite",
          windows: [{ name: "codex", usedPercent: 92, windowMinutes: 10080, resetsAt: null }],
          credits: null,
          limitReached: null,
          individualLimit: null,
          spendControlReached: null,
          resetCredits: null,
        },
      },
      [],
      DEFAULT_ROUTER_CONFIG,
      nowMs,
    );
    expect(stopEv.healthy).toBe(false);
    expect(stopEv.status).toBe("STOP");
    expect(stopEv.headroomPct).toBe(8);
  });

  test("router config disabled/enabled and quota-sample JSONL persistence work safely", () => {
    const dir = freshDir("sdd-rcfg-");
    const cfgPath = join(dir, "router.json");
    writeFileSync(cfgPath, JSON.stringify({ disabled: ["mistral"], routeOrder: { spec: ["agy", "claude"] } }));
    const cfg = loadRouterConfig(cfgPath);
    expect(cfg.disabled).toEqual(["mistral"]);
    expect(cfg.routeOrder.spec).toEqual(["agy", "claude"]);

    const ev = evaluateCandidate({ adapter: "mistral", binaryPresent: true }, [], cfg, Date.now());
    expect(ev.healthy).toBe(false);
    expect(ev.status).toBe("DISABLED");

    // Malformed config degrades safely
    const badPath = join(dir, "bad.json");
    writeFileSync(badPath, "{not-json");
    expect(loadRouterConfig(badPath)).toEqual(mergeRouterConfig(null));

    // Quota samples append + dedupe within 60s
    const samplesPath = join(dir, "quota-samples.jsonl");
    const t = Date.now();
    const snap = {
      adapter: "claude",
      fetchedAt: t,
      plan: "subscription",
      windows: [{ name: "weekly", usedPercent: 5, windowMinutes: 10080, resetsAt: null }],
      credits: null,
      limitReached: null,
      individualLimit: null,
      spendControlReached: null,
      resetCredits: null,
    };
    appendQuotaSample(snap, samplesPath);
    appendQuotaSample({ ...snap, fetchedAt: t + 10_000 }, samplesPath); // deduped
    appendQuotaSample({ ...snap, fetchedAt: t + 120_000, windows: [{ name: "weekly", usedPercent: 7, windowMinutes: 10080, resetsAt: null }] }, samplesPath);
    const loaded = readQuotaSamples(samplesPath);
    expect(loaded).toHaveLength(2);
    expect(loaded[1]!.windows.weekly?.pct).toBe(7);
  });
});

describe("gate tool, dispatch auto/fallback routing, and CLI", () => {
  test("dispatch(adapter:'auto') and fallback skip disabled/stopped adapters and respect readOnly", async () => {
    const dir = freshDir("sdd-dispatch-auto-");
    const adaptersDir = join(dir, "adapters");
    const cfgPath = join(dir, "router.json");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(adaptersDir);

    // Adapter A: supports readOnly, but disabled in router.json
    writeFileSync(
      join(adaptersDir, "alpha.ts"),
      `export const name = "alpha";
export const binary = ${JSON.stringify(process.execPath)};
export const supportsReadOnly = true;
export function buildArgs(p) { return [${JSON.stringify(process.execPath)}, "-e", "console.log('OK')"]; }
export function injectContract(p) { return p; }
export function parseResult(s) { return { status: "done", summary: s.trim(), artifacts: [], raw: s }; }
`,
    );
    // Adapter B: healthy, does NOT support readOnly
    writeFileSync(
      join(adaptersDir, "beta.ts"),
      `export const name = "beta";
export const binary = ${JSON.stringify(process.execPath)};
export const supportsReadOnly = false;
export function buildArgs(p) { return [${JSON.stringify(process.execPath)}, "-e", "console.log('OK')"]; }
export function injectContract(p) { return p; }
export function parseResult(s) { return { status: "done", summary: s.trim(), artifacts: [], raw: s }; }
`,
    );
    // Adapter C: healthy AND supports readOnly
    writeFileSync(
      join(adaptersDir, "gamma.ts"),
      `export const name = "gamma";
export const binary = ${JSON.stringify(process.execPath)};
export const supportsReadOnly = true;
export function buildArgs(p) { return [${JSON.stringify(process.execPath)}, "-e", "console.log('OK')"]; }
export function injectContract(p) { return p; }
export function parseResult(s) { return { status: "done", summary: s.trim(), artifacts: [], raw: s }; }
`,
    );

    writeFileSync(
      cfgPath,
      JSON.stringify({
        disabled: ["alpha"],
        billingTier: { alpha: "prepaid", beta: "prepaid", gamma: "prepaid" },
        routeOrder: { review: ["alpha", "beta", "gamma"] },
      }),
    );

    const rt = createRuntime({
      adaptersDir,
      routerConfigPath: cfgPath,
      jobStoreOptions: { logDir: join(dir, "logs") },
    });

    try {
      const gate = createGateTool(rt);
      const gRes = await gate.handler({ adapter: "alpha", task: "review" });
      const gPayload = gRes.structuredContent as Record<string, unknown>;
      expect(gPayload.allow).toBe(false);
      expect(gPayload.recommendedAdapter).toBe("beta");
      expect(formatGateDecision(gPayload as never)).toContain("alpha: STOP");

      const dispatch = createDispatchTool(rt);
      const dRes = await dispatch.handler({
        adapter: "auto",
        task: "review",
        readOnly: true,
        prompt: "check code",
        cwd: dir,
      });
      expect(dRes.isError).toBeUndefined();
      const dPayload = dRes.structuredContent as Record<string, unknown>;
      // alpha is disabled, beta lacks readOnly -> picks gamma
      expect(dPayload.adapter).toBe("gamma");
      expect(dPayload.routedFrom).toBe("auto");

      // Explicit fallback from disabled alpha skips beta (no readOnly) -> picks gamma
      const fRes = await dispatch.handler({
        adapter: "alpha",
        fallback: ["beta", "gamma"],
        readOnly: true,
        prompt: "check code",
        cwd: dir,
      });
      expect(fRes.isError).toBeUndefined();
      expect((fRes.structuredContent as Record<string, unknown>).adapter).toBe("gamma");

      // When primary is stopped/disabled and NO fallback qualifies, dispatch returns error instead of running primary
      const blocked = await dispatch.handler({
        adapter: "alpha",
        fallback: ["beta"],
        readOnly: true,
        prompt: "check code",
        cwd: dir,
      });
      expect(blocked.isError).toBe(true);
      expect((blocked.structuredContent as Record<string, unknown>).code).toBe("no_healthy_adapter");
    } finally {
      await rt.jobStore.shutdown();
    }
  });

  test("regression suite: AGY resets_in=, timezone reset parsing, Fable limits, prepaid>metered, fail-closed Gemini, transitivity", () => {
    // 1. AGY resets_in=1h24m41s parsing
    expect(parseResetDurationMs("agy: QUOTA_EXHAUSTED scope=individual resets_in=1h24m41s")).toBe((3600 + 24 * 60 + 41) * 1000);

    // 2. Timezone-aware Claude reset parsing (America/Chicago is UTC-6 in December)
    const refNow = Date.UTC(2026, 11, 19, 20, 0, 0);
    const chicagoEpoch = claude.parseClaudeResetEpoch("Dec 23 at 8am (America/Chicago)", refNow);
    expect(chicagoEpoch).toBe(Date.UTC(2026, 11, 23, 14, 0, 0) / 1000);

    // 3. Longer cooldown preserved over shorter overwrite
    const t0 = 1_700_000_000_000;
    recordCooldown("agy", "long wall", 60 * 60_000, undefined, t0);
    recordCooldown("agy", "short wall", 5 * 60_000, undefined, t0 + 1000);
    expect(activeCooldown("agy", undefined, t0 + 2000)?.untilMs).toBe(t0 + 60 * 60_000);

    // 4. Fable hardStop enforced for model:"fable", not for model:"opus"
    const nowMs = 1_700_100_000_000;
    const claudeObs = {
      adapter: "claude",
      binaryPresent: true,
      snapshot: {
        adapter: "claude",
        fetchedAt: nowMs,
        plan: "subscription",
        windows: [
          { name: "weekly", usedPercent: 20, windowMinutes: 10080, resetsAt: null },
          { name: "weekly-fable", usedPercent: 80, windowMinutes: 10080, resetsAt: null },
        ],
        credits: null,
        limitReached: null,
        individualLimit: null,
        spendControlReached: null,
        resetCredits: null,
      },
    };
    expect(evaluateCandidate(claudeObs, [], DEFAULT_ROUTER_CONFIG, nowMs, { model: "fable" }).healthy).toBe(false);
    expect(evaluateCandidate(claudeObs, [], DEFAULT_ROUTER_CONFIG, nowMs, { model: "opus" }).healthy).toBe(true);

    // 5. Tight prepaid Claude still beats metered Grok even with allowMetered:true
    const tightClaude = {
      ...claudeObs,
      snapshot: {
        ...claudeObs.snapshot,
        windows: [{ name: "weekly", usedPercent: 72, windowMinutes: 10080, resetsAt: null }],
      },
    };
    const routeWithMetered = evaluateGate({
      preferredAdapter: "auto",
      allowMetered: true,
      samples: [],
      config: DEFAULT_ROUTER_CONFIG,
      nowMs,
      observations: [tightClaude, { adapter: "grok", binaryPresent: true }],
    });
    expect(routeWithMetered.recommendedAdapter).toBe("claude");

    // 6. Gemini vision pool, $0 cap, and unreadable ledger fail closed
    const gemVisionStop = evaluateCandidate(
      {
        adapter: "gemini",
        binaryPresent: true,
        spend: {
          adapter: "gemini",
          last24h: { costUsd: 0, jobs: 0, failedJobs: 0, unknownCostJobs: 0, calls: 0, inputTokens: 0, outputTokens: 0 },
          month: { costUsd: 0, jobs: 0, failedJobs: 0, unknownCostJobs: 0, calls: 0, inputTokens: 0, outputTokens: 0 },
          budget: { dailyUsd: 5, monthlyUsd: 50 },
        },
        visionSpend: {
          adapter: "gemini",
          last24h: { costUsd: 16, jobs: 10, failedJobs: 0, unknownCostJobs: 0, calls: 10, inputTokens: 1000, outputTokens: 0 },
          month: { costUsd: 16, jobs: 10, failedJobs: 0, unknownCostJobs: 0, calls: 10, inputTokens: 1000, outputTokens: 0 },
          budget: { dailyUsd: 15, monthlyUsd: 150 },
        },
      },
      [],
      DEFAULT_ROUTER_CONFIG,
      nowMs,
      { kind: "vision" },
    );
    expect(gemVisionStop.healthy).toBe(false);
    expect(gemVisionStop.status).toBe("STOP");

    const gemZeroCap = evaluateCandidate(
      {
        adapter: "gemini",
        binaryPresent: true,
        spend: {
          adapter: "gemini",
          last24h: { costUsd: 0, jobs: 0, failedJobs: 0, unknownCostJobs: 0, calls: 0, inputTokens: 0, outputTokens: 0 },
          month: { costUsd: 0, jobs: 0, failedJobs: 0, unknownCostJobs: 0, calls: 0, inputTokens: 0, outputTokens: 0 },
          budget: { dailyUsd: 0, monthlyUsd: 50 },
        },
      },
      [],
      DEFAULT_ROUTER_CONFIG,
      nowMs,
    );
    expect(gemZeroCap.healthy).toBe(false);

    const gemUnreadable = evaluateCandidate(
      { adapter: "gemini", binaryPresent: true, spendUnavailable: "EACCES" },
      [],
      DEFAULT_ROUTER_CONFIG,
      nowMs,
    );
    expect(gemUnreadable.healthy).toBe(false);

    // 7. Transitivity: identical winner regardless of observation input order
    const obsA = [
      { ...claudeObs },
      { adapter: "agy", binaryPresent: true },
      {
        adapter: "codex",
        binaryPresent: true,
        snapshot: {
          adapter: "codex",
          fetchedAt: nowMs,
          plan: "pro",
          windows: [{ name: "codex", usedPercent: 5, windowMinutes: 10080, resetsAt: null }],
          credits: null,
          limitReached: null,
          individualLimit: null,
          spendControlReached: null,
          resetCredits: null,
        },
      },
    ];
    const r1 = evaluateGate({ preferredAdapter: "auto", observations: obsA, samples: [], config: DEFAULT_ROUTER_CONFIG, nowMs });
    const r2 = evaluateGate({ preferredAdapter: "auto", observations: [...obsA].reverse(), samples: [], config: DEFAULT_ROUTER_CONFIG, nowMs });
    expect(r1.recommendedAdapter).toBe(r2.recommendedAdapter);

    // 8. Ordinary RUN omits both recommendedAdapter and `shift` (Floor-safe)
    const ordinary = evaluateGate({ preferredAdapter: "claude", observations: obsA, samples: [], config: DEFAULT_ROUTER_CONFIG, nowMs });
    expect(ordinary.allow).toBe(true);
    expect(ordinary.recommendedAdapter).toBeUndefined();
    expect((ordinary as unknown as Record<string, unknown>).shift).toBeUndefined();

    // 9. Codex accepts late-2026 gpt-6.3-astra with effort:"persistent"
    const persistentArgv = codex.buildArgs("deep refactor", { model: "gpt-6.3-astra", effort: "persistent" });
    expect(persistentArgv).toContain("gpt-6.3-astra");
    expect(persistentArgv).toContain("model_reasoning_effort=persistent");
  });

  test("sdd CLI gate --json and route --json emit Floor-compatible JSON", async () => {
    const cliPath = join(import.meta.dir, "..", "src", "cli", "sdd.ts");
    const proc = Bun.spawn(
      [process.execPath, "run", cliPath, "gate", "agy", "--candidates", "agy", "--json"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    expect(typeof parsed.allow).toBe("boolean");
    expect(parsed.adapter).toBe("agy");
    expect(typeof parsed.reason).toBe("string");
    expect(exitCode).toBe(parsed.allow ? 0 : 1);
  });
});

describe("task profiles, weights, exclude, panel, and route history in the gate", () => {
  const nowMs = 1_700_200_000_000;
  const nowSec = Math.floor(nowMs / 1000);
  const fableObs = {
    adapter: "claude",
    binaryPresent: true,
    snapshot: {
      adapter: "claude",
      fetchedAt: nowMs,
      plan: "subscription" as const,
      windows: [
        { name: "weekly", usedPercent: 10, windowMinutes: 10080, resetsAt: nowSec + 3 * 86400 },
        { name: "weekly-fable", usedPercent: 80, windowMinutes: 10080, resetsAt: nowSec + 3 * 86400 },
      ],
      credits: null,
      limitReached: null,
      individualLimit: null,
      spendControlReached: null,
      resetCredits: null,
    },
  };
  const plain = (adapter: string) => ({
    adapter,
    binaryPresent: true,
    ...(adapter === "claude" || adapter === "codex"
      ? {
          snapshot: {
            adapter,
            fetchedAt: nowMs,
            plan: "subscription" as const,
            windows: [{ name: "weekly", usedPercent: 5, windowMinutes: 10080, resetsAt: nowSec + 3 * 86400 }],
            credits: null,
            limitReached: null,
            individualLimit: null,
            spendControlReached: null,
            resetCredits: null,
          },
        }
      : {}),
  });

  test("unknown profile is refused with allow:false, never a silent fallback", () => {
    const d = evaluateGate({ profile: "nope", observations: [plain("agy")], samples: [], config: DEFAULT_ROUTER_CONFIG, nowMs });
    expect(d.allow).toBe(false);
    expect(d.decision).toBe("STOP");
    expect(d.policyRefusal).toBe(true);
    expect(d.reason).toContain('unknown profile "nope"');
  });

  test("task alias still selects the legacy route order; profile emits Floor additive fields without a shift key", () => {
    const d = evaluateGate({ task: "review", observations: [plain("claude"), plain("codex"), plain("agy")], samples: [], config: DEFAULT_ROUTER_CONFIG, nowMs });
    expect(d.recommendedAdapter).toBe("codex");
    expect(d.profile).toBe("review");
    expect(d.task).toBe("review");
    expect(d.target).toEqual({ adapter: "codex", model: "gpt-6.3-astra", effort: "high", readOnly: true });
    expect(d.recommendedModel).toBe("gpt-6.3-astra");
    expect(d.recommendedEffort).toBe("high");
    expect((d as unknown as Record<string, unknown>).shift).toBeUndefined();
  });

  test("Fable caps apply only to Fable targets, never cross-adapter", () => {
    const cfg = mergeRouterConfig({ profiles: { fabled: { targets: [{ adapter: "claude", model: "fable" }, { adapter: "codex" }] } } });
    const fab = evaluateGate({ profile: "fabled", observations: [fableObs, plain("codex")], samples: [], config: cfg, nowMs });
    expect(fab.recommendedAdapter).toBe("codex");
    // Default profile's claude target is sonnet → Fable window never blocks it.
    const def = evaluateGate({ observations: [fableObs, plain("codex")], samples: [], config: DEFAULT_ROUTER_CONFIG, nowMs });
    expect(def.recommendedAdapter).toBe("claude");
    // Explicit model "fable" for codex as preferred must not hit Claude Fable caps.
    const cx = evaluateGate({ preferredAdapter: "codex", model: "fable", observations: [fableObs, plain("codex")], samples: [], config: DEFAULT_ROUTER_CONFIG, nowMs });
    expect(cx.allow).toBe(true);
  });

  test("weight-0 targets are skipped and exclude drops targets", () => {
    const cfg = mergeRouterConfig({ weights: { claude: 0 } });
    const obs = [plain("claude"), plain("codex"), plain("agy")];
    expect(evaluateGate({ observations: obs, samples: [], config: cfg, nowMs }).recommendedAdapter).toBe("codex");
    const ex = evaluateGate({ exclude: ["claude", "codex"], observations: obs, samples: [], config: DEFAULT_ROUTER_CONFIG, nowMs });
    expect(ex.recommendedAdapter).toBe("agy");
    expect(ex.candidates.map((c) => c.adapter)).toEqual(["agy"]);
  });

  test("weighted mode ranks equally healthy same-tier targets by deficit, deterministically", () => {
    const cfg = mergeRouterConfig({ routingMode: "weighted", weights: { claude: 1, codex: 1, agy: 2 } });
    const obs = [plain("claude"), plain("codex"), plain("agy")];
    const fresh = evaluateGate({ observations: obs, samples: [], config: cfg, nowMs });
    expect(fresh.recommendedAdapter).toBe("agy");
    expect(fresh.effectiveWeight).toBe(2);
    expect(fresh.targetShare).toBe(0.5);
    expect(fresh.actualShare).toBe(0);
    const recentCounts = { "agy:gemini-4-neon-medium": 4, "claude:sonnet": 0, "codex:gpt-6.3-astra": 1 };
    const d1 = evaluateGate({ observations: obs, samples: [], config: cfg, nowMs, recentCounts });
    const d2 = evaluateGate({ observations: [...obs].reverse(), samples: [], config: cfg, nowMs, recentCounts });
    expect(d1.recommendedAdapter).toBe("claude");
    expect(d2.recommendedAdapter).toBe("claude");
    // Priority mode ignores deficits.
    const pri = evaluateGate({ observations: obs, samples: [], config: mergeRouterConfig({ routingMode: "priority" }), nowMs, recentCounts });
    expect(pri.recommendedAdapter).toBe("claude");
    expect(pri.recommendedModel).toBe("sonnet");
  });

  test("weighted ranking never lets metered beat prepaid", () => {
    const cfg = mergeRouterConfig({ routingMode: "weighted", profiles: { mix: { targets: [{ adapter: "claude", weight: 1 }, { adapter: "grok", weight: 100 }] } } });
    const d = evaluateGate({ profile: "mix", allowMetered: true, observations: [plain("claude"), plain("grok")], samples: [], config: cfg, nowMs, recentCounts: { claude: 50 } });
    expect(d.recommendedAdapter).toBe("claude");
  });

  test("panel returns top-N distinct healthy targets", () => {
    const d = evaluateGate({ profile: "review", panel: 2, observations: [plain("claude"), plain("codex"), plain("agy")], samples: [], config: DEFAULT_ROUTER_CONFIG, nowMs });
    expect(d.panel?.map((p) => p.adapter)).toEqual(["codex", "claude"]);
  });

  test("route history: 0600 append, rolling-window counts, compaction keeps recent entries", async () => {
    const { appendRouteSelection, readRecentAdapterCounts } = await import("../src/lib/credit-policy.ts");
    const { statSync, readFileSync } = await import("node:fs");
    const dir = freshDir();
    const p = join(dir, "route-history.jsonl");
    appendRouteSelection({ profile: "code", target: { adapter: "codex", model: "gpt-6.3-astra" } }, p, nowMs - 2 * 86_400_000);
    appendRouteSelection({ profile: "code", target: { adapter: "codex", model: "gpt-6.3-astra" } }, p, nowMs);
    appendRouteSelection({ profile: "code", target: { adapter: "claude" } }, p, nowMs);
    expect(statSync(p).mode & 0o777).toBe(0o600);
    expect(readRecentAdapterCounts(p, 86_400, nowMs)).toEqual({ "codex:gpt-6.3-astra": 1, claude: 1 });
    expect(readRecentAdapterCounts(join(dir, "missing.jsonl"), 86_400, nowMs)).toEqual({});
    const big = "x".repeat(200);
    for (let i = 0; i < 700; i++) appendRouteSelection({ profile: big, target: { adapter: "agy" } }, p, nowMs - 30 * 86_400_000);
    appendRouteSelection({ profile: "code", target: { adapter: "agy" } }, p, nowMs);
    const lines = readFileSync(p, "utf8").trim().split("\n");
    expect(lines.length).toBeLessThan(700);
    expect(readRecentAdapterCounts(p, 86_400, nowMs)).toEqual({ "codex:gpt-6.3-astra": 1, claude: 1, agy: 1 });
  });

  test("gate MCP tool is read-only; runGate commit:true records; cachedOnly stays non-blocking", async () => {
    const { runGate } = await import("../src/tools/gate.ts");
    const { existsSync, mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
    const dir = freshDir();
    const adaptersDir = join(dir, "adapters");
    mkdirSync(adaptersDir, { recursive: true });
    writeFileSync(
      join(adaptersDir, "codex.ts"),
      `export const name = "codex"; export const binary = "sh"; export const buildArgs = () => ["sh", "-c", "true"]; export const injectContract = (p: string) => p; export const parseResult = () => ({ status: "done", summary: "ok", artifacts: [], raw: "" });\n`,
    );
    const routeHistoryPath = join(dir, "route-history.jsonl");
    const rt = createRuntime({ adaptersDir, routeHistoryPath, cooldownPath: join(dir, "cd.json"), ledgerPath: join(dir, "ledger.jsonl"), budgetPath: join(dir, "budget.json") });
    const tool = createGateTool(rt);
    await tool.handler({ adapter: "auto", profile: "fast" } as never);
    expect(existsSync(routeHistoryPath)).toBe(false);
    const unknown = await runGate(rt, { profile: "nope", cachedOnly: true, commit: true });
    expect(unknown.allow).toBe(false);
    expect(existsSync(routeHistoryPath)).toBe(false);
    const t0 = Date.now();
    const d = await runGate(rt, { profile: "fast", cachedOnly: true, commit: true });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(d.allow).toBe(true);
    const line = JSON.parse(readFileSync(routeHistoryPath, "utf8").trim());
    expect(line.profile).toBe("fast");
    expect(line.adapter).toBe(d.recommendedAdapter);
    expect(formatGateDecision(d)).toContain("profile fast");
  });
});

describe("agy numeric quota evaluation", () => {
  const nowMs = 1_700_100_000_000;
  function agySnap(windows: Record<string, number>) {
    return {
      adapter: "agy",
      fetchedAt: nowMs,
      plan: null,
      windows: Object.entries(windows).map(([name, usedPercent]) => ({
        name,
        usedPercent,
        windowMinutes: name.endsWith("-5h") ? 300 : 10080,
        resetsAt: null,
      })),
      credits: null,
      limitReached: null,
      individualLimit: null,
      spendControlReached: null,
      resetCredits: null,
    };
  }
  const evalAgy = (windows: Record<string, number> | null, model?: string, extra: object = {}) =>
    evaluateCandidate(
      { adapter: "agy", binaryPresent: true, snapshot: windows ? agySnap(windows) : undefined, ...extra },
      [],
      DEFAULT_ROUTER_CONFIG,
      nowMs,
      model ? { model } : {},
    );

  test("default config exposes agy hard stops and router.json can override them", () => {
    expect(DEFAULT_ROUTER_CONFIG.pacing.agy).toEqual({ window5hHardStop: 95, weeklyHardStop: 90 });
    const cfg = mergeRouterConfig({ pacing: { agy: { weeklyHardStop: 50 } } });
    expect(cfg.pacing.agy).toEqual({ window5hHardStop: 95, weeklyHardStop: 50 });
    expect(cfg.pacing.codex).toEqual(DEFAULT_ROUTER_CONFIG.pacing.codex);
    const ev = evaluateCandidate({ adapter: "agy", binaryPresent: true, snapshot: agySnap({ "gemini-weekly": 60, "gemini-5h": 10 }) }, [], cfg, nowMs);
    expect(ev.status).toBe("STOP");
  });

  test("unspecified and Gemini models read the gemini pool; headroom = round(100 - maxUsed)", () => {
    const w = { "gemini-weekly": 12.4, "gemini-5h": 30.6, "third-party-weekly": 99, "third-party-5h": 99 };
    for (const model of [undefined, "gemini-3-pro", "gemini-helium-low"]) {
      const ev = evalAgy(w, model);
      expect(ev.status).toBe("RUN");
      expect(ev.healthy).toBe(true);
      expect(ev.tight).toBe(false);
      expect(ev.headroomPct).toBe(69);
      expect(ev.reason).toContain("gemini-5h");
    }
  });

  test("claude-/gpt- models read the third-party pool", () => {
    const w = { "gemini-weekly": 99, "gemini-5h": 99, "third-party-weekly": 20, "third-party-5h": 5 };
    for (const model of ["claude-sonnet-4", "gpt-5"]) {
      const ev = evalAgy(w, model);
      expect(ev.status).toBe("RUN");
      expect(ev.headroomPct).toBe(80);
      expect(ev.reason).toContain("third-party-weekly");
    }
    expect(evalAgy(w).status).toBe("STOP");
  });

  test("STOP at >= hard stop per window length, TIGHT at >= shift.targetMaxPct", () => {
    expect(evalAgy({ "gemini-weekly": 90, "gemini-5h": 0 }).status).toBe("STOP");
    expect(evalAgy({ "gemini-weekly": 89, "gemini-5h": 0 }).status).toBe("TIGHT");
    expect(evalAgy({ "gemini-weekly": 0, "gemini-5h": 95 }).status).toBe("STOP");
    const fiveHourTight = evalAgy({ "gemini-weekly": 0, "gemini-5h": 94 });
    expect(fiveHourTight.status).toBe("TIGHT");
    expect(fiveHourTight.healthy).toBe(true);
    expect(fiveHourTight.headroomPct).toBe(6);
    expect(evalAgy({ "gemini-weekly": 80, "gemini-5h": 0 }).status).toBe("TIGHT");
    const below = evalAgy({ "gemini-weekly": 79, "gemini-5h": 0 });
    expect(below.status).toBe("RUN");
    expect(below.tight).toBe(false);
    const stop = evalAgy({ "third-party-weekly": 100, "third-party-5h": 100 }, "claude-opus");
    expect(stop.healthy).toBe(false);
    expect(stop.headroomPct).toBe(0);
    expect(stop.reason).toContain("agy halted");
  });

  test("falls back to healthy/unmeasured without a snapshot or relevant windows", () => {
    for (const ev of [evalAgy(null), evalAgy({}), evalAgy({ "third-party-weekly": 99 }), evalAgy({ "gemini-weekly": 99 }, "claude-x")]) {
      expect(ev.status).toBe("RUN");
      expect(ev.healthy).toBe(true);
      expect(ev.headroomPct).toBeNull();
      expect(ev.limitsUnavailable).toBeUndefined();
    }
    const err = evalAgy(null, undefined, { limitsError: "agy usage timed out" });
    expect(err.status).toBe("RUN");
    expect(err.limitsUnavailable).toBe(true);
    expect(err.headroomPct).toBeNull();
  });

  test("active cooldown still wins over a healthy snapshot and over no snapshot", () => {
    const cooldown = { untilMs: nowMs + 30 * 60_000, reason: "QUOTA_EXHAUSTED" };
    for (const w of [null, { "gemini-weekly": 1, "gemini-5h": 1 }]) {
      const ev = evalAgy(w, undefined, { cooldown });
      expect(ev.status).toBe("COOLDOWN");
      expect(ev.healthy).toBe(false);
    }
  });

  test("gate shifts away from a STOPped agy pool but keeps agy for the other pool", () => {
    const snapshot = agySnap({ "gemini-weekly": 95, "gemini-5h": 10, "third-party-weekly": 5, "third-party-5h": 5 });
    const gemini = evaluateGate({
      preferredAdapter: "agy",
      observations: [{ adapter: "agy", binaryPresent: true, snapshot }, { adapter: "codex", binaryPresent: true }],
      samples: [],
      config: DEFAULT_ROUTER_CONFIG,
      nowMs,
    });
    expect(gemini.decision).toBe("STOP");
    expect(gemini.recommendedAdapter).toBe("codex");
    expect(gemini.candidates.find((c) => c.adapter === "agy")?.status).toBe("STOP");
    const thirdParty = evaluateGate({
      preferredAdapter: "agy",
      model: "claude-sonnet-4",
      observations: [{ adapter: "agy", binaryPresent: true, snapshot }, { adapter: "codex", binaryPresent: true }],
      samples: [],
      config: DEFAULT_ROUTER_CONFIG,
      nowMs,
    });
    expect(thirdParty.adapter).toBe("agy");
    expect(thirdParty.decision).toBe("RUN");
  });
});

describe("capacity-aware routing regressions", () => {
  const nowMs = 1_700_100_000_000;
  const nowSec = Math.floor(nowMs / 1000);
  const snap = (adapter: string, windows: import("../src/types.ts").UsageWindow[], plan: string | null = null) => ({
    adapter, fetchedAt: nowMs, plan, windows, credits: null, limitReached: null, individualLimit: null,
    spendControlReached: null, resetCredits: null,
  });

  test("Codex secondary (weekly) at 99% is a STOP — structured bucketId/slot from parseLimits are never dropped", () => {
    const parsed = codex.parseLimits({
      rateLimitsByLimitId: {
        codex: { limitId: "codex", primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: nowSec + 3600 },
          secondary: { usedPercent: 99, windowDurationMins: 10080, resetsAt: nowSec + 86400 } },
        codex_bengalfox: { limitId: "codex_bengalfox", limitName: "GPT-5.3-Codex-Spark",
          primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: null } },
      },
    });
    expect(parsed.windows.map((w) => [w.name, w.bucketId, w.slot])).toEqual([
      ["codex", "codex", "primary"], ["codex (secondary)", "codex", "secondary"],
      ["GPT-5.3-Codex-Spark", "codex_bengalfox", "primary"],
    ]);
    expect(selectCodexWindows(parsed.windows).map((w) => w.name)).toEqual(["codex", "codex (secondary)"]);
    expect(selectCodexWindows(parsed.windows, "gpt-6.3-astra").map((w) => w.name)).toEqual(["codex", "codex (secondary)"]);
    expect(selectCodexWindows(parsed.windows, "gpt-5.3-codex-spark").map((w) => w.bucketId)).toContain("codex_bengalfox");
    for (const model of [undefined, "gpt-6.3-astra"]) {
      const ev = evaluateCandidate({ adapter: "codex", binaryPresent: true, snapshot: snap("codex", parsed.windows, "pro") },
        [], DEFAULT_ROUTER_CONFIG, nowMs, model === undefined ? {} : { model });
      expect(ev.status).toBe("STOP");
      expect(ev.reason).toContain("codex (secondary) 99%");
    }
    // Legacy name-only windows: the "(secondary)" suffix still binds to its bucket.
    const legacy = parsed.windows.map(({ bucketId: _b, slot: _s, ...w }) => w);
    expect(selectCodexWindows(legacy).map((w) => w.name)).toEqual(["codex", "codex (secondary)"]);
  });

  test("Codex bucket matching is one-directional: a shorter model never borrows a longer model bucket", () => {
    const spark = { usedPercent: 1, windowDurationMins: 300, resetsAt: null };
    const evalFor = (secondaryUsed: number, model: string) => {
      const parsed = codex.parseLimits({
        rateLimitsByLimitId: {
          codex: { limitId: "codex", primary: { usedPercent: secondaryUsed, windowDurationMins: 300, resetsAt: nowSec + 3600 },
            secondary: { usedPercent: 99, windowDurationMins: 10080, resetsAt: nowSec + 86400 } },
          codex_bengalfox: { limitId: "codex_bengalfox", limitName: "GPT-5.3-Codex-Spark", primary: spark },
        },
      });
      return { parsed, ev: evaluateCandidate({ adapter: "codex", binaryPresent: true, snapshot: snap("codex", parsed.windows, "pro") },
        [], DEFAULT_ROUTER_CONFIG, nowMs, { model }) };
    };
    // (a) "gpt-5.3" is contained IN "gpt-5.3-codex-spark", not the reverse: base bucket judges it.
    const short = evalFor(10, "gpt-5.3");
    expect(selectCodexWindows(short.parsed.windows, "gpt-5.3").map((w) => w.name)).toEqual(["codex", "codex (secondary)"]);
    expect(short.ev.status).toBe("STOP");
    expect(short.ev.reason).toContain("codex (secondary) 99%");
    // (b) the exact Spark model runs on its own healthy bucket even with the base codex bucket exhausted.
    const exact = evalFor(100, "gpt-5.3-codex-spark");
    expect(selectCodexWindows(exact.parsed.windows, "gpt-5.3-codex-spark").map((w) => w.bucketId)).toEqual(["codex_bengalfox"]);
    expect(exact.ev.status).toBe("RUN");
    // Underscore/hyphen forms of the bucket id are interchangeable.
    expect(selectCodexWindows(exact.parsed.windows, "codex-bengalfox").map((w) => w.bucketId)).toEqual(["codex_bengalfox"]);
    // An empty bucket name never wildcard-matches.
    const empty = [
      { name: "codex", usedPercent: 10, windowMinutes: 300, resetsAt: null },
      { name: "", bucketId: "", usedPercent: 1, windowMinutes: 300, resetsAt: null },
    ];
    expect(selectCodexWindows(empty, "anything").map((w) => w.name)).toEqual(["codex"]);
  });

  test("auto + model=fable evaluates weekly-fable for the model that will actually run", () => {
    const observations = [
      { adapter: "claude", binaryPresent: true, snapshot: snap("claude", [
        { name: "weekly", usedPercent: 20, windowMinutes: 10080, resetsAt: nowSec + 86400 },
        { name: "weekly-fable", usedPercent: 80, windowMinutes: 10080, resetsAt: nowSec + 86400 },
      ]) },
      { adapter: "codex", binaryPresent: true, snapshot: snap("codex", [{ name: "weekly", usedPercent: 10, windowMinutes: 10080, resetsAt: null }]) },
    ];
    const plain = evaluateGate({ preferredAdapter: "auto", samples: [], config: DEFAULT_ROUTER_CONFIG, nowMs, observations });
    expect(plain.recommendedAdapter).toBe("claude");
    const fable = evaluateGate({ preferredAdapter: "auto", model: "fable", samples: [], config: DEFAULT_ROUTER_CONFIG, nowMs, observations });
    expect(fable.candidates.find((c) => c.adapter === "claude")?.status).toBe("STOP");
    expect(fable.recommendedAdapter).toBe("codex");
    // The capacity view judges the same windows the verdict did.
    expect(fable.candidates.find((c) => c.adapter === "claude")?.quota?.constraints.map((c) => c.id)).toEqual(["weekly", "weekly-fable"]);
    // A named preferred adapter keeps its model override from leaking cross-adapter.
    const pinned = evaluateGate({ preferredAdapter: "codex", model: "fable", samples: [], config: DEFAULT_ROUTER_CONFIG, nowMs, observations });
    expect(pinned.adapter).toBe("codex");
  });

  test("a partial Claude snapshot (no weekly window) still STOPs on weekly-fable and an exhausted 5h session", () => {
    const fableOnly = snap("claude", [{ name: "weekly-fable", usedPercent: 99, windowMinutes: 10080, resetsAt: nowSec + 86400 }]);
    const fable = evaluateCandidate({ adapter: "claude", binaryPresent: true, snapshot: fableOnly }, [], DEFAULT_ROUTER_CONFIG, nowMs, { model: "fable" });
    expect(fable).toMatchObject({ status: "STOP", healthy: false });
    expect(fable.reason).toContain("fable weekly 99%");
    expect(fable.limitsUnavailable).toBeUndefined();
    // Non-fable work on the same partial snapshot is not judged by weekly-fable.
    const sonnet = evaluateCandidate({ adapter: "claude", binaryPresent: true, snapshot: fableOnly }, [], DEFAULT_ROUTER_CONFIG, nowMs, { model: "sonnet" });
    expect(sonnet).toMatchObject({ status: "RUN", limitsUnavailable: true });
    const session = evaluateCandidate({ adapter: "claude", binaryPresent: true,
      snapshot: { ...snap("claude", [{ name: "5h", usedPercent: 100, windowMinutes: 300, resetsAt: null }]), limitReached: "5h" } },
      [], DEFAULT_ROUTER_CONFIG, nowMs);
    expect(session.status).toBe("STOP");
    expect(session.reason).toContain("limit reached (5h)");
  });

  test("reservePct compares UNROUNDED headroom: 60.4% used leaves 39.6% <= a 39.7% reserve", () => {
    const obs = (reservePct: number) => ({ adapter: "claude", binaryPresent: true, reservePct,
      snapshot: snap("claude", [{ name: "weekly", usedPercent: 60.4, windowMinutes: 10080, resetsAt: nowSec + 86400 }]) });
    const tight = evaluateCandidate(obs(39.7), [], DEFAULT_ROUTER_CONFIG, nowMs);
    expect(tight).toMatchObject({ status: "TIGHT", tight: true, healthy: true, headroomPct: 40 }); // rounded 40 > 39.7, raw 39.6 <= 39.7
    expect(tight.reason).toContain("reserve 39.7% protected");
    expect(evaluateCandidate(obs(39.5), [], DEFAULT_ROUTER_CONFIG, nowMs)).toMatchObject({ status: "RUN", tight: false });
  });

  test("router.json accountRouting is parsed; invalid values are rejected, never coerced", () => {
    expect(DEFAULT_ROUTER_CONFIG.accountRouting).toEqual({ strategy: "capacity", preferred: "active", expiringHorizonHours: 24, profiles: {} });
    expect(mergeRouterConfig({ accountRouting: { strategy: "expire-first", preferred: "best", profiles: { review: "balance" } } }).accountRouting)
      .toEqual({ strategy: "expire-first", preferred: "best", expiringHorizonHours: 24, profiles: { review: "balance" } });
    expect(mergeRouterConfig({ accountRouting: { strategy: "random", preferred: 1, profiles: { review: "x", ghost: "balance" } } }).accountRouting)
      .toEqual({ strategy: "capacity", preferred: "active", expiringHorizonHours: 24, profiles: {} });
    const dir = freshDir();
    const path = join(dir, "router.json");
    writeFileSync(path, JSON.stringify({ accountRouting: { strategy: "balance" } }));
    expect(loadRouterConfig(path).accountRouting.strategy).toBe("balance");
  });

  test("compareAccounts stays a backward-compatible percent comparator", () => {
    const ev = (account: string, headroomPct: number | null, extra: Partial<CandidateEvaluation> = {}): CandidateEvaluation => ({
      adapter: "codex", account, status: "RUN", healthy: true, tight: false, tier: "prepaid", headroomPct, reason: "", ...extra,
    });
    const sorted = [ev("a", 40), ev("b", 90), ev("c", 90, { tight: true }), ev("d", null, { limitsUnavailable: true }), ev("e", 40, { priority: 1 })]
      .sort(compareAccounts).map((e) => e.account);
    expect(sorted).toEqual(["b", "e", "a", "d", "c"]);
    expect(compareAccounts(ev("x", 50), ev("y", 50))).toBe(0);
  });
});

describe("review regressions: empty Codex buckets and tier-scoped account groups", () => {
  test("an empty bucket name or id never wildcard-matches the requested model", () => {
    const windows = [
      { name: "codex", bucketId: "codex", slot: "primary" as const, usedPercent: 10, windowMinutes: 300, resetsAt: null },
      { name: "codex (secondary)", bucketId: "codex", slot: "secondary" as const, usedPercent: 99, windowMinutes: 10080, resetsAt: null },
      { name: "", bucketId: "", usedPercent: 5, windowMinutes: 300, resetsAt: null },
    ];
    expect(selectCodexWindows(windows, "gpt-6.3-astra").map((w) => w.name)).toEqual(["codex", "codex (secondary)"]);
  });

  test("a metered account without quota never forces prepaid accounts onto the percent basis", () => {
    const claudeObs = (account: string, usedPercent: number, planTier: string) => ({
      adapter: "claude", account, poolKey: `claude@${account}`, binaryPresent: true, planTier,
      snapshot: {
        adapter: "claude", fetchedAt: Date.now(), plan: null, limitReached: null, spendControlReached: null,
        credits: null, individualLimit: null, resetCredits: null,
        windows: [{ name: "weekly", usedPercent, windowMinutes: 10080, resetsAt: null }],
      },
    });
    const observations = [
      claudeObs("omniping", 12, "pro"),
      claudeObs("rtd", 25, "max_20x"),
      { adapter: "claude", account: "api", poolKey: "claude@api", binaryPresent: true, apiKeyBilling: true },
    ];
    const d = evaluateGate({ config: mergeRouterConfig(null), samples: [], preferredAdapter: "auto", allowMetered: true, observations });
    expect(d).toMatchObject({ adapter: "claude", account: "rtd", tier: "prepaid", accountStrategy: "capacity" });
    expect(d.accountNote).toBe("claude@rtd 6.50u usable (75%, max_20x) vs claude@omniping 0.78u · capacity");
  });
});

test("explicit CLI login failures stop AGY and route to a healthy alternative", async () => {
  for (const script of [
    'console.log("Please sign in to view account usage")',
    'console.error("authentication failed")',
    'console.log("You are not logged in")',
    'console.log("missing login"); console.error("unavailable"); process.exit(1)',
  ]) {
    const result = await readAdapterLimits({
      name: "agy",
      readLimits: { transport: "cli-stdout", binary: process.execPath, args: ["-e", script] },
      parseLimits: claude.parseLimits,
    }, { refresh: true });
    if (result.ok) throw new Error("unexpected quota success");
    const decision = evaluateGate({
      preferredAdapter: "auto", samples: [], config: DEFAULT_ROUTER_CONFIG, nowMs: Date.now(),
      observations: [
        { adapter: "agy", binaryPresent: true, limitsError: result.error },
        { adapter: "codex", binaryPresent: true },
      ],
    });
    expect(decision.candidates.find(c => c.adapter === "agy")).toMatchObject({
      status: "STOP", healthy: false, reason: "auth_required", policyRefusal: true,
    });
    expect(decision.recommendedAdapter).toBe("codex");
  }
});

test("SQLite quota sample queries deduplicate per pool and evict expired history", async () => {
  const { Database } = await import("bun:sqlite");
  const dir = freshDir();
  const path = join(dir, "quota-samples.jsonl");
  const snapshot = {
    ...claude.parseLimits("Current week (all models): 3% used"),
    adapter: "claude", fetchedAt: 100_000,
  };
  appendQuotaSample(snapshot, path);
  const later = { ...snapshot, fetchedAt: 16 * 86_400_000 };
  for (const pool of ["claude@a", "claude@a", "claude@b"]) appendQuotaSample(later, path, pool);
  expect(readQuotaSamples(path).map(sample => sample.adapter)).toEqual(["claude@a", "claude@b"]);
  expect(readQuotaSamples(path, later.fetchedAt / 1000 + 1)).toEqual([]);
  const db = new Database(join(dir, "sdd.db"), { readonly: true });
  try {
    expect(db.query("SELECT count(*) n FROM quota_samples").get()).toEqual({ n: 2 });
  } finally {
    db.close();
  }
});

test("SQLite pacing query retains sparse window baselines and isolates accounts", () => {
  const path = join(freshDir(), "samples.jsonl");
  for (const [t, window] of [[1, "all models"], [2, "Fable"], [3, "all models"], [4, "all models"]] as const) {
    const snapshot = {
      ...claude.parseLimits(`Current week (${window}): ${t}% used`),
      adapter: "claude", fetchedAt: t * 1000,
    };
    appendQuotaSample(snapshot, path, "claude@a");
    appendQuotaSample(snapshot, path, "claude@b");
  }
  const samples = readPacingSamples(path, ["claude@a"], 4);
  expect(samples.map(s => s.t)).toEqual([2, 3, 4]);
  expect(samples.every(s => s.adapter === "claude@a")).toBe(true);
});
