import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ENGINE_CONCURRENCY,
  discoverDecisionProviders,
  normalizeDecisionProviderName,
  routeDecisionProvider,
  runDecisionBatch,
  type DecisionBatchOpts,
} from "../src/decisions/index.ts";
import * as barrel from "../src/decisions/index.ts";
import { estimateDecisionRequest, parseDecisionRequest } from "../src/decisions/schema.ts";
import type {
  DecisionEvaluateInput,
  DecisionItemResult,
  DecisionModalities,
  DecisionProvider,
  DecisionRequest,
} from "../src/decisions/types.ts";
import { activeCooldown, clearCooldowns, recordCooldown } from "../src/lib/cooldown.ts";
import { appendLedger, ledgerSummary, loadBudget, readLedger, UNKNOWN_COST_CHARGE_USD } from "../src/lib/ledger.ts";

// ── Fixtures ────────────────────────────────────────────────────────────────

let dir: string;
let paths: { budgetPath: string; ledgerPath: string; cooldownPath: string };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sdd-engine-"));
  paths = { budgetPath: join(dir, "budget.json"), ledgerPath: join(dir, "ledger.jsonl"), cooldownPath: join(dir, "cooldowns.json") };
  clearCooldowns();
});
afterEach(() => {
  clearCooldowns();
  rmSync(dir, { recursive: true, force: true });
});

interface FakeOpts {
  modalities?: DecisionModalities;
  configured?: boolean;
  models?: string[];
  priced?: boolean;
  /** USD per million input tokens (default 0.1). */
  price?: number;
  delayMs?: number;
  evaluate?: (input: DecisionEvaluateInput, n: number) => DecisionItemResult | Promise<DecisionItemResult>;
}

interface FakeProvider extends DecisionProvider {
  calls: DecisionEvaluateInput[];
  maxInFlight: number;
}

function okResult(id: string, costUsd: number | null = 0.0001): DecisionItemResult {
  return {
    id,
    ok: true,
    answers: { q: { type: "boolean", probability: 0.9, answer: true, confidence: null } },
    usage: { calls: 1, inputTokens: 10, outputTokens: 0, costUsd, ...(costUsd === null ? { unknownCalls: 1 } : {}) },
    seconds: 0.01,
  };
}

function fake(name: string, o: FakeOpts = {}): FakeProvider {
  const models = o.models ?? [`${name}-model`];
  let inFlight = 0;
  const p: FakeProvider = {
    name,
    defaultModel: models[0]!,
    models,
    modalities: o.modalities ?? { image: true, json: true },
    pricing: o.priced === false ? {} : Object.fromEntries(models.map((m) => [m, { inputPerMTokUsd: o.price ?? 0.1, outputPerMTokUsd: 0 }])),
    supportsCaching: false,
    maxQuestionsPerRequest: 100,
    calls: [],
    maxInFlight: 0,
    isConfigured: () => o.configured !== false,
    async evaluateItem(input) {
      p.calls.push(input);
      inFlight += 1;
      p.maxInFlight = Math.max(p.maxInFlight, inFlight);
      try {
        if (o.delayMs !== undefined) await Bun.sleep(o.delayMs);
        return o.evaluate ? await o.evaluate(input, p.calls.length) : okResult(input.item.id);
      } finally {
        inFlight -= 1;
      }
    },
  };
  return p;
}

const gem = (o: FakeOpts = {}) => fake("gemini-decisions", { modalities: { image: true, audio: true, video: true, pdf: true, json: true }, ...o });
const oai = (o: FakeOpts = {}) => fake("openai-decisions", o);

function request(raw: Record<string, unknown> = {}, nItems = 3): DecisionRequest {
  return parseDecisionRequest(
    {
      questions: [{ id: "q", type: "boolean", instructions: "Is it good?" }],
      items: Array.from({ length: nItems }, (_, i) => ({ id: `item-${i}`, parts: [{ type: "text", text: `text ${i}` }] })),
      ...raw,
    },
    { cwd: dir },
  );
}

const audioItems = [{ id: "a", parts: [{ type: "audio", data: "AAAA", mimeType: "audio/mp3" }] }];

function opts(providers: DecisionProvider[], extra: Partial<DecisionBatchOpts> = {}): DecisionBatchOpts {
  return { cwd: dir, providers, ...paths, ...extra };
}

const ledgerLines = () => readLedger({ path: paths.ledgerPath });
const ledgerSpend = () => ledgerLines().reduce((n, l) => n + (l.usage?.costUsd ?? 0), 0);

