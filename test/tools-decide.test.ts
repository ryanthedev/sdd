/**
 * The `decide` MCP tool: hermetic — fake decision providers, temp budget /
 * ledger / cooldown files, temp cwd. No network, no child process, never the
 * user's real ledger.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { DecisionEvaluateInput, DecisionItemResult, DecisionModalities, DecisionProvider } from "../src/decisions/types.ts";
import { clearCooldowns } from "../src/lib/cooldown.ts";
import { readLedger } from "../src/lib/ledger.ts";
import { createDecideTool, type DecideToolDeps, inputShape } from "../src/tools/decide.ts";
import { createRuntime, type Runtime } from "../src/tools/runtime.ts";
import type { ToolResult } from "../src/tools/shared.ts";

// ── Fixtures ────────────────────────────────────────────────────────────────

let dir: string;
let paths: { budgetPath: string; ledgerPath: string; cooldownPath: string };
let rt: Runtime;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sdd-decide-"));
  paths = { budgetPath: join(dir, "budget.json"), ledgerPath: join(dir, "ledger.jsonl"), cooldownPath: join(dir, "cooldowns.json") };
  rt = createRuntime({ ...paths, adaptersDir: join(dir, "no-adapters") });
  clearCooldowns();
});
afterEach(() => {
  clearCooldowns();
  rmSync(dir, { recursive: true, force: true });
});

interface FakeOpts {
  modalities?: DecisionModalities;
  configured?: boolean;
  delayMs?: number;
  evaluate?: (input: DecisionEvaluateInput, n: number) => DecisionItemResult | Promise<DecisionItemResult>;
}

interface FakeProvider extends DecisionProvider {
  calls: DecisionEvaluateInput[];
  maxInFlight: number;
}

function okResult(id: string, costUsd = 0.0001): DecisionItemResult {
  return {
    id,
    ok: true,
    answers: { q: { type: "boolean", probability: 0.9, answer: true, confidence: null } },
    usage: { calls: 1, inputTokens: 10, outputTokens: 0, costUsd },
    seconds: 0.01,
  };
}

/** Resolves after `ms`, or early with a cancelled result when `signal` aborts. */
function sleepOrAbort(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) return resolve(false);
    const t = setTimeout(() => resolve(true), ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      resolve(false);
    });
  });
}

function fake(name: string, o: FakeOpts = {}): FakeProvider {
  const model = `${name}-model`;
  let inFlight = 0;
  const p: FakeProvider = {
    name,
    defaultModel: model,
    models: [model, `${name}-alt`],
    modalities: o.modalities ?? { image: true, json: true },
    pricing: { [model]: { inputPerMTokUsd: 0.1, outputPerMTokUsd: 0 }, [`${name}-alt`]: { inputPerMTokUsd: 0.1, outputPerMTokUsd: 0 } },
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
        if (o.delayMs !== undefined) {
          const finished = await sleepOrAbort(o.delayMs, input.signal);
          if (!finished) return { id: input.item.id, ok: false, error: "aborted", errorCode: "cancelled", retryable: false };
        }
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

const questions = [{ id: "q", type: "boolean", instructions: "Is it good?" }];
const items = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `item-${i}`, parts: [{ type: "text", text: `text ${i}` }] }));

function tool(providers: DecisionProvider[], extra: DecideToolDeps = {}) {
  return createDecideTool(rt, { providers, ...paths, cwd: () => dir, ...extra });
}

type Args = Parameters<ReturnType<typeof createDecideTool>["handler"]>[0];

function text(r: ToolResult): string {
  return r.content.map((c) => c.text).join("\n");
}

function structured(r: ToolResult): Record<string, unknown> {
  expect(r.structuredContent).toBeDefined();
  return r.structuredContent ?? {};
}

const ledgerLines = () => readLedger({ path: paths.ledgerPath });

// ── Schema ──────────────────────────────────────────────────────────────────

