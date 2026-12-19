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
  DEFAULT_ROUTER_CONFIG,
  evaluateCandidate,
  evaluateGate,
  loadRouterConfig,
  mergeRouterConfig,
  type QuotaSample,
  readQuotaSamples,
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