/** Price that makes estimates meaningful, and the per-item estimate it yields for `req` (all items alike). */
const PRICE = 1000;
function perItemEstimate(req: DecisionRequest): number {
  const est = estimateDecisionRequest(req, {
    model: "gemini-decisions-model",
    pricing: { "gemini-decisions-model": { inputPerMTokUsd: PRICE, outputPerMTokUsd: 0 } },
    maxQuestionsPerRequest: 100,
  });
  return est.costUsd! / req.items.length;
}

// ── Registry / barrel ───────────────────────────────────────────────────────

describe("registry", () => {
  test("discovers both registered providers and the barrel re-exports the subsystem", () => {
    expect(discoverDecisionProviders().map((p) => p.name)).toEqual(["gemini-decisions", "openai-decisions"]);
    for (const k of ["runDecisionBatch", "routeDecisionProvider", "parseDecisionRequest", "checkDecisionBudget", "createGeminiDecisionProvider", "createOpenAIDecisionProvider"]) {
      expect(typeof (barrel as Record<string, unknown>)[k]).toBe("function");
    }
  });

  test("override names normalize; unknown is null", () => {
    expect(normalizeDecisionProviderName("gemini")).toBe("gemini-decisions");
    expect(normalizeDecisionProviderName("openai")).toBe("openai-decisions");
    expect(normalizeDecisionProviderName("openai-decisions")).toBe("openai-decisions");
    expect(normalizeDecisionProviderName("auto")).toBe("auto");
    expect(normalizeDecisionProviderName("claude")).toBeNull();
  });
});

// ── Routing ─────────────────────────────────────────────────────────────────