describe("decide input schema", () => {
  const schema = z.object(inputShape);

  test("accepts the documented options", () => {
    const parsed = schema.safeParse({
      questions,
      items: items(1),
      provider: "openai",
      model: "m",
      dryRun: true,
      outputPath: "out.json",
      imageResolution: "ultra_high",
      maxConcurrency: 8,
      allowFallback: true,
      timeoutMs: 1000,
    });
    expect(parsed.success).toBe(true);
    expect(schema.safeParse({ requestPath: "req.json" }).success).toBe(true);
    // Legacy keyed-object questions are accepted by the schema (normalized later).
    expect(schema.safeParse({ questions: { q: { type: "noul", instructions: "x" } }, items: items(1) }).success).toBe(true);
  });

  test("rejects out-of-range and unknown enum values", () => {
    expect(schema.safeParse({ provider: "claude" }).success).toBe(false);
    expect(schema.safeParse({ imageResolution: "huge" }).success).toBe(false);
    expect(schema.safeParse({ maxConcurrency: 0 }).success).toBe(false);
    expect(schema.safeParse({ maxConcurrency: 33 }).success).toBe(false);
    expect(schema.safeParse({ maxConcurrency: 1.5 }).success).toBe(false);
    expect(schema.safeParse({ timeoutMs: 0 }).success).toBe(false);
    expect(schema.safeParse({ requestPath: "" }).success).toBe(false);
  });

  test("tool metadata", () => {
    const t = tool([gem()]);
    expect(t.name).toBe("decide");
    expect(t.description).toContain("IN-PROCESS");
  });
});

// ── Input handling ──────────────────────────────────────────────────────────

