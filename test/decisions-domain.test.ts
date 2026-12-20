/**
 * Pure decision domain: src/decisions/types.ts (purity), schema.ts (canonical +
 * legacy gemini-decide normalization, path barricade, modalities, dry-run
 * estimate) and budget.ts (per-provider fail-closed budgets). Every file lives
 * in a realpath'd temp dir; nothing touches the real ~/.config or ledger.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkDecisionBudget,
  providerSpend,
  readBudgetFile,
  resolveProviderBudget,
  type BudgetFileRead,
} from "../src/decisions/budget.ts";
import {
  DecisionSchemaError,
  estimateDecisionRequest,
  missingModalities,
  normalizeQuestionType,
  parseDecisionRequest,
  requiredModalities,
} from "../src/decisions/schema.ts";
import { QUESTION_TYPE_ALIASES, type DecisionPart, type DecisionRequest } from "../src/decisions/types.ts";
import { UNKNOWN_COST_CHARGE_USD, type LedgerEntry } from "../src/lib/ledger.ts";
import type { UsageRecord } from "../src/types.ts";

const tmpDirs: string[] = [];
const fresh = (): string => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "sdd-decisions-")));
  tmpDirs.push(d);
  return d;
};
const savedXdg = process.env.XDG_CONFIG_HOME;
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
});

const Q = [{ id: "ok", type: "boolean", instructions: "Is it ok?" }];
const textItem = [{ id: "a", parts: [{ type: "text", text: "hello" }] }];

function parse(raw: unknown, cwd: string = fresh()): DecisionRequest {
  return parseDecisionRequest(raw, { cwd });
}

function sourceOf(p: DecisionPart | undefined): unknown {
  return p !== undefined && "source" in p ? p.source : undefined;
}

// ── types.ts ────────────────────────────────────────────────────────────────

describe("types.ts purity", () => {
  test("has zero imports (no runtime/fs/network)", () => {
    const src = readFileSync(join(import.meta.dir, "..", "src", "decisions", "types.ts"), "utf8");
    expect(src).not.toMatch(/^\s*import\s/m);
    expect(src).not.toMatch(/\brequire\(/);
    expect(src).not.toMatch(/\bimport\(/);
  });

  test("alias table maps every legacy type to a canonical type", () => {
    expect(QUESTION_TYPE_ALIASES).toEqual({
      boolean: "boolean",
      choice: "choice",
      score: "score",
      noul: "boolean",
      predicate: "boolean",
      state: "choice",
    });
    expect(normalizeQuestionType("noul")).toBe("boolean");
    expect(normalizeQuestionType("toString")).toBeNull();
    expect(normalizeQuestionType(3)).toBeNull();
  });
});

// ── schema.ts: canonical ────────────────────────────────────────────────────

describe("parseDecisionRequest — canonical", () => {
  test("normalizes questions, parts and defaults", () => {
    const cwd = fresh();
    writeFileSync(join(cwd, "shot.png"), "x");
    const req = parse(
      {
        provider: "gemini-decisions",
        model: "gemini-decision-1",
        questions: [
          { id: "gone", type: "boolean", instructions: "Is the dialog gone?", trueDescription: "gone" },
          { id: "page", type: "choice", instructions: "What is shown?", options: ["spinner", { label: "error", description: "an error" }] },
          { id: "q", type: "score", instructions: "Quality?", rubric: "1 bad, 5 good" },
        ],
        items: [{ id: "shot", parts: [{ type: "text", text: "ctx" }, { type: "image", path: "shot.png", resolution: "high" }] }],
      },
      cwd,
    );
    expect(req.provider).toBe("gemini-decisions");
    expect(req.model).toBe("gemini-decision-1");
    expect(req.maxCostUsd).toBe(1);
    expect(req.dryRun).toBe(false);
    expect(req.concurrency).toBe(16);
    expect(req.questions).toEqual([
      { id: "gone", type: "boolean", instructions: "Is the dialog gone?", trueDescription: "gone" },
      { id: "page", type: "choice", instructions: "What is shown?", options: [{ label: "spinner", description: "" }, { label: "error", description: "an error" }] },
      { id: "q", type: "score", instructions: "Quality?", rubric: "1 bad, 5 good" },
    ]);
    expect(req.items[0]?.parts[1]).toEqual({
      type: "image",
      source: { kind: "path", path: join(cwd, "shot.png") },
      mimeType: "image/png",
      resolution: "high",
    });
  });

  test("model override wins over request.model", () => {
    const req = parseDecisionRequest({ model: "a", questions: Q, items: textItem }, { cwd: fresh(), model: "b" });
    expect(req.model).toBe("b");
  });

  test("concurrency clamps to 32; pdf, audio, video parts accepted", () => {
    const cwd = fresh();
    for (const f of ["a.pdf", "a.mp3", "a.mp4"]) writeFileSync(join(cwd, f), "x");
    const req = parse(
      {
        concurrency: 99,
        questions: Q,
        items: [{ id: "m", parts: [{ type: "pdf", path: "a.pdf" }, { type: "audio", path: "a.mp3" }, { type: "video", path: "a.mp4" }] }],
      },
      cwd,
    );
    expect(req.concurrency).toBe(32);
    expect(req.items[0]?.parts.map((p) => p.type)).toEqual(["pdf", "audio", "video"]);
  });

  test.each([
    [{ questions: [], items: textItem }, /questions must not be empty/],
    [{ questions: Q, items: [] }, /items must be a non-empty array/],
    [{ questions: [{ id: "x", type: "maybe", instructions: "?" }], items: textItem }, /needs type/],
    [{ questions: [{ id: "x", type: "boolean", instructions: "  " }], items: textItem }, /non-empty instructions/],
    [{ questions: [{ id: "bad id", type: "boolean", instructions: "?" }], items: textItem }, /must match/],
    [{ questions: [Q[0], Q[0]], items: textItem }, /duplicate question id/],
    [{ questions: Q, items: [textItem[0], textItem[0]] }, /duplicate item id/],
    [{ questions: [{ id: "c", type: "choice", instructions: "?", options: ["only"] }], items: textItem }, /at least two/],
    [{ questions: [{ id: "c", type: "choice", instructions: "?", options: ["a", "a"] }], items: textItem }, /duplicate option/],
    [{ questions: [{ id: "s", type: "score", instructions: "?" }], items: textItem }, /rubric/],
    [{ questions: Q, items: [{ id: "a", parts: [{ type: "gif", path: "x" }] }] }, /unsupported type/],
    [{ questions: Q, items: [{ id: "a", parts: [{ type: "image" }] }] }, /exactly one of/],
    [{ questions: Q, items: [{ id: "a", parts: [{ type: "image", uri: "https://x/y.png", data: "AAAA" }] }] }, /exactly one of/],
    [{ questions: Q, items: [{ id: "a", parts: [{ type: "image", uri: "file:///etc/passwd" }] }] }, /https/],
    [{ questions: Q, items: [{ id: "a", parts: [{ type: "image", uri: "http://x/y.png" }] }] }, /https/],
    [{ questions: Q, items: [{ id: "a", parts: [{ type: "video", uri: "https://www.youtube.com/watch?v=1" }] }] }, /YouTube/],
    [{ questions: Q, items: [{ id: "a", parts: [{ type: "image", data: "not base64!" }] }] }, /base64/],
    [{ questions: Q, items: [{ id: "a", parts: [{ type: "video", data: "AAAA", resolution: "low" }] }] }, /image parts only/],
    [{ questions: Q, items: [{ id: "a", parts: [{ type: "image", data: "AAAA", resolution: "max" }] }] }, /resolution/],
    [{ questions: Q, items: textItem, maxCostUsd: 0 }, /maxCostUsd/],
    [{ questions: Q, items: textItem, dryRun: "yes" }, /dryRun/],
    [{ questions: Q, items: textItem, allowOutsidePaths: 1 }, /allowOutsidePaths/],
    [{ questions: Q, items: textItem, allowOutsidePaths: true }, /allowOutsidePaths is not accepted in request JSON/],
    [{ questions: Q, items: [{ id: "a", parts: [{ type: "video", uri: "https://youtube.com/watch?v=1" }] }] }, /YouTube/],
    [{ questions: Q, items: [{ id: "a", parts: [{ type: "video", uri: "https://WWW.YOUTUBE.COM/watch?v=1" }] }] }, /YouTube/],
    [{ questions: Q, items: [{ id: "a", parts: [{ type: "video", uri: "https://m.youtube.com/watch?v=1" }] }] }, /YouTube/],
    [{ questions: Q, items: [{ id: "a", parts: [{ type: "video", uri: "https://YouTu.be/abc" }] }] }, /YouTube/],
    [{ questions: Q, items: [{ id: "a", parts: [{ type: "video", uri: "https://www.youtu.be/abc" }] }] }, /YouTube/],
    [{ questions: Q, items: [{ id: "a", parts: [{ type: "text", text: "x" }] }, { id: "b", parts: "y" }], maxItems: 1 }, /over the cap/],
  ])("rejects %j", (raw, re) => {
    expect(() => parse(raw)).toThrow(re);
    expect(() => parse(raw)).toThrow(DecisionSchemaError);
  });

  test("not an object", () => {
    expect(() => parse([])).toThrow(/JSON object/);
  });

  test("YouTube match is by hostname only: look-alike hosts and paths are accepted", () => {
    for (const uri of ["https://notyoutube.com/v.mp4", "https://example.com/youtube.com/v.mp4", "https://youtube.com.example.org/v.mp4"]) {
      const req = parse({ questions: Q, items: [{ id: "a", parts: [{ type: "video", uri }] }] });
      expect(sourceOf(req.items[0]?.parts[0])).toEqual({ kind: "uri", uri });
    }
  });
});

// ── schema.ts: legacy gemini-decide ─────────────────────────────────────────

describe("parseDecisionRequest — legacy gemini-decide shape", () => {
  test("noul / boolean / predicate → boolean, criteria true/false mapped", () => {
    const req = parse({
      questions: {
        a: { type: "noul", instructions: "A?", criteria: { true_description: "yes a", false_description: "no a" } },
        b: { type: "boolean", instructions: "B?", criteria: { true: "yes b", false: "no b" } },
        c: { type: "predicate", instructions: "C?" },
      },
      items: [{ id: "x", input: "some text" }],
    });
    expect(req.questions).toEqual([
      { id: "a", type: "boolean", instructions: "A?", trueDescription: "yes a", falseDescription: "no a" },
      { id: "b", type: "boolean", instructions: "B?", trueDescription: "yes b", falseDescription: "no b" },
      { id: "c", type: "boolean", instructions: "C?" },
    ]);
    expect(req.items).toEqual([{ id: "x", parts: [{ type: "text", text: "some text" }] }]);
  });

  test("choice criteria as object, list, or {label,description} list; state → choice", () => {
    const req = parse({
      questions: {
        o: { type: "choice", instructions: "?", criteria: { red: "a red hue", blue: "a blue hue" } },
        l: { type: "choice", instructions: "?", criteria: ["loading", "loaded"] },
        s: { type: "state", instructions: "?", criteria: [{ label: "on", description: "lit" }, { label: "off" }] },
      },
      items: [{ id: "x", input: "t" }],
    });
    expect(req.questions).toEqual([
      { id: "o", type: "choice", instructions: "?", options: [{ label: "red", description: "a red hue" }, { label: "blue", description: "a blue hue" }] },
      { id: "l", type: "choice", instructions: "?", options: [{ label: "loading", description: "" }, { label: "loaded", description: "" }] },
      { id: "s", type: "choice", instructions: "?", options: [{ label: "on", description: "lit" }, { label: "off", description: "" }] },
    ]);
  });

  test("score criteria string, object, or list → rubric string", () => {
    const req = parse({
      questions: {
        a: { type: "score", instructions: "?", criteria: "1 = awful, 5 = great" },
        b: { type: "score", instructions: "?", criteria: { "1": "bad", "5": "great" } },
        c: { type: "score", instructions: "?", criteria: [{ score: 1, description: "bad" }, "5: great"] },
      },
      items: [{ id: "x", input: "t" }],
    });
    expect(req.questions.map((q) => (q.type === "score" ? q.rubric : null))).toEqual(["1 = awful, 5 = great", "1: bad\n5: great", "1: bad\n5: great"]);
  });

  test("item state is read as input; single block and document/mime_type normalized; request resolution defaults images", () => {
    const cwd = fresh();
    writeFileSync(join(cwd, "doc.bin"), "x");
    writeFileSync(join(cwd, "shot.png"), "x");
    const req = parse(
      {
        resolution: "medium",
        questions: { q: { type: "noul", instructions: "?" } },
        items: [
          { id: "s", state: "legacy state text" },
          { id: "d", input: { type: "document", path: "doc.bin", mime_type: "application/pdf" } },
          { id: "i", input: [{ type: "image", path: "shot.png" }] },
        ],
      },
      cwd,
    );
    expect(req.items[0]?.parts).toEqual([{ type: "text", text: "legacy state text" }]);
    expect(req.items[1]?.parts).toEqual([{ type: "pdf", source: { kind: "path", path: join(cwd, "doc.bin") }, mimeType: "application/pdf" }]);
    expect(req.items[2]?.parts[0]).toMatchObject({ type: "image", resolution: "medium" });
  });

  test("bad legacy noul criteria is refused", () => {
    expect(() => parse({ questions: { q: { type: "noul", instructions: "?", criteria: { maybe: "x" } } }, items: [{ id: "x", input: "t" }] })).toThrow(
      /true_description/,
    );
  });

  test("canonical and legacy forms of the same request normalize identically", () => {
    const cwd = fresh();
    writeFileSync(join(cwd, "a.png"), "x");
    const canonical = parse(
      {
        questions: [{ id: "q", type: "boolean", instructions: "?" }, { id: "c", type: "choice", instructions: "?", options: ["x", "y"] }],
        items: [{ id: "i", parts: [{ type: "image", path: "a.png", mimeType: "image/png" }] }],
      },
      cwd,
    );
    const legacy = parse(
      {
        questions: { q: { type: "noul", instructions: "?" }, c: { type: "choice", instructions: "?", criteria: { x: "", y: "" } } },
        items: [{ id: "i", input: { type: "image", path: "a.png", mime_type: "image/png" } }],
      },
      cwd,
    );
    expect(legacy).toEqual(canonical);
  });
});

// ── schema.ts: path barricade ───────────────────────────────────────────────

describe("parseDecisionRequest — path barricade on every media path", () => {
  const imageReq = (path: string, extra: Record<string, unknown> = {}) => ({
    ...extra,
    questions: Q,
    items: [{ id: "a", parts: [{ type: "text", text: "t" }, { type: "image", path }] }],
  });

  test("relative .. escape is refused", () => {
    const cwd = fresh();
    expect(() => parse(imageReq("../outside.png"), cwd)).toThrow(/escapes the job cwd/);
  });

  test("absolute path outside cwd is refused; request JSON can never lift containment", () => {
    const cwd = fresh();
    const other = fresh();
    writeFileSync(join(other, "o.png"), "x");
    expect(() => parse(imageReq(join(other, "o.png")), cwd)).toThrow(/outside the job cwd/);
    // Regression: untrusted request JSON setting allowOutsidePaths must not bypass containment.
    expect(() => parse(imageReq(join(other, "o.png"), { allowOutsidePaths: true }), cwd)).toThrow(/allowOutsidePaths is not accepted/);
    expect(() => parse(imageReq(join(other, "o.png"), { allowOutsidePaths: false }), cwd)).toThrow(/outside the job cwd/);
    // Only the trusted caller option lifts it.
    const req = parseDecisionRequest(imageReq(join(other, "o.png")), { cwd, allowOutsidePaths: true });
    expect(sourceOf(req.items[0]?.parts[1])).toEqual({ kind: "path", path: join(other, "o.png") });
  });

  test("absolute path inside cwd is allowed", () => {
    const cwd = fresh();
    writeFileSync(join(cwd, "in.png"), "x");
    const req = parse(imageReq(join(cwd, "in.png")), cwd);
    expect(sourceOf(req.items[0]?.parts[1])).toEqual({ kind: "path", path: join(cwd, "in.png") });
  });

  test("symlink inside cwd pointing outside is refused", () => {
    const cwd = fresh();
    const other = fresh();
    writeFileSync(join(other, "secret.png"), "x");
    symlinkSync(join(other, "secret.png"), join(cwd, "link.png"));
    expect(() => parse(imageReq("link.png"), cwd)).toThrow(/escapes the job cwd/);
    expect(() => parse(imageReq(join(cwd, "link.png")), cwd)).toThrow(/outside the job cwd/);
  });

  test("leading '-' (option injection) and control characters are refused", () => {
    expect(() => parse(imageReq("-rf.png"))).toThrow(/must not start with '-'/);
    expect(() => parse(imageReq("a\nb.png"))).toThrow(/control characters/);
    expect(() => parse(imageReq(""))).toThrow(/non-empty string/);
  });

  test("credential directory is refused even with the trusted allowOutsidePaths opt", () => {
    const cfg = fresh();
    process.env.XDG_CONFIG_HOME = cfg;
    mkdirSync(join(cfg, "sdd"));
    writeFileSync(join(cfg, "sdd", "key.png"), "x");
    expect(() => parseDecisionRequest(imageReq(join(cfg, "sdd", "key.png")), { cwd: fresh(), allowOutsidePaths: true })).toThrow(
      /protected credential directory/,
    );
    // Also when the credential dir sits inside the cwd.
    expect(() => parse(imageReq("sdd/key.png"), cfg)).toThrow(/protected credential directory/);
  });

  test("baseDir resolves relative paths and is an allowed root", () => {
    const cwd = fresh();
    const base = fresh();
    writeFileSync(join(base, "b.png"), "x");
    const req = parseDecisionRequest(imageReq("b.png"), { cwd, baseDir: base });
    expect(sourceOf(req.items[0]?.parts[1])).toEqual({ kind: "path", path: join(base, "b.png") });
  });

  test("a missing file is not a schema error (it surfaces in the estimate)", () => {
    const cwd = fresh();
    const req = parse(imageReq("missing.png"), cwd);
    expect(req.items).toHaveLength(1);
  });
});

// ── schema.ts: modalities + estimate ────────────────────────────────────────

describe("requiredModalities / missingModalities", () => {
  test("computes media kinds the request uses", () => {
    const req = parse({
      questions: Q,
      items: [
        { id: "a", parts: [{ type: "text", text: "t" }] },
        { id: "b", parts: [{ type: "image", data: "AAAA" }, { type: "pdf", uri: "https://example.com/a.pdf" }] },
      ],
    });
    const req2 = requiredModalities(req);
    expect(req2).toEqual({ image: true, pdf: true });
    expect(missingModalities(req2, { image: true })).toEqual(["pdf"]);
    expect(missingModalities(req2, { image: true, pdf: true })).toEqual([]);
    expect(requiredModalities(parse({ questions: Q, items: textItem }))).toEqual({});
  });
});

describe("estimateDecisionRequest", () => {
  const pricing = { "m-1": { inputPerMTokUsd: 0.1, outputPerMTokUsd: 0 } };

  test("text at 4 chars/token, image 600, media by size, cost from pricing", () => {
    const cwd = fresh();
    writeFileSync(join(cwd, "v.mp4"), "x");
    writeFileSync(join(cwd, "a.mp3"), "x");
    writeFileSync(join(cwd, "d.pdf"), "x");
    writeFileSync(join(cwd, "i.png"), "x");
    const req = parse(
      {
        questions: Q,
        items: [
          { id: "t", parts: [{ type: "text", text: "12345678" }] },
          { id: "m", parts: [{ type: "image", path: "i.png" }, { type: "video", path: "v.mp4" }, { type: "audio", path: "a.mp3" }, { type: "pdf", path: "d.pdf" }] },
        ],
      },
      cwd,
    );
    const sizes: Record<string, number> = { [join(cwd, "v.mp4")]: 25_000, [join(cwd, "a.mp3")]: 5_000, [join(cwd, "d.pdf")]: 2_000 };
    const est = estimateDecisionRequest(req, { model: "m-1", pricing, maxQuestionsPerRequest: 1000, sizeOf: (p) => sizes[p] ?? 0 });
    const q = Math.ceil(JSON.stringify(req.questions).length / 4);
    expect(est.perItem).toEqual([
      { id: "t", inputTokens: q + 2 },
      { id: "m", inputTokens: q + 600 + 10 + 10 + 10 },
    ]);
    expect(est.inputTokens).toBe(2 * q + 632);
    expect(est.costUsd).toBeCloseTo((est.inputTokens * 0.1) / 1e6, 12);
    expect(est.calls).toBe(2);
    expect(est.problems).toEqual([]);
  });

  test("unpriced model → costUsd null, never 0", () => {
    const est = estimateDecisionRequest(parse({ questions: Q, items: textItem }), { model: "unknown", pricing, maxQuestionsPerRequest: 10 });
    expect(est.costUsd).toBeNull();
  });

  test("questions split across calls re-send the item's parts", () => {
    const qs = [1, 2, 3].map((i) => ({ id: `q${i}`, type: "boolean", instructions: "?" }));
    const req = parse({ questions: qs, items: [{ id: "a", parts: [{ type: "text", text: "1234" }] }] });
    const est = estimateDecisionRequest(req, { model: "m-1", pricing, maxQuestionsPerRequest: 2 });
    const q = Math.ceil(JSON.stringify(req.questions).length / 4);
    expect(est.calls).toBe(2);
    expect(est.inputTokens).toBe(q + 2);
    expect(() => estimateDecisionRequest(req, { model: "m-1", pricing, maxQuestionsPerRequest: 0 })).toThrow(RangeError);
  });

  test("missing file and remote media are reported as problems, not silent 0", () => {
    const cwd = fresh();
    const req = parse(
      { questions: Q, items: [{ id: "a", parts: [{ type: "video", path: "gone.mp4" }, { type: "audio", uri: "https://example.com/a.mp3" }] }] },
      cwd,
    );
    const est = estimateDecisionRequest(req, { model: "m-1", pricing, maxQuestionsPerRequest: 10 });
    expect(est.problems).toHaveLength(2);
    expect(est.problems[0]?.error).toMatch(/ENOENT|no such file/);
    expect(est.problems[1]?.error).toMatch(/remote audio/);
  });

  test("a missing local image file is reported as a problem (regression)", () => {
    const cwd = fresh();
    writeFileSync(join(cwd, "here.png"), "x");
    const req = parse(
      { questions: Q, items: [{ id: "a", parts: [{ type: "image", path: "gone.png" }] }, { id: "b", parts: [{ type: "image", path: "here.png" }] }] },
      cwd,
    );
    const est = estimateDecisionRequest(req, { model: "m-1", pricing, maxQuestionsPerRequest: 10 });
    expect(est.problems).toHaveLength(1);
    expect(est.problems[0]?.id).toBe("a");
    expect(est.problems[0]?.error).toMatch(/ENOENT|no such file/);
    // Inline/remote images need no file and are not problems.
    const inline = parse({ questions: Q, items: [{ id: "c", parts: [{ type: "image", data: "AAAA" }, { type: "image", uri: "https://x/y.png" }] }] });
    expect(estimateDecisionRequest(inline, { model: "m-1", pricing, maxQuestionsPerRequest: 10 }).problems).toEqual([]);
  });
});

// ── budget.ts ───────────────────────────────────────────────────────────────

const NOW = new Date(2026, 11, 20, 12, 0, 0).getTime();
const usage = (costUsd: number | null, calls = 1): UsageRecord => ({
  model: "m",
  calls,
  items: 1,
  ok: 1,
  failed: 0,
  inputTokens: null,
  outputTokens: null,
  costUsd,
  costIsEstimate: true,
});
const entry = (adapter: string, cost: number | null, opts: { kind?: string; ts?: number; usage?: UsageRecord | null } = {}): LedgerEntry => ({
  v: 1,
  ts: opts.ts ?? NOW - 1000,
  jobId: "j",
  adapter,
  kind: opts.kind ?? "default",
  cwd: "/x",
  state: "done",
  exitCode: 0,
  signal: null,
  durationMs: 1,
  summary: "",
  usage: opts.usage === undefined ? usage(cost) : opts.usage,
  host: "h",
});
const file = (data: Record<string, unknown> | null): BudgetFileRead => ({ ok: true, path: "/b.json", data });
const noLedger = { entries: [], error: null };

describe("readBudgetFile", () => {
  test("missing = defaults (data null); invalid JSON or non-object = error", () => {
    const d = fresh();
    expect(readBudgetFile(join(d, "none.json"))).toEqual({ ok: true, path: join(d, "none.json"), data: null });
    writeFileSync(join(d, "bad.json"), "{not json");
    expect(readBudgetFile(join(d, "bad.json")).ok).toBe(false);
    writeFileSync(join(d, "arr.json"), "[]");
    expect(readBudgetFile(join(d, "arr.json")).ok).toBe(false);
    writeFileSync(join(d, "ok.json"), JSON.stringify({ gemini: { dailyUsd: 2 } }));
    expect(readBudgetFile(join(d, "ok.json"))).toEqual({ ok: true, path: join(d, "ok.json"), data: { gemini: { dailyUsd: 2 } } });
  });

  test("only ENOENT means missing: a broken symlink, a directory, or EACCES fails closed (regression)", () => {
    const d = fresh();
    symlinkSync(join(d, "nowhere.json"), join(d, "dangling.json"));
    expect(readBudgetFile(join(d, "dangling.json"))).toMatchObject({ ok: false, error: expect.stringMatching(/ENOENT/) });
    mkdirSync(join(d, "dir.json"));
    expect(readBudgetFile(join(d, "dir.json"))).toMatchObject({ ok: false, error: expect.stringMatching(/EISDIR/) });
    writeFileSync(join(d, "locked.json"), JSON.stringify({ gemini: { dailyUsd: 2 } }));
    chmodSync(join(d, "locked.json"), 0o000);
    try {
      // root bypasses mode bits; only assert the refusal where EACCES can actually occur.
      if (process.getuid?.() !== 0) {
        expect(readBudgetFile(join(d, "locked.json"))).toMatchObject({ ok: false, error: expect.stringMatching(/EACCES/) });
      }
    } finally {
      chmodSync(join(d, "locked.json"), 0o600);
    }
  });
});

describe("resolveProviderBudget", () => {
  test("built-in defaults for gemini-decisions and openai-decisions", () => {
    for (const p of ["gemini-decisions", "openai-decisions"]) {
      const r = resolveProviderBudget(p, null);
      expect(r.ok && r.budget.limits).toEqual({ dailyUsd: 5, monthlyUsd: 50 });
    }
  });

  test("gemini-decisions inherits the legacy gemini top-level block (never vision), per field", () => {
    const r = resolveProviderBudget("gemini-decisions", { gemini: { dailyUsd: 8, allowUnpricedModels: true, vision: { dailyUsd: 99, monthlyUsd: 999 } } });
    expect(r.ok && r.budget.limits).toEqual({ dailyUsd: 8, monthlyUsd: 50 });
    expect(r.ok && r.budget.allowUnpricedModels).toBe(true);
    expect(r.ok && r.budget.source).toEqual({ dailyUsd: "gemini.dailyUsd", monthlyUsd: "default gemini-decisions.monthlyUsd" });
  });

  test("own block beats inherited", () => {
    const r = resolveProviderBudget("gemini-decisions", {
      gemini: { dailyUsd: 8, monthlyUsd: 80 },
      "gemini-decisions": { dailyUsd: 2, allowUnpricedModels: false },
    });
    expect(r.ok && r.budget.limits).toEqual({ dailyUsd: 2, monthlyUsd: 80 });
    expect(r.ok && r.budget.allowUnpricedModels).toBe(false);
    // 0 is a valid explicit limit (disables paid calls), not malformed.
    const zero = resolveProviderBudget("openai-decisions", { "openai-decisions": { dailyUsd: 0, monthlyUsd: 0 } });
    expect(zero.ok && zero.budget.limits).toEqual({ dailyUsd: 0, monthlyUsd: 0 });
  });

  test.each([["0"], [-1], [Number.NaN], [Number.POSITIVE_INFINITY], ["5"], [null], [true]])(
    "explicit malformed limit %p is refused, never a fall-through to inherited/default (regression)",
    (bad) => {
      const own = resolveProviderBudget("gemini-decisions", { gemini: { dailyUsd: 8, monthlyUsd: 80 }, "gemini-decisions": { dailyUsd: 2, monthlyUsd: bad } });
      expect(own).toMatchObject({ ok: false, reason: expect.stringMatching(/malformed: gemini-decisions\.monthlyUsd/) });
      const inherited = resolveProviderBudget("gemini-decisions", { gemini: { dailyUsd: bad } });
      expect(inherited).toMatchObject({ ok: false, reason: expect.stringMatching(/malformed: gemini\.dailyUsd/) });
      const openai = resolveProviderBudget("openai-decisions", { "openai-decisions": { dailyUsd: bad } });
      expect(openai).toMatchObject({ ok: false, reason: expect.stringMatching(/malformed/) });
      const check = checkDecisionBudget({
        provider: "openai-decisions",
        budgetFile: file({ "openai-decisions": { dailyUsd: bad } }),
        ledger: noLedger,
        now: NOW,
        requestedCapUsd: 1,
        estimateUsd: 0.01,
      });
      expect(check.allowed).toBe(false);
      expect(check.reason).toMatch(/malformed/);
    },
  );

  test("a provider block that is not an object is refused", () => {
    expect(resolveProviderBudget("openai-decisions", { "openai-decisions": 5 })).toMatchObject({ ok: false, reason: expect.stringMatching(/not an object/) });
    expect(resolveProviderBudget("gemini-decisions", { gemini: "x" })).toMatchObject({ ok: false, reason: expect.stringMatching(/"gemini" block is not an object/) });
  });

  test("openai-decisions does not inherit the gemini block", () => {
    const r = resolveProviderBudget("openai-decisions", { gemini: { dailyUsd: 1, monthlyUsd: 1 } });
    expect(r.ok && r.budget.limits).toEqual({ dailyUsd: 5, monthlyUsd: 50 });
  });

  test("an arbitrary future provider must be configured — never unlimited", () => {
    expect(resolveProviderBudget("acme-decisions", null)).toMatchObject({ ok: false, reason: expect.stringMatching(/not configured.*dailyUsd and monthlyUsd/) });
    expect(resolveProviderBudget("acme-decisions", { "acme-decisions": { dailyUsd: 3 } })).toMatchObject({ ok: false, reason: expect.stringMatching(/monthlyUsd/) });
    const ok = resolveProviderBudget("acme-decisions", { "acme-decisions": { dailyUsd: 3, monthlyUsd: 30 } });
    expect(ok.ok && ok.budget.limits).toEqual({ dailyUsd: 3, monthlyUsd: 30 });
  });
});

describe("providerSpend", () => {
  test("own lines (all kinds) plus legacy gemini decision pool; gemini vision excluded", () => {
    const entries = [
      entry("gemini-decisions", 1),
      entry("gemini-decisions", 0.5, { kind: "vision" }),
      entry("gemini", 2),
      entry("gemini", 10, { kind: "vision" }),
      entry("openai-decisions", 7),
    ];
    expect(providerSpend(entries, "gemini-decisions", NOW).usd24h).toBeCloseTo(3.5, 10);
    expect(providerSpend(entries, "openai-decisions", NOW).usd24h).toBeCloseTo(7, 10);
  });

  test("fail-closed ledger rule: unknown cost charged, calls:0 free; month vs rolling 24h", () => {
    const entries = [
      entry("openai-decisions", null),
      entry("openai-decisions", null, { usage: null }),
      entry("openai-decisions", 0, { usage: usage(null, 0) }),
      entry("openai-decisions", 4, { ts: NOW - 3 * 86_400_000 }),
    ];
    const s = providerSpend(entries, "openai-decisions", NOW);
    expect(s.usd24h).toBeCloseTo(2 * UNKNOWN_COST_CHARGE_USD, 10);
    expect(s.unknownCostJobs24h).toBe(2);
    expect(s.usdMonth).toBeCloseTo(2 * UNKNOWN_COST_CHARGE_USD + 4, 10);
  });
});

describe("checkDecisionBudget", () => {
  const base = { now: NOW, requestedCapUsd: 1 };

  test("allows within budget; cap = min(request, daily remaining, monthly remaining)", () => {
    const r = checkDecisionBudget({ ...base, provider: "gemini-decisions", budgetFile: file(null), ledger: { entries: [entry("gemini", 4.5)], error: null } });
    expect(r.allowed).toBe(true);
    expect(r.reason).toBeNull();
    expect(r.capUsd).toBeCloseTo(0.5, 10);
  });

  test("refuses at the daily limit (>=), counting legacy gemini spend", () => {
    const r = checkDecisionBudget({ ...base, provider: "gemini-decisions", budgetFile: file({ gemini: { dailyUsd: 2 } }), ledger: { entries: [entry("gemini", 2)], error: null } });
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/gemini-decisions budget exceeded: \$2\.0000 in 24h of \$2 daily/);
    expect(r.capUsd).toBe(0);
  });

  test("refuses at the monthly limit", () => {
    const r = checkDecisionBudget({
      ...base,
      provider: "openai-decisions",
      budgetFile: file({ "openai-decisions": { dailyUsd: 100, monthlyUsd: 3 } }),
      ledger: { entries: [entry("openai-decisions", 3, { ts: NOW - 2 * 86_400_000 })], error: null },
    });
    expect(r.reason).toMatch(/this month of \$3 monthly/);
  });

  test.each([[-0.01], [Number.NaN], [Number.POSITIVE_INFINITY], [Number.NEGATIVE_INFINITY]])(
    "a negative or non-finite estimate %p is refused before the cap comparison (regression)",
    (est) => {
      const r = checkDecisionBudget({ ...base, provider: "openai-decisions", budgetFile: file(null), ledger: noLedger, estimateUsd: est });
      expect(r.allowed).toBe(false);
      expect(r.reason).toMatch(/not a finite non-negative number/);
      expect(r.capUsd).toBe(0);
    },
  );

  test("reservedUsd (unsettled in-flight batches) counts against daily/monthly caps", () => {
    const ledger = { entries: [entry("gemini", 4)], error: null };
    const withHold = checkDecisionBudget({ ...base, provider: "gemini-decisions", budgetFile: file(null), ledger, reservedUsd: 0.75 });
    expect(withHold.allowed).toBe(true);
    expect(withHold.capUsd).toBeCloseTo(0.25, 10);
    const tooBig = checkDecisionBudget({ ...base, provider: "gemini-decisions", budgetFile: file(null), ledger, reservedUsd: 0.5, estimateUsd: 0.6 });
    expect(tooBig.allowed).toBe(false);
    expect(tooBig.reason).toMatch(/reserved by batches in flight/);
    const full = checkDecisionBudget({ ...base, provider: "gemini-decisions", budgetFile: file(null), ledger, reservedUsd: 1 });
    expect(full.reason).toMatch(/budget exceeded: \$5\.0000 in 24h of \$5 daily \(incl\. \$1\.0000 reserved/);
    for (const bad of [-1, Number.NaN]) {
      expect(checkDecisionBudget({ ...base, provider: "gemini-decisions", budgetFile: file(null), ledger, reservedUsd: bad }).allowed).toBe(false);
    }
  });

  test("a zero estimate is allowed", () => {
    expect(checkDecisionBudget({ ...base, provider: "openai-decisions", budgetFile: file(null), ledger: noLedger, estimateUsd: 0 }).allowed).toBe(true);
  });

  test("unreadable budget file or ledger → refuse", () => {
    expect(checkDecisionBudget({ ...base, provider: "gemini-decisions", budgetFile: { ok: false, path: "/b.json", error: "boom" }, ledger: noLedger }).reason).toMatch(
      /budget unknown: \/b\.json could not be read \(boom\)/,
    );
    expect(checkDecisionBudget({ ...base, provider: "gemini-decisions", budgetFile: file(null), ledger: { entries: [], error: "EACCES" } }).reason).toMatch(
      /spend ledger could not be read \(EACCES\)/,
    );
  });

  test("unconfigured future provider → refuse", () => {
    const r = checkDecisionBudget({ ...base, provider: "acme-decisions", budgetFile: file(null), ledger: noLedger });
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/not configured/);
  });

  test("estimate above the cap → refuse; within → allow", () => {
    const over = checkDecisionBudget({ ...base, provider: "openai-decisions", budgetFile: file(null), ledger: noLedger, estimateUsd: 1.5 });
    expect(over.reason).toMatch(/estimated \$1\.5000 exceeds this job's cap \$1\.0000/);
    expect(checkDecisionBudget({ ...base, provider: "openai-decisions", budgetFile: file(null), ledger: noLedger, estimateUsd: 0.2 }).allowed).toBe(true);
  });

  test("unknown estimate (unpriced model) refused unless allowUnpricedModels", () => {
    expect(checkDecisionBudget({ ...base, provider: "gemini-decisions", budgetFile: file(null), ledger: noLedger, estimateUsd: null }).reason).toMatch(/no known price/);
    expect(
      checkDecisionBudget({ ...base, provider: "gemini-decisions", budgetFile: file({ gemini: { allowUnpricedModels: true } }), ledger: noLedger, estimateUsd: null }).allowed,
    ).toBe(true);
  });

  test("non-positive requested cap is refused", () => {
    expect(checkDecisionBudget({ now: NOW, requestedCapUsd: 0, provider: "gemini-decisions", budgetFile: file(null), ledger: noLedger }).allowed).toBe(false);
  });
});