describe("routeDecisionProvider", () => {
  const route = (req: DecisionModalities, providers: DecisionProvider[], extra: Parameters<typeof routeDecisionProvider>[1] = {}) =>
    routeDecisionProvider(req, { providers, ...paths, ...extra });

  test("auto picks gemini by default, honors router preference, and explicit overrides", () => {
    const g = gem();
    const o = oai();
    const auto = route({}, [g, o]);
    expect(auto.ok && auto.provider.name).toBe("gemini-decisions");
    const pref = route({}, [g, o], { preference: ["openai"] });
    expect(pref.ok && pref.provider.name).toBe("openai-decisions");
    const explicit = route({}, [g, o], { provider: "openai" });
    expect(explicit.ok && explicit.provider.name).toBe("openai-decisions");
    const full = route({}, [g, o], { provider: "gemini-decisions", preference: ["openai"] });
    expect(full.ok && full.provider.name).toBe("gemini-decisions");
  });

  test("unknown provider override is refused", () => {
    const r = route({}, [gem(), oai()], { provider: "claude" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("unknown_provider");
  });

  test("audio/video/pdf pin strictly to gemini-decisions, even when another provider claims the modality", () => {
    const greedy = oai({ modalities: { audio: true, video: true, pdf: true, image: true, json: true } });
    for (const m of ["audio", "video", "pdf"] as const) {
      const r = route({ [m]: true }, [gem(), greedy], { preference: ["openai"] });
      expect(r.ok && r.provider.name).toBe("gemini-decisions");
      const x = route({ [m]: true }, [gem(), greedy], { provider: "openai" });
      expect(x.ok).toBe(false);
      if (!x.ok) expect(x.code).toBe("unsupported_modality");
      // Gemini unavailable: no silent substitution.
      const none = route({ [m]: true }, [gem({ configured: false }), greedy]);
      expect(none.ok).toBe(false);
    }
  });

  test("modality filter: an image request skips a text-only provider", () => {
    const textOnly = fake("openai-decisions", { modalities: {} });
    const r = route({ image: true }, [textOnly, gem()], { preference: ["openai"] });
    expect(r.ok && r.provider.name).toBe("gemini-decisions");
    expect(r.skipped).toEqual([expect.objectContaining({ provider: "openai-decisions", reason: "unsupported_modality" })]);
  });

  test("missing API key is skipped in auto and refused when explicit", () => {
    const r = route({}, [gem({ configured: false }), oai()]);
    expect(r.ok && r.provider.name).toBe("openai-decisions");
    const x = route({}, [gem({ configured: false }), oai()], { provider: "gemini" });
    expect(x.ok).toBe(false);
    if (!x.ok) expect(x.code).toBe("not_configured");
    const thrower = gem();
    thrower.isConfigured = () => {
      throw new Error("boom");
    };
    const t = route({}, [thrower], { provider: "gemini" });
    expect(!t.ok && t.code).toBe("not_configured");
  });

  test("an active cooldown (disk or memory) is skipped", () => {
    recordCooldown("gemini-decisions", "decisions: quota wall", 60_000, paths.cooldownPath);
    clearCooldowns(); // drop memory: the disk entry alone must still count
    expect(activeCooldown("gemini-decisions")).toBeUndefined(); // memory really is empty
    const r = route({}, [gem(), oai()]);
    expect(r.ok && r.provider.name).toBe("openai-decisions");
    const x = route({}, [gem(), oai()], { provider: "gemini" });
    expect(!x.ok && x.code).toBe("cooldown");
  });

  test("disabled providers are not auto-routed and an explicit one is refused", () => {
    const r = route({}, [gem(), oai()], { disabled: ["gemini"] });
    expect(r.ok && r.provider.name).toBe("openai-decisions");
    const x = route({}, [gem(), oai()], { disabled: ["gemini"], provider: "gemini" });
    expect(!x.ok && x.code).toBe("disabled");
  });

  test("an unserved model is skipped (auto) / refused (explicit)", () => {
    const x = route({}, [gem(), oai()], { provider: "gemini", model: "nope" });
    expect(!x.ok && x.code).toBe("invalid_model");
    const r = route({}, [gem(), oai()], { model: "openai-decisions-model" });
    expect(r.ok && r.provider.name).toBe("openai-decisions");
  });

  test("budget: exceeded spend, unreadable ledger and malformed budget file all refuse", () => {
    appendLedger(
      { ts: Date.now() - 1000, jobId: "j", adapter: "gemini-decisions", kind: "decision", cwd: dir, state: "done", exitCode: null, signal: null, durationMs: 1, summary: "", usage: { model: "m", calls: 1, items: 1, ok: 1, failed: 0, inputTokens: 1, outputTokens: 0, costUsd: 6, costIsEstimate: true } },
      paths.ledgerPath,
    );
    const exceeded = route({}, [gem()], { provider: "gemini" });
    expect(!exceeded.ok && exceeded.code).toBe("budget_refused");
    expect(!exceeded.ok && exceeded.error).toContain("budget exceeded");
    // Auto falls through to a provider with its own budget.
    const auto = route({}, [gem(), oai()]);
    expect(auto.ok && auto.provider.name).toBe("openai-decisions");

    const asDir = join(dir, "ledger-dir");
    mkdirSync(asDir);
    const unreadable = route({}, [gem(), oai()], { ledgerPath: asDir });
    expect(!unreadable.ok && unreadable.code).toBe("budget_refused");
    expect(!unreadable.ok && unreadable.error).toContain("ledger could not be read");

    writeFileSync(paths.budgetPath, "{not json");
    const malformed = route({}, [gem(), oai()], { ledgerPath: join(dir, "empty.jsonl") });
    expect(!malformed.ok && malformed.code).toBe("budget_refused");
  });

  test("legacy gemini decision spend counts toward gemini-decisions", () => {
    writeFileSync(paths.budgetPath, JSON.stringify({ gemini: { dailyUsd: 1 } }));
    appendLedger(
      { ts: Date.now() - 1000, jobId: "j", adapter: "gemini", kind: "default", cwd: dir, state: "done", exitCode: null, signal: null, durationMs: 1, summary: "", usage: { model: "m", calls: 1, items: 1, ok: 1, failed: 0, inputTokens: 1, outputTokens: 0, costUsd: 1.5, costIsEstimate: true } },
      paths.ledgerPath,
    );
    const r = route({}, [gem()], { provider: "gemini" });
    expect(!r.ok && r.code).toBe("budget_refused");
  });
});

// ── Batch ───────────────────────────────────────────────────────────────────

describe("runDecisionBatch", () => {
  test("runs every item, returns ordered results, and appends one sanitized ledger line", async () => {
    const g = gem();
    const out = await runDecisionBatch(request(), opts([g, oai()]));
    expect(out.ok && !out.dryRun).toBe(true);
    if (!out.ok || out.dryRun) return;
    expect(out.response.provider).toBe("gemini-decisions");
    expect(out.response.model).toBe("gemini-decisions-model");
    expect(out.response.results.map((r) => r.id)).toEqual(["item-0", "item-1", "item-2"]);
    expect(out.response.summary).toEqual({ items: 3, ok: 3, failed: 0, skipped: 0 });
    expect(out.response.usage.calls).toBe(3);
    expect(out.response.usage.costUsd).toBeCloseTo(0.0003);
    const lines = ledgerLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.adapter).toBe("gemini-decisions");
    expect(lines[0]!.kind).toBe("decision");
    expect(lines[0]!.state).toBe("done");
    expect(lines[0]!.usage).toMatchObject({ calls: 3, items: 3, ok: 3, failed: 0, model: "gemini-decisions-model" });
    expect(lines[0]!.summary).toBe(
      "gemini-decisions: model=gemini-decisions-model items=3 ok=3 failed=0 skipped=0 calls=3 input_tokens=30 output_tokens=0 cost_usd=0.000300",
    );
  });

  test("opts.provider overrides request.provider; request.provider applies otherwise", async () => {
    const g = gem();
    const o = oai();
    const a = await runDecisionBatch(request({ provider: "openai" }), opts([g, o]));
    expect(a.ok && !a.dryRun && a.response.provider).toBe("openai-decisions");
    const b = await runDecisionBatch(request({ provider: "openai" }), opts([g, o], { provider: "gemini" }));
    expect(b.ok && !b.dryRun && b.response.provider).toBe("gemini-decisions");
    const c = await runDecisionBatch(request({ provider: "bogus" }), opts([g, o]));
    expect(!c.ok && c.code).toBe("unknown_provider");
  });

  test("dryRun validates and estimates with zero provider calls and a calls:0 ledger line", async () => {
    const g = gem();
    const o = oai();
    const out = await runDecisionBatch(request({ dryRun: true }), opts([g, o]));
    expect(g.calls).toHaveLength(0);
    expect(o.calls).toHaveLength(0);
    expect(out.ok && out.dryRun).toBe(true);
    if (!out.ok || !out.dryRun) return;
    expect(out.provider).toBe("gemini-decisions");
    expect(out.estimate.items).toBe(3);
    expect(out.estimate.costUsd).toBeGreaterThan(0);
    const lines = ledgerLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.usage?.calls).toBe(0);
    expect(lines[0]!.summary).toContain("dry_run=true");
  });

  test("a refusal (budget, ledger, unknown provider) makes zero provider calls and writes no ledger line", async () => {
    const g = gem();
    writeFileSync(paths.budgetPath, JSON.stringify({ "gemini-decisions": { dailyUsd: 0 } }));
    const out = await runDecisionBatch(request(), opts([g], { provider: "gemini" }));
    expect(!out.ok && out.code).toBe("budget_refused");
    expect(g.calls).toHaveLength(0);
    expect(existsSync(paths.ledgerPath)).toBe(false);

    const asDir = join(dir, "ld");
    mkdirSync(asDir);
    writeFileSync(paths.budgetPath, "{}");
    const unreadable = await runDecisionBatch(request(), opts([g], { ledgerPath: asDir }));
    expect(!unreadable.ok && unreadable.code).toBe("budget_refused");
    expect(g.calls).toHaveLength(0);
  });

  test("estimate above maxCostUsd is refused before any call", async () => {
    const g = gem();
    const big = parseDecisionRequest(
      { questions: [{ id: "q", type: "boolean", instructions: "x" }], items: [{ id: "a", parts: [{ type: "text", text: "y".repeat(400_000) }] }], maxCostUsd: 0.000001 },
      { cwd: dir },
    );
    const out = await runDecisionBatch(big, opts([g], { provider: "gemini" }));
    expect(!out.ok && out.code).toBe("budget_refused");
    expect(!out.ok && out.error).toContain("exceeds this job's cap");
    expect(g.calls).toHaveLength(0);
  });

  test("bounded concurrency: default 4, explicit override, never above request.concurrency", async () => {
    const g = gem({ delayMs: 15 });
    await runDecisionBatch(request({}, 12), opts([g]));
    expect(DEFAULT_ENGINE_CONCURRENCY).toBe(4);
    expect(g.maxInFlight).toBe(4);

    const g2 = gem({ delayMs: 15 });
    await runDecisionBatch(request({}, 12), opts([g2], { concurrency: 2 }));
    expect(g2.maxInFlight).toBe(2);

    const g3 = gem({ delayMs: 15 });
    await runDecisionBatch(request({ concurrency: 1 }, 5), opts([g3]));
    expect(g3.maxInFlight).toBe(1);
  });

  test("per-item isolation: a throwing or failing item does not affect the rest", async () => {
    const g = gem({
      evaluate: (input) => {
        if (input.item.id === "item-1") throw new Error("kaboom with SECRET_TEXT");
        if (input.item.id === "item-2") return { id: "item-2", ok: false, error: "bad", errorCode: "bad_response", retryable: false };
        return okResult(input.item.id);
      },
    });
    const out = await runDecisionBatch(request({}, 4), opts([g]));
    if (!out.ok || out.dryRun) throw new Error("expected a run");
    expect(out.response.results.map((r) => r.ok)).toEqual([true, false, false, true]);
    const thrown = out.response.results[1]!;
    expect(!thrown.ok && thrown.error).not.toContain("SECRET_TEXT");
    expect(out.response.summary).toEqual({ items: 4, ok: 2, failed: 2, skipped: 0 });
    expect(ledgerLines()[0]!.state).toBe("failed");
  });

  test("an auth failure stops the batch (fatal) instead of burning every item", async () => {
    const g = gem({ evaluate: (input) => ({ id: input.item.id, ok: false, error: "auth", errorCode: "auth", retryable: false }) });
    const out = await runDecisionBatch(request({}, 6), opts([g], { concurrency: 1 }));
    if (!out.ok || out.dryRun) throw new Error("expected a run");
    expect(g.calls).toHaveLength(1);
    expect(out.response.summary).toMatchObject({ failed: 1, skipped: 5, stopped: "fatal" });
  });

  test("unknown-cost usage is charged the flat fail-closed rate, never $0", async () => {
    const g = gem({ evaluate: (input) => okResult(input.item.id, null) });
    const out = await runDecisionBatch(request({}, 2), opts([g], { concurrency: 1 }));
    if (!out.ok || out.dryRun) throw new Error("expected a run");
    expect(out.response.usage.costUsd).toBeCloseTo(2 * UNKNOWN_COST_CHARGE_USD);
    expect(out.response.usage.unknownCalls).toBe(2);
    const line = ledgerLines()[0]!;
    expect(line.usage?.costUsd).toBeCloseTo(2 * UNKNOWN_COST_CHARGE_USD);
    expect(line.usage?.unknownCalls).toBe(2);
  });

  test("mid-run budget cap stops dispatching and skips the rest", async () => {
    // Estimates are tiny but each item really costs $0.40: the $1 cap admits only what fits.
    const g = gem({ evaluate: (input) => okResult(input.item.id, 0.4) });
    const out = await runDecisionBatch(request({ maxCostUsd: 1 }, 5), opts([g], { concurrency: 1 }));
    if (!out.ok || out.dryRun) throw new Error("expected a run");
    expect(g.calls).toHaveLength(3);
    expect(out.response.summary).toEqual({ items: 5, ok: 3, failed: 0, skipped: 2, stopped: "budget" });
    expect(ledgerLines()[0]!.summary).toContain("stopped=budget");
  });

  test("a 429 wall records a cooldown and stops (circuit) without fallback", async () => {
    const g = gem({
      evaluate: (input, n) =>
        n >= 2 ? { id: input.item.id, ok: false, error: "rate limited", errorCode: "rate_limit", retryable: true, retryAfterMs: 30_000 } : okResult(input.item.id),
    });
    const o = oai();
    const out = await runDecisionBatch(request({}, 4), opts([g, o], { concurrency: 1 }));
    if (!out.ok || out.dryRun) throw new Error("expected a run");
    expect(o.calls).toHaveLength(0);
    expect(out.response.summary).toEqual({ items: 4, ok: 1, failed: 1, skipped: 2, stopped: "circuit" });
    const cd = activeCooldown("gemini-decisions", paths.cooldownPath);
    expect(cd?.reason).toBe("decisions: rate_limit wall");
    expect(cd!.untilMs - Date.now()).toBeLessThanOrEqual(30_000);
    const onDisk = JSON.parse(readFileSync(paths.cooldownPath, "utf8"));
    expect(onDisk["gemini-decisions"].reason).toBe("decisions: rate_limit wall");
  });

  test("quota wall with fallback moves unanswered items to the next provider (its default model) and bills each separately", async () => {
    const g = gem({
      models: ["g-1", "g-2"],
      evaluate: (input, n) => (n >= 2 ? { id: input.item.id, ok: false, error: "quota", errorCode: "quota", retryable: false } : okResult(input.item.id, 0.01)),
    });
    const o = oai({ evaluate: (input) => okResult(input.item.id, 0.02) });
    const out = await runDecisionBatch(request({ model: "g-2" }, 4), opts([g, o], { concurrency: 1, fallback: true }));
    if (!out.ok || out.dryRun) throw new Error("expected a run");
    expect(out.response.summary).toEqual({ items: 4, ok: 4, failed: 0, skipped: 0 });
    expect(g.calls.map((c) => c.model)).toEqual(["g-2", "g-2"]);
    expect(o.calls.map((c) => c.item.id)).toEqual(["item-1", "item-2", "item-3"]);
    expect(o.calls.every((c) => c.model === "openai-decisions-model")).toBe(true);
    expect(out.byProvider.map((r) => [r.provider, r.items, r.ok])).toEqual([
      ["gemini-decisions", 1, 1],
      ["openai-decisions", 3, 3],
    ]);
    const lines = ledgerLines();
    expect(lines.map((l) => l.adapter)).toEqual(["gemini-decisions", "openai-decisions"]);
    expect(lines[0]!.usage?.costUsd).toBeCloseTo(0.01);
    expect(lines[1]!.usage?.costUsd).toBeCloseTo(0.06);
    expect(lines[0]!.summary).toContain("fallback=openai-decisions");
    expect(activeCooldown("gemini-decisions", paths.cooldownPath)).toBeDefined();
    // A later batch routes around the cooldown.
    const next = routeDecisionProvider({}, { providers: [g, o], ...paths });
    expect(next.ok && next.provider.name).toBe("openai-decisions");
  });

  test("pinned media never falls back: a gemini wall on an audio batch stops", async () => {
    const g = gem({ evaluate: (input) => ({ id: input.item.id, ok: false, error: "quota", errorCode: "quota", retryable: false }) });
    const o = oai({ modalities: { audio: true } });
    const req = parseDecisionRequest({ questions: [{ id: "q", type: "boolean", instructions: "x" }], items: [...audioItems, { id: "b", parts: [{ type: "text", text: "t" }] }] }, { cwd: dir });
    const out = await runDecisionBatch(req, opts([g, o], { concurrency: 1, fallback: true }));
    if (!out.ok || out.dryRun) throw new Error("expected a run");
    expect(o.calls).toHaveLength(0);
    expect(out.response.summary.stopped).toBe("circuit");
  });

  test("an audio batch routes to gemini even when the router prefers openai", async () => {
    const g = gem();
    const req = parseDecisionRequest({ questions: [{ id: "q", type: "boolean", instructions: "x" }], items: audioItems }, { cwd: dir });
    const out = await runDecisionBatch(req, opts([g, oai({ modalities: { audio: true } })], { preference: ["openai"] }));
    expect(out.ok && !out.dryRun && out.response.provider).toBe("gemini-decisions");
    const refused = await runDecisionBatch(req, opts([g, oai()], { provider: "openai" }));
    expect(!refused.ok && refused.code).toBe("unsupported_modality");
  });

  test("outputPath: written privately inside cwd; escapes are refused before any call", async () => {
    const g = gem();
    const missing = await runDecisionBatch(request(), opts([g], { outputPath: "out/results.json" }));
    expect(!missing.ok && missing.code).toBe("invalid_output_path"); // checked before any spend
    expect(g.calls).toHaveLength(0);
    mkdirSync(join(dir, "out"));
    const isDir = await runDecisionBatch(request(), opts([g], { outputPath: "out" }));
    expect(!isDir.ok && isDir.code).toBe("invalid_output_path");
    expect(g.calls).toHaveLength(0);
    const g2 = gem();
    const ok = await runDecisionBatch(request(), opts([g2], { outputPath: "out/results.json" }));
    if (!ok.ok || ok.dryRun) throw new Error("expected a run");
    const file = join(dir, "out", "results.json");
    expect(ok.response.artifactPath).toBe(file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const body = JSON.parse(readFileSync(file, "utf8"));
    expect(body.results).toHaveLength(3);
    expect(body.summary.ok).toBe(3);

    for (const bad of ["../escape.json", "/etc/sdd-escape.json", "-rf", join(tmpdir(), "elsewhere.json")]) {
      const g3 = gem();
      const r = await runDecisionBatch(request(), opts([g3], { outputPath: bad }));
      expect(!r.ok && r.code).toBe("invalid_output_path");
      expect(g3.calls).toHaveLength(0);
    }
  });

  test("privacy: no prompt, item id, item content, option label, error text or answer reaches the ledger or cooldown store", async () => {
    const S = {
      instr: "SENTINEL_INSTRUCTION_7d1",
      text: "SENTINEL_ITEM_TEXT_9a2",
      id: "SENTINEL_ITEM_ID_4c3",
      label: "SENTINEL_LABEL_5e4",
      err: "SENTINEL_ERROR_TEXT_6f5",
    };
    const req = parseDecisionRequest(
      {
        questions: [
          { id: "q", type: "boolean", instructions: S.instr },
          { id: "c", type: "choice", instructions: S.instr, options: [S.label, "other"] },
        ],
        items: [
          { id: S.id, parts: [{ type: "text", text: S.text }, { type: "json", data: { k: S.text } }] },
          { id: "two", parts: [{ type: "text", text: S.text }] },
          { id: "three", parts: [{ type: "text", text: S.text }] },
        ],
      },
      { cwd: dir },
    );
    const g = gem({
      evaluate: (input, n) =>
        n === 1
          ? {
              id: input.item.id,
              ok: true,
              answers: { c: { type: "choice", choice: S.label, probabilities: { [S.label]: 1 }, confidence: 1 } },
              usage: { calls: 1, inputTokens: 1, outputTokens: 0, costUsd: 0.001 },
              seconds: 0,
            }
          : { id: input.item.id, ok: false, error: S.err, errorCode: "quota", retryable: false },
    });
    const o = oai({ evaluate: (input) => ({ id: input.item.id, ok: false, error: S.err, errorCode: "bad_response", retryable: false }) });
    await runDecisionBatch(req, opts([g, o], { concurrency: 1, fallback: true }));
    await runDecisionBatch({ ...req, dryRun: true }, opts([gem(), oai()], { cooldownPath: join(dir, "cd2.json") }));
    const raw = readFileSync(paths.ledgerPath, "utf8") + readFileSync(paths.cooldownPath, "utf8");
    for (const s of Object.values(S)) expect(raw).not.toContain(s);
    expect(raw).not.toContain("answers");
  });

  test("an unwritable outputPath target still records the billed batch in the ledger", async () => {
    const ro = join(dir, "ro");
    mkdirSync(ro);
    chmodSync(ro, 0o500); // passes the up-front checks, fails the write
    const g = gem();
    const out = await runDecisionBatch(request(), opts([g], { outputPath: "ro/out.json" }));
    chmodSync(ro, 0o700);
    if (!out.ok || out.dryRun) throw new Error("expected a run");
    expect(g.calls).toHaveLength(3);
    expect(out.outputError).toBeDefined();
    expect(out.response.artifactPath).toBeUndefined();
    expect(ledgerLines()).toHaveLength(1);
  });
});

describe("runDecisionBatch hardening", () => {
  test("outputPath may never resolve onto the ledger, cooldown store or budget file (directly or via symlink)", async () => {
    for (const target of ["ledger.jsonl", "cooldowns.json", "budget.json"]) {
      const g = gem();
      const r = await runDecisionBatch(request(), opts([g], { outputPath: target }));
      expect(!r.ok && r.code).toBe("invalid_output_path");
      expect(g.calls).toHaveLength(0);
    }
    appendLedger(
      { ts: Date.now(), jobId: "j", adapter: "codex", kind: "default", cwd: dir, state: "done", exitCode: 0, signal: null, durationMs: 1, summary: "keep", usage: null },
      paths.ledgerPath,
    );
    const before = readFileSync(paths.ledgerPath, "utf8");
    symlinkSync(paths.ledgerPath, join(dir, "alias.json"));
    const g = gem();
    const r = await runDecisionBatch(request(), opts([g], { outputPath: "alias.json" }));
    expect(!r.ok && r.code).toBe("invalid_output_path");
    expect(g.calls).toHaveLength(0);
    expect(readFileSync(paths.ledgerPath, "utf8")).toBe(before);
  });

  test("overlapping batches share in-flight budget holds: a nearly exhausted cap admits only one", async () => {
    const req = request({}, 3);
    const e = perItemEstimate(req);
    writeFileSync(paths.budgetPath, JSON.stringify({ "gemini-decisions": { dailyUsd: 4.5 * e, monthlyUsd: 100 } }));
    const mk = () => gem({ price: PRICE, delayMs: 20, evaluate: (i) => okResult(i.item.id, e) });
    const ga = mk();
    const gb = mk();
    const [a, b] = await Promise.all([
      runDecisionBatch(req, opts([ga], { provider: "gemini" })),
      runDecisionBatch(req, opts([gb], { provider: "gemini" })),
    ]);
    expect(a.ok && !a.dryRun && a.response.summary.ok).toBe(3);
    expect(!b.ok && b.code).toBe("budget_refused");
    expect(!b.ok && b.error).toContain("reserved by batches in flight");
    expect(gb.calls).toHaveLength(0);
    expect(ledgerSpend()).toBeLessThanOrEqual(4.5 * e + 1e-9);
    // Settled: the hold is released and the ledger alone now governs (1.5e left fits one item).
    const one = await runDecisionBatch(request({}, 1), opts([mk()], { provider: "gemini" }));
    expect(one.ok && !one.dryRun && one.response.summary.ok).toBe(1);
  });

  test("an output directory swapped for an outside symlink during the provider call is refused", async () => {
    const outside = mkdtempSync(join(tmpdir(), "sdd-outside-"));
    try {
      mkdirSync(join(dir, "out"));
      const g = gem({
        evaluate: (i) => {
          renameSync(join(dir, "out"), join(dir, "out-moved"));
          symlinkSync(outside, join(dir, "out"));
          return okResult(i.item.id);
        },
      });
      const out = await runDecisionBatch(request({}, 1), opts([g], { outputPath: "out/results.json" }));
      if (!out.ok || out.dryRun) throw new Error("expected a run");
      expect(out.outputError).toContain("outside the job cwd");
      expect(out.response.artifactPath).toBeUndefined();
      expect(readdirSync(outside)).toEqual([]);
      expect(readdirSync(join(dir, "out-moved"))).toEqual([]);
      expect(ledgerLines()).toHaveLength(1);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  describe("fallback under concurrency counts primary items still in flight against maxCostUsd", () => {
    const run = async (capInItems: number) => {
      const base = request({}, 4);
      const e = perItemEstimate(base);
      const req = { ...base, maxCostUsd: capInItems * e };
      // item-0 hits a BILLED quota wall at once; items 1-3 are still in flight on gemini.
      const g = gem({
        price: PRICE,
        evaluate: async (i) => {
          if (i.item.id === "item-0") return { id: "item-0", ok: false, error: "quota", errorCode: "quota", retryable: false, usage: { calls: 1, inputTokens: 1, outputTokens: 0, costUsd: e } };
          await Bun.sleep(30);
          return okResult(i.item.id, e);
        },
      });
      const o = oai({ price: PRICE, evaluate: (i) => okResult(i.item.id, e) });
      const out = await runDecisionBatch(req, opts([g, o], { concurrency: 4, fallback: true }));
      if (!out.ok || out.dryRun) throw new Error("expected a run");
      return { out, o, e, cap: req.maxCostUsd };
    };

    test("tight cap: the fallback is not admitted, spend stays within maxCostUsd", async () => {
      const { out, o, cap } = await run(4.5);
      expect(o.calls).toHaveLength(0);
      expect(out.response.usage.costUsd).toBeLessThanOrEqual(cap + 1e-9);
      expect(ledgerSpend()).toBeLessThanOrEqual(cap + 1e-9);
      expect(out.response.summary).toMatchObject({ ok: 3, failed: 1 });
    });

    test("room for the retry: the fallback runs it and the total still fits", async () => {
      const { out, o, cap } = await run(5.01);
      expect(o.calls.map((c) => c.item.id)).toEqual(["item-0"]);
      expect(out.response.summary).toEqual({ items: 4, ok: 4, failed: 0, skipped: 0 });
      expect(ledgerSpend()).toBeLessThanOrEqual(cap + 1e-9);
    });
  });

  test("a provider-redacted result id is preserved; results map to items by position", async () => {
    const g = gem({ evaluate: (i) => ({ ...okResult(i.item.id), id: i.item.id === "item-1" ? "[redacted]" : i.item.id }) });
    const out = await runDecisionBatch(request(), opts([g], { concurrency: 3 }));
    if (!out.ok || out.dryRun) throw new Error("expected a run");
    expect(out.response.results.map((r) => r.id)).toEqual(["item-0", "[redacted]", "item-2"]);
    expect(out.response.summary).toEqual({ items: 3, ok: 3, failed: 0, skipped: 0 });
  });
});

// ── Ledger generalization ──────────────────────────────────────────────────

describe("ledger generalization", () => {
  test("ledgerSummary: decision providers keep only safe status tokens; idempotent", () => {
    const raw =
      'gemini-decisions: model=gemini-decision-2 items=3 ok=2 failed=1 calls=3 cost_usd=0.0003 stopped=circuit failed_ids=a,b first_error=quoted secret answers={"x":1}';
    const out = ledgerSummary("gemini-decisions", raw);
    expect(out).toBe("gemini-decisions: model=gemini-decision-2 items=3 ok=2 failed=1 calls=3 cost_usd=0.0003 stopped=circuit failed_ids=2");
    expect(ledgerSummary("gemini-decisions", out)).toBe(out);
    expect(ledgerSummary("openai-decisions", "openai-decisions: model=<script>bad</script> items=1 prompt=leak")).toBe("openai-decisions: items=1");
    // A foreign prefix is replaced by the adapter's own name.
    expect(ledgerSummary("openai-decisions", "anything else items=2")).toBe("openai-decisions: items=2");
    // Legacy gemini unchanged.
    expect(ledgerSummary("gemini", "gemini: items=1 ok=1 failed=0 answers={}")).toBe("gemini: items=1 ok=1 failed=0");
    expect(ledgerSummary("codex", "free text kept")).toBe("free text kept");
  });

  test("loadBudget: decision blocks merge per field over inherited gemini then defaults; include materializes them", () => {
    const p = join(dir, "b.json");
    expect(loadBudget(join(dir, "missing.json"))).toEqual({ gemini: { dailyUsd: 5, monthlyUsd: 50, vision: { dailyUsd: 15, monthlyUsd: 150 } } });
    const inc = loadBudget(join(dir, "missing.json"), { include: ["gemini-decisions", "openai-decisions", "codex"] });
    expect(inc["gemini-decisions"]).toEqual({ dailyUsd: 5, monthlyUsd: 50 });
    expect(inc["openai-decisions"]).toEqual({ dailyUsd: 5, monthlyUsd: 50 });
    expect(inc.codex).toBeUndefined();
    writeFileSync(p, JSON.stringify({ gemini: { dailyUsd: 2 }, "gemini-decisions": { monthlyUsd: 9 }, "openai-decisions": { dailyUsd: 1 } }));
    const b = loadBudget(p);
    expect(b["gemini-decisions"]).toEqual({ dailyUsd: 2, monthlyUsd: 9 });
    expect(b["openai-decisions"]).toEqual({ dailyUsd: 1, monthlyUsd: 50 });
  });
});