describe("decide input handling", () => {
  test("refuses both inline and requestPath", async () => {
    const g = gem();
    const r = await tool([g]).handler({ questions, items: items(1), requestPath: "req.json" });
    expect(r.isError).toBe(true);
    expect(structured(r).code).toBe("conflicting_args");
    expect(g.calls.length).toBe(0);
  });

  test("refuses neither, and half an inline request", async () => {
    const g = gem();
    const none = await tool([g]).handler({});
    expect(structured(none).code).toBe("missing_request");
    const half = await tool([g]).handler({ questions });
    expect(structured(half).code).toBe("missing_request");
    expect(g.calls.length).toBe(0);
    expect(existsSync(paths.ledgerPath)).toBe(false);
  });

  test("schema errors come back as invalid_request with zero calls", async () => {
    const g = gem();
    const r = await tool([g]).handler({ questions: [{ id: "q", type: "bogus", instructions: "x" }], items: items(1) });
    expect(r.isError).toBe(true);
    expect(structured(r).code).toBe("invalid_request");
    expect(text(r)).toContain("decision request");
    expect(g.calls.length).toBe(0);
  });

  test("reads a request file; relative media resolves against its directory", async () => {
    const sub = join(dir, "reqs");
    mkdirSync(sub);
    writeFileSync(join(sub, "pic.png"), "PNG");
    writeFileSync(
      join(sub, "req.json"),
      JSON.stringify({ questions, items: [{ id: "a", parts: [{ type: "image", path: "pic.png" }] }] }),
    );
    const g = gem();
    const r = await tool([g]).handler({ requestPath: "reqs/req.json" });
    expect(r.isError).toBeUndefined();
    expect(g.calls.length).toBe(1);
    const part = g.calls[0]?.item.parts[0];
    expect(part?.type).toBe("image");
    if (part?.type === "image") expect(part.source).toEqual({ kind: "path", path: realpathSync(join(sub, "pic.png")) });
  });

  test("request file problems: missing, bad JSON, non-object, option injection", async () => {
    const g = gem();
    const missing = await tool([g]).handler({ requestPath: "nope.json" });
    expect(structured(missing).code).toBe("invalid_request_path");
    writeFileSync(join(dir, "bad.json"), "{not json");
    const bad = await tool([g]).handler({ requestPath: "bad.json" });
    expect(structured(bad).code).toBe("invalid_request");
    writeFileSync(join(dir, "arr.json"), "[1,2]");
    const arr = await tool([g]).handler({ requestPath: "arr.json" });
    expect(structured(arr).code).toBe("invalid_request");
    const inject = await tool([g]).handler({ requestPath: "--etc" });
    expect(structured(inject).code).toBe("invalid_request_path");
    expect(g.calls.length).toBe(0);
  });

  test("a request file outside the cwd is refused unread", async () => {
    const outside = mkdtempSync(join(tmpdir(), "sdd-decide-req-outside-"));
    try {
      writeFileSync(join(outside, "req.json"), JSON.stringify({ questions, items: items(1) }));
      let reads = 0;
      const g = gem();
      const r = await tool([g], { readText: () => { reads += 1; return "{}"; } }).handler({ requestPath: join(outside, "req.json") });
      expect(structured(r).code).toBe("invalid_request_path");
      expect(text(r)).toContain("inside the cwd");
      const dotdot = await tool([g]).handler({ requestPath: "../req.json" });
      expect(structured(dotdot).code).toBe("invalid_request_path");
      expect(reads).toBe(0);
      expect(g.calls.length).toBe(0);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("request JSON cannot lift media containment", async () => {
    const g = gem();
    const r = await tool([g]).handler({ questions, items: items(1), requestPath: undefined });
    expect(r.isError).toBeUndefined();
    writeFileSync(join(dir, "req.json"), JSON.stringify({ questions, items: items(1), allowOutsidePaths: true }));
    const refused = await tool([g]).handler({ requestPath: "req.json" });
    expect(structured(refused).code).toBe("invalid_request");
  });

  test("a media path outside the cwd is refused before any call", async () => {
    const outside = mkdtempSync(join(tmpdir(), "sdd-decide-outside-"));
    try {
      writeFileSync(join(outside, "x.png"), "PNG");
      const g = gem();
      const r = await tool([g]).handler({ questions, items: [{ id: "a", parts: [{ type: "image", path: join(outside, "x.png") }] }] });
      expect(r.isError).toBe(true);
      expect(g.calls.length).toBe(0);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

// ── Running ─────────────────────────────────────────────────────────────────

describe("decide run", () => {
  test("inline batch runs in-process: results, usage, ledger line, no jobs spawned", async () => {
    const g = gem();
    const r = await tool([g, oai()]).handler({ questions, items: items(3) });
    expect(r.isError).toBeUndefined();
    const s = structured(r);
    expect(s.provider).toBe("gemini-decisions");
    expect(s.model).toBe("gemini-decisions-model");
    expect(s.calibration).toBe("native");
    expect(s.dryRun).toBe(false);
    expect(Array.isArray(s.results) ? s.results.length : -1).toBe(3);
    expect(s.usage).toMatchObject({ calls: 3 });
    expect(s.artifactPath).toBeUndefined();
    expect(text(r)).toContain("3/3 ok");
    expect(g.calls.length).toBe(3);
    expect(rt.jobStore.list().length).toBe(0);
    const lines = ledgerLines();
    expect(lines.length).toBe(1);
    expect(lines[0]?.adapter).toBe("gemini-decisions");
    expect(lines[0]?.kind).toBe("decision");
  });

  test("provider override routes to openai; model override is passed through", async () => {
    const g = gem();
    const o = oai();
    const r = await tool([g, o]).handler({ questions, items: items(2), provider: "openai", model: "openai-decisions-alt" });
    const s = structured(r);
    expect(s.provider).toBe("openai-decisions");
    expect(s.model).toBe("openai-decisions-alt");
    expect(g.calls.length).toBe(0);
    expect(o.calls.every((c) => c.model === "openai-decisions-alt")).toBe(true);
  });

  test("tool provider wins over the request's provider", async () => {
    writeFileSync(join(dir, "req.json"), JSON.stringify({ questions, items: items(1), provider: "openai" }));
    const g = gem();
    const o = oai();
    const r = await tool([g, o]).handler({ requestPath: "req.json", provider: "gemini" });
    expect(structured(r).provider).toBe("gemini-decisions");
    expect(o.calls.length).toBe(0);
  });

  test("an explicit but unconfigured provider is refused, never replaced", async () => {
    const g = gem();
    const o = oai({ configured: false });
    const r = await tool([g, o]).handler({ questions, items: items(1), provider: "openai" });
    expect(r.isError).toBe(true);
    expect(structured(r).code).toBe("not_configured");
    expect(g.calls.length).toBe(0);
  });

  test("audio items pin to gemini; openai explicit is refused as unsupported", async () => {
    const o = oai({ modalities: { image: true, audio: true } });
    const audio = [{ id: "a", parts: [{ type: "audio", data: "AAAA", mimeType: "audio/mp3" }] }];
    const r = await tool([gem({ configured: false }), o]).handler({ questions, items: audio, provider: "openai" });
    expect(r.isError).toBe(true);
    expect(structured(r).code).toBe("unsupported_modality");
    expect(o.calls.length).toBe(0);
  });

  test("dryRun arg: estimate only, zero provider calls, chartered keys present", async () => {
    const g = gem();
    const r = await tool([g]).handler({ questions, items: items(4), dryRun: true });
    expect(r.isError).toBeUndefined();
    const s = structured(r);
    expect(s.dryRun).toBe(true);
    expect(s.results).toEqual([]);
    expect(s.usage).toMatchObject({ calls: 0, costUsd: 0 });
    expect(s.calibration).toBe("native");
    expect(s.estimate).toMatchObject({ items: 4 });
    expect(text(r)).toContain("No provider calls made");
    expect(g.calls.length).toBe(0);
  });

  test("a request file's dryRun:true is kept when the arg is absent", async () => {
    writeFileSync(join(dir, "req.json"), JSON.stringify({ questions, items: items(2), dryRun: true }));
    const g = gem();
    const r = await tool([g]).handler({ requestPath: "req.json" });
    expect(structured(r).dryRun).toBe(true);
    expect(g.calls.length).toBe(0);
  });

  test("dryRun:false overrides a request file's dryRun:true", async () => {
    writeFileSync(join(dir, "req.json"), JSON.stringify({ questions, items: items(2), dryRun: true }));
    const g = gem();
    const r = await tool([g]).handler({ requestPath: "req.json", dryRun: false });
    expect(structured(r).dryRun).toBe(false);
    expect(g.calls.length).toBe(2);
  });

  test("imageResolution becomes the default resolution of image parts", async () => {
    const g = gem();
    const img = [
      { id: "a", parts: [{ type: "image", data: "AAAA", mimeType: "image/png" }] },
      { id: "b", parts: [{ type: "image", data: "AAAA", mimeType: "image/png", resolution: "low" }] },
    ];
    await tool([g]).handler({ questions, items: img, imageResolution: "ultra_high", maxConcurrency: 1 });
    const res = g.calls.map((c) => {
      const p = c.item.parts[0];
      return p?.type === "image" ? p.resolution : undefined;
    });
    expect(res).toEqual(["ultra_high", "low"]);
  });

  test("maxConcurrency bounds items in flight", async () => {
    const g = gem({ delayMs: 15 });
    await tool([g]).handler({ questions, items: items(8), maxConcurrency: 2 });
    expect(g.calls.length).toBe(8);
    expect(g.maxInFlight).toBe(2);
  });

  test("outputPath writes the artifact and returns artifactPath", async () => {
    mkdirSync(join(dir, "out"));
    const r = await tool([gem()]).handler({ questions, items: items(2), outputPath: "out/results.json" });
    const s = structured(r);
    expect(typeof s.artifactPath).toBe("string");
    const expected = typeof s.artifactPath === "string" ? s.artifactPath : "";
    expect(realpathSync(expected)).toBe(realpathSync(join(dir, "out", "results.json")));
    expect(text(r)).toContain(expected);
    const written: unknown = JSON.parse(readFileSync(expected, "utf8"));
    expect(written).toMatchObject({ provider: "gemini-decisions", summary: { ok: 2 } });
  });

  test("outputPath into a missing directory is refused before any call", async () => {
    const g = gem();
    const r = await tool([g]).handler({ questions, items: items(1), outputPath: "missing/results.json" });
    expect(structured(r).code).toBe("invalid_output_path");
    expect(g.calls.length).toBe(0);
  });

  test("outputPath outside the cwd is refused with zero calls", async () => {
    const g = gem();
    const r = await tool([g]).handler({ questions, items: items(1), outputPath: join(tmpdir(), "elsewhere-decide.json") });
    expect(r.isError).toBe(true);
    expect(structured(r).code).toBe("invalid_output_path");
    expect(g.calls.length).toBe(0);
  });

  test("outputPath onto the ledger is refused", async () => {
    const r = await tool([gem()], { ledgerPath: join(dir, "ledger.jsonl") }).handler({ questions, items: items(1), outputPath: "ledger.jsonl" });
    expect(structured(r).code).toBe("invalid_output_path");
  });

  const wall = (input: DecisionEvaluateInput): DecisionItemResult => ({
    id: input.item.id,
    ok: false,
    error: "quota",
    errorCode: "quota",
    retryable: false,
  });

  test("without allowFallback a quota wall stops the batch (circuit)", async () => {
    const o = oai();
    const r = await tool([gem({ evaluate: wall }), o]).handler({ questions, items: items(3), maxConcurrency: 1 });
    expect(r.isError).toBe(true);
    const s = structured(r);
    expect(s.summary).toMatchObject({ stopped: "circuit", ok: 0 });
    expect(text(r)).toContain("Stopped: circuit");
    expect(o.calls.length).toBe(0);
  });

  test("allowFallback moves unanswered items to the next provider", async () => {
    const o = oai();
    const r = await tool([gem({ evaluate: wall }), o]).handler({ questions, items: items(3), maxConcurrency: 1, allowFallback: true });
    expect(r.isError).toBeUndefined();
    const s = structured(r);
    expect(s.summary).toMatchObject({ ok: 3 });
    expect(o.calls.length).toBe(3);
    expect(text(r)).toContain("Fell back to openai-decisions");
    expect(Array.isArray(s.byProvider) ? s.byProvider.length : 0).toBe(2);
  });

  test("timeoutMs aborts in-flight calls and reports a timeout", async () => {
    const g = gem({ delayMs: 5_000 });
    const started = Date.now();
    const r = await tool([g]).handler({ questions, items: items(3), timeoutMs: 50, maxConcurrency: 1 });
    expect(Date.now() - started).toBeLessThan(2_000);
    const s = structured(r);
    expect(s.timedOut).toBe(true);
    expect(text(r)).toContain("timed out after 50 ms");
    const results = Array.isArray(s.results) ? s.results : [];
    expect(results.length).toBe(3);
    expect(g.calls.length).toBe(1);
    expect(g.calls[0]?.signal?.aborted).toBe(true);
  });

  test("budget refusal: a $0 daily cap refuses with zero calls", async () => {
    writeFileSync(paths.budgetPath, JSON.stringify({ "gemini-decisions": { dailyUsd: 0, monthlyUsd: 0 } }));
    const g = gem();
    const r = await tool([g]).handler({ questions, items: items(1), provider: "gemini" });
    expect(r.isError).toBe(true);
    expect(structured(r).code).toBe("budget_refused");
    expect(g.calls.length).toBe(0);
  });

  test("partial failure is reported with ok:true and per-item errors", async () => {
    const g = gem({
      evaluate: (input, n) =>
        n === 2 ? { id: input.item.id, ok: false, error: "bad", errorCode: "bad_response", retryable: false } : okResult(input.item.id),
    });
    const r = await tool([g]).handler({ questions, items: items(3), maxConcurrency: 1 });
    expect(r.isError).toBeUndefined();
    expect(structured(r).summary).toMatchObject({ ok: 2, failed: 1 });
    expect(text(r)).toContain("2/3 ok, 1 failed");
  });

  test("production deps fall back to the runtime's ledger/budget/cooldown paths", async () => {
    const g = gem();
    const t = createDecideTool(rt, { providers: [g], cwd: () => dir });
    await t.handler({ questions, items: items(1) } satisfies Args);
    expect(ledgerLines().length).toBe(1);
  });
});
