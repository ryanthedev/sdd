/**
 * gemini-decisions provider (src/decisions/providers/gemini.ts). Hermetic:
 * every test injects `fetch`, the key resolver and (for files) `readFile`;
 * nothing reads the real env, ~/.config, or the network.
 */
import { describe, expect, test } from "bun:test";
import {
  GEMINI_DECISIONS_ENDPOINT,
  GEMINI_DECISIONS_PROVIDER,
  GEMINI_DECISION_MODEL,
  GEMINI_ERROR_MAX_CHARS,
  GEMINI_INLINE_MAX_BYTES,
  GEMINI_MAX_RETRY_AFTER_MS,
  classifyGeminiHttpError,
  createGeminiDecisionProvider,
  geminiEnvFilePath,
  resolveGeminiApiKey,
  sanitizeGeminiText,
  type GeminiFetch,
} from "../src/decisions/providers/gemini.ts";
import type { DecisionErrorCode, DecisionItem, DecisionItemResult, DecisionQuestion } from "../src/decisions/types.ts";
import { UNKNOWN_COST_CHARGE_USD } from "../src/lib/ledger.ts";

const KEY = "AIzaSyTESTKEY_0123456789abcdefghijklmnop";

interface Call {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function stubFetch(reply: (call: Call, n: number) => Response | Promise<Response>): { fetch: GeminiFetch; calls: Call[] } {
  const calls: Call[] = [];
  const f: GeminiFetch = async (url, init) => {
    const parsed: unknown = JSON.parse(init.body);
    if (!isRecord(parsed)) throw new Error("body is not an object");
    const call = { url, headers: init.headers, body: parsed };
    calls.push(call);
    return reply(call, calls.length);
  };
  return { fetch: f, calls };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const QUESTIONS: DecisionQuestion[] = [
  { id: "is_cat", type: "boolean", instructions: "Is it a cat?", trueDescription: "a cat", falseDescription: "not a cat" },
  {
    id: "color",
    type: "choice",
    instructions: "Which color?",
    options: [
      { label: "red", description: "a red hue" },
      { label: "blue", description: "" },
    ],
  },
  { id: "quality", type: "score", instructions: "How good?", rubric: "1 = awful, 3 = fine, 5 = excellent" },
];

const TEXT_ITEM: DecisionItem = { id: "item-1", parts: [{ type: "text", text: "a red cat" }] };

const GOOD_REPLY = {
  model: GEMINI_DECISION_MODEL,
  answers: {
    is_cat: { noul: 0.92, confidence: 0.8 },
    color: { choice: "red", probabilities: { red: 0.7, blue: 0.3 }, confidence: 0.6 },
    quality: { score: 3, probabilities: [{ score: 1, p: 0.1 }, { score: 3, p: 0.6 }, { score: 5, p: 0.3 }], legend: {}, confidence: 0.5 },
  },
  usage: { total_input_tokens: 2_000_000, total_output_tokens: 12 },
};

function provider(fetchImpl: GeminiFetch, key: string | null = KEY, extra: Parameters<typeof createGeminiDecisionProvider>[0] = {}) {
  return createGeminiDecisionProvider({ fetch: fetchImpl, resolveKey: () => key, ...extra });
}

function failed(r: DecisionItemResult): Extract<DecisionItemResult, { ok: false }> {
  if (r.ok) throw new Error(`expected failure, got ${JSON.stringify(r)}`);
  return r;
}

function succeeded(r: DecisionItemResult): Extract<DecisionItemResult, { ok: true }> {
  if (!r.ok) throw new Error(`expected success, got ${r.error}`);
  return r;
}

describe("identity", () => {
  test("declares name, single model, pricing, full modalities", () => {
    const p = provider(stubFetch(() => json(200, GOOD_REPLY)).fetch);
    expect(p.name).toBe(GEMINI_DECISIONS_PROVIDER);
    expect(p.name).toBe("gemini-decisions");
    expect(p.defaultModel).toBe("gemini-decision-2");
    expect([...p.models]).toEqual(["gemini-decision-2"]);
    expect(p.pricing).toEqual({ "gemini-decision-2": { inputPerMTokUsd: 0.1, outputPerMTokUsd: 0 } });
    expect(p.modalities).toEqual({ image: true, audio: true, video: true, pdf: true, json: true });
    expect(p.maxQuestionsPerRequest).toBe(1000);
    expect(p.isConfigured()).toBe(true);
  });

  test("isConfigured is false without a key, and when the resolver throws", () => {
    expect(provider(stubFetch(() => json(200, {})).fetch, null).isConfigured()).toBe(false);
    const throwing = createGeminiDecisionProvider({
      resolveKey: () => {
        throw new Error(`boom ${KEY}`);
      },
    });
    expect(throwing.isConfigured()).toBe(false);
  });

  test("the key never appears on the serialized provider", () => {
    const p = provider(stubFetch(() => json(200, GOOD_REPLY)).fetch);
    expect(JSON.stringify(p)).not.toContain(KEY);
  });
});

describe("model gate", () => {
  for (const model of ["gemini-decision-1", "gemini-decision-3", "gemini-2.5-pro", ""]) {
    test(`refuses ${JSON.stringify(model)} without calling fetch or reading the key`, async () => {
      const s = stubFetch(() => json(200, GOOD_REPLY));
      let keyReads = 0;
      const p = createGeminiDecisionProvider({
        fetch: s.fetch,
        resolveKey: () => {
          keyReads++;
          return KEY;
        },
      });
      const r = failed(await p.evaluateItem({ model, questions: QUESTIONS, item: TEXT_ITEM }));
      expect(r.errorCode).toBe("invalid_model");
      expect(r.retryable).toBe(false);
      expect(r.error).toContain("gemini-decision-2");
      expect(r.usage).toBeUndefined();
      expect(s.calls.length).toBe(0);
      expect(keyReads).toBe(0);
    });
  }
});

describe("request mapping", () => {
  test("POSTs to the decisions endpoint with the key in a header, never the URL", async () => {
    const s = stubFetch(() => json(200, GOOD_REPLY));
    succeeded(await provider(s.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM }));
    expect(s.calls.length).toBe(1);
    const c = s.calls[0];
    if (c === undefined) throw new Error("no call");
    expect(c.url).toBe(GEMINI_DECISIONS_ENDPOINT);
    expect(c.url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(c.url).not.toContain(KEY);
    expect(c.headers["x-goog-api-key"]).toBe(KEY);
    expect(JSON.stringify(c.body)).not.toContain(KEY);
    expect(c.body.model).toBe("gemini-decision-2");
  });

  test("boolean → noul, choice → choice {label: description}, score → score rubric string", async () => {
    const s = stubFetch(() => json(200, GOOD_REPLY));
    await provider(s.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM });
    expect(s.calls[0]?.body.questions).toEqual({
      is_cat: { type: "noul", instructions: "Is it a cat?", criteria: { true_description: "a cat", false_description: "not a cat" } },
      color: { type: "choice", instructions: "Which color?", criteria: { red: "a red hue", blue: "" } },
      quality: { type: "score", instructions: "How good?", criteria: "1 = awful, 3 = fine, 5 = excellent" },
    });
  });

  test("a boolean without descriptions sends no criteria", async () => {
    const s = stubFetch(() => json(200, { answers: { q: { noul: 0.1 } }, usage: { total_input_tokens: 10 } }));
    await provider(s.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: [{ id: "q", type: "boolean", instructions: "?" }], item: TEXT_ITEM });
    expect(s.calls[0]?.body.questions).toEqual({ q: { type: "noul", instructions: "?" } });
  });

  test("serializes JSON parts as Gemini text", async () => {
    const s = stubFetch(() => json(200, GOOD_REPLY));
    const item: DecisionItem = { id: "j", parts: [{ type: "json", data: { tags: ["cat"], active: true } }] };
    succeeded(await provider(s.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item }));
    expect(s.calls[0]?.body.input).toEqual([{ type: "text", text: '{"tags":["cat"],"active":true}' }]);
  });

  test("maps every modality: text, image+resolution, audio, video, pdf→document; path inlined, data and uri passed", async () => {
    const s = stubFetch(() => json(200, { answers: { q: { noul: 0.5 } }, usage: { total_input_tokens: 1 } }));
    const files: Record<string, Uint8Array> = { "/abs/a.png": new Uint8Array([1, 2, 3]), "/abs/doc.pdf": new Uint8Array([4, 5]) };
    const lookup = (path: string): Uint8Array => {
      const f = files[path];
      if (f === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return f;
    };
    const p = provider(s.fetch, KEY, { readFile: lookup, fileSize: (path) => lookup(path).byteLength });
    const item: DecisionItem = {
      id: "m",
      parts: [
        { type: "text", text: "hello" },
        { type: "image", source: { kind: "path", path: "/abs/a.png" }, mimeType: "image/png", resolution: "ultra_high" },
        { type: "image", source: { kind: "uri", uri: "https://example.com/b.jpg" }, resolution: "low" },
        { type: "audio", source: { kind: "data", data: "AAEC\nAw==" }, mimeType: "audio/mp3" },
        { type: "video", source: { kind: "uri", uri: "https://generativelanguage.googleapis.com/v1beta/files/abc" }, mimeType: "video/mp4" },
        { type: "pdf", source: { kind: "path", path: "/abs/doc.pdf" }, mimeType: "application/pdf" },
      ],
    };
    succeeded(await p.evaluateItem({ model: GEMINI_DECISION_MODEL, questions: [{ id: "q", type: "boolean", instructions: "?" }], item }));
    expect(s.calls[0]?.body.input).toEqual([
      { type: "text", text: "hello" },
      { type: "image", mime_type: "image/png", resolution: "ultra_high", data: Buffer.from([1, 2, 3]).toString("base64") },
      { type: "image", resolution: "low", uri: "https://example.com/b.jpg" },
      { type: "audio", mime_type: "audio/mp3", data: "AAECAw==" },
      { type: "video", mime_type: "video/mp4", uri: "https://generativelanguage.googleapis.com/v1beta/files/abc" },
      { type: "document", mime_type: "application/pdf", data: Buffer.from([4, 5]).toString("base64") },
    ]);
  });

  for (const resolution of ["low", "medium", "high", "ultra_high"] as const) {
    test(`image resolution ${resolution} is sent as-is`, async () => {
      const s = stubFetch(() => json(200, { answers: { q: { noul: 0.5 } }, usage: { total_input_tokens: 1 } }));
      await provider(s.fetch).evaluateItem({
        model: GEMINI_DECISION_MODEL,
        questions: [{ id: "q", type: "boolean", instructions: "?" }],
        item: { id: "i", parts: [{ type: "image", source: { kind: "data", data: "AA==" }, mimeType: "image/png", resolution }] },
      });
      const input = s.calls[0]?.body.input;
      expect(Array.isArray(input) && isRecord(input[0]) ? input[0].resolution : undefined).toBe(resolution);
    });
  }

  test("an unreadable local file, a part without mimeType, and oversize inline media fail the item before any call", async () => {
    const s = stubFetch(() => json(200, GOOD_REPLY));
    const q: DecisionQuestion[] = [{ id: "q", type: "boolean", instructions: "?" }];
    const enoent = (): never => {
      throw Object.assign(new Error(`ENOENT ${KEY}`), { code: "ENOENT" });
    };
    const missing = provider(s.fetch, KEY, { readFile: enoent, fileSize: enoent });
    const r1 = failed(await missing.evaluateItem({ model: GEMINI_DECISION_MODEL, questions: q, item: { id: "i", parts: [{ type: "pdf", source: { kind: "path", path: "/abs/x.pdf" }, mimeType: "application/pdf" }] } }));
    expect(r1.errorCode).toBe("invalid_request");
    expect(r1.error).toContain("ENOENT");
    expect(r1.error).not.toContain(KEY);

    const r2 = failed(await provider(s.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: q, item: { id: "i", parts: [{ type: "video", source: { kind: "data", data: "AA==" } }] } }));
    expect(r2.errorCode).toBe("invalid_request");
    expect(r2.error).toContain("mimeType");

    let reads = 0;
    const big = provider(s.fetch, KEY, {
      fileSize: () => GEMINI_INLINE_MAX_BYTES + 1,
      readFile: () => {
        reads++;
        return new Uint8Array(1);
      },
    });
    const r3 = failed(await big.evaluateItem({ model: GEMINI_DECISION_MODEL, questions: q, item: { id: "i", parts: [{ type: "video", source: { kind: "path", path: "/abs/v.mp4" }, mimeType: "video/mp4" }] } }));
    expect(r3.errorCode).toBe("invalid_request");
    expect(r3.error).toContain("Files API");
    expect(reads).toBe(0); // refused from its size, never buffered
    expect(s.calls.length).toBe(0);
  });

  test("more than 1000 questions are split into calls and their usage summed", async () => {
    const many: DecisionQuestion[] = Array.from({ length: 1500 }, (_, i) => ({ id: `q${i}`, type: "boolean" as const, instructions: "?" }));
    const s = stubFetch((call) => {
      const qs = isRecord(call.body.questions) ? Object.keys(call.body.questions) : [];
      return json(200, { answers: Object.fromEntries(qs.map((id) => [id, { noul: 0.25 }])), usage: { total_input_tokens: 1_000_000 } });
    });
    const r = succeeded(await provider(s.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: many, item: TEXT_ITEM }));
    expect(s.calls.length).toBe(2);
    expect(Object.keys(r.answers).length).toBe(1500);
    expect(r.usage).toEqual({ calls: 2, inputTokens: 2_000_000, outputTokens: 0, costUsd: 0.2 });
  });
});

describe("reply parsing", () => {
  test("parses calibrated probabilities and prices usage at $0.10/M input, $0 output", async () => {
    const s = stubFetch(() => json(200, GOOD_REPLY));
    const r = succeeded(await provider(s.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM }));
    expect(r.answers.is_cat).toEqual({ type: "boolean", probability: 0.92, answer: true, confidence: 0.8 });
    expect(r.answers.color).toEqual({ type: "choice", choice: "red", probabilities: { red: 0.7, blue: 0.3 }, confidence: 0.6 });
    const q = r.answers.quality;
    if (q?.type !== "score") throw new Error("score answer missing");
    expect(q.probabilities).toEqual({ "1": 0.1, "3": 0.6, "5": 0.3 });
    expect(q.expectedScore).toBeCloseTo(0.1 + 1.8 + 1.5, 10);
    expect(q.confidence).toBe(0.5);
    expect(r.usage).toEqual({ calls: 1, inputTokens: 2_000_000, outputTokens: 12, costUsd: 0.2 });
    expect(r.seconds).toBeGreaterThanOrEqual(0);
  });

  test("noul below 0.5 answers false; missing confidence is null", async () => {
    const s = stubFetch(() => json(200, { answers: { q: { noul: 0.2 } }, usage: { total_input_tokens: 100 } }));
    const r = succeeded(await provider(s.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: [{ id: "q", type: "boolean", instructions: "?" }], item: TEXT_ITEM }));
    expect(r.answers.q).toEqual({ type: "boolean", probability: 0.2, answer: false, confidence: null });
    expect(r.usage.costUsd).toBeCloseTo(0.00001, 12);
  });

  test("a 2xx without usage is charged the fail-closed unknown cost, never $0", async () => {
    const s = stubFetch(() => json(200, { answers: { q: { noul: 0.7 } } }));
    const r = succeeded(await provider(s.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: [{ id: "q", type: "boolean", instructions: "?" }], item: TEXT_ITEM }));
    expect(r.usage).toEqual({ calls: 1, inputTokens: null, outputTokens: null, costUsd: UNKNOWN_COST_CHARGE_USD, unknownCalls: 1 });
  });

  const malformed: Array<[string, unknown]> = [
    ["missing answer", { answers: { is_cat: { noul: 0.5 }, color: { choice: "red", probabilities: { red: 1 } } } }],
    ["noul out of range", { answers: { is_cat: { noul: 1.5 }, color: GOOD_REPLY.answers.color, quality: GOOD_REPLY.answers.quality } }],
    ["choice not among probabilities", { answers: { ...GOOD_REPLY.answers, color: { choice: "green", probabilities: { red: 0.5, blue: 0.5 } } } }],
    ["score without probabilities", { answers: { ...GOOD_REPLY.answers, quality: { score: 3 } } }],
    ["score label not numeric", { answers: { ...GOOD_REPLY.answers, quality: { score: "ok", probabilities: { ok: 1 } } } }],
    ["no answers object", { usage: { total_input_tokens: 5 } }],
  ];
  for (const [name, body] of malformed) {
    test(`malformed reply (${name}) fails the item as bad_response and keeps its usage`, async () => {
      const s = stubFetch(() => json(200, isRecord(body) ? { usage: { total_input_tokens: 5 }, ...body } : body));
      const r = failed(await provider(s.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM }));
      expect(r.errorCode).toBe("bad_response");
      expect(r.retryable).toBe(false);
      expect(r.usage?.calls).toBe(1);
      expect(r.usage?.inputTokens).toBe(5);
    });
  }

  test("a 2xx with invalid JSON is billed at the unknown charge", async () => {
    const s = stubFetch(() => new Response(`<html>${KEY}</html>`, { status: 200 }));
    const r = failed(await provider(s.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM }));
    expect(r.errorCode).toBe("bad_response");
    expect(r.usage).toEqual({ calls: 1, inputTokens: null, outputTokens: null, costUsd: UNKNOWN_COST_CHARGE_USD, unknownCalls: 1 });
    expect(JSON.stringify(r)).not.toContain(KEY);
  });
});

describe("errors", () => {
  test("no key: auth failure, no fetch", async () => {
    const s = stubFetch(() => json(200, GOOD_REPLY));
    const r = failed(await provider(s.fetch, null).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM }));
    expect(r.errorCode).toBe("auth");
    expect(r.error).toContain("GEMINI_API_KEY");
    expect(s.calls.length).toBe(0);
  });

  const cases: Array<{ name: string; status: number; body: unknown; code: DecisionErrorCode; retryable: boolean }> = [
    { name: "429 throttle", status: 429, body: { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Resource has been exhausted, slow down." } }, code: "rate_limit", retryable: true },
    {
      name: "429 per-minute throttle with Google's standard quota text",
      status: 429,
      body: {
        error: {
          code: 429,
          status: "RESOURCE_EXHAUSTED",
          message: "You exceeded your current quota, please check your plan and billing details.",
          details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerMinutePerProjectPerModel", quotaMetric: "generativelanguage.googleapis.com/generate_requests" }] }],
        },
      },
      code: "rate_limit",
      retryable: true,
    },
    {
      name: "429 per-day quota",
      status: 429,
      body: {
        error: {
          code: 429,
          status: "RESOURCE_EXHAUSTED",
          message: "You exceeded your current quota, please check your plan and billing details.",
          details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel" }] }],
        },
      },
      code: "quota",
      retryable: false,
    },
    { name: "429 depleted credits", status: 429, body: { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Your prepayment credits are depleted." } }, code: "quota", retryable: false },
    { name: "403 quota", status: 403, body: { error: { code: 403, status: "PERMISSION_DENIED", message: "Daily limit reached: billing account quota exceeded" } }, code: "quota", retryable: false },
    { name: "401", status: 401, body: { error: { code: 401, status: "UNAUTHENTICATED", message: "Request had invalid authentication credentials." } }, code: "auth", retryable: false },
    { name: "403 permission", status: 403, body: { error: { code: 403, status: "PERMISSION_DENIED", message: "Permission denied on resource project." } }, code: "auth", retryable: false },
    { name: "400 invalid key", status: 400, body: { error: { code: 400, status: "INVALID_ARGUMENT", message: "API key not valid. Please pass a valid API key.", details: [{ reason: "API_KEY_INVALID" }] } }, code: "auth", retryable: false },
    { name: "400 bad request", status: 400, body: { error: { code: 400, status: "INVALID_ARGUMENT", message: "questions.q.criteria must be a string" } }, code: "invalid_request", retryable: false },
    { name: "404 model", status: 404, body: { error: { code: 404, status: "NOT_FOUND", message: "model gemini-decision-2 not found" } }, code: "invalid_model", retryable: false },
    { name: "500", status: 500, body: "internal", code: "transient", retryable: true },
    { name: "503", status: 503, body: { error: { code: 503, status: "UNAVAILABLE", message: "overloaded" } }, code: "transient", retryable: true },
  ];
  for (const c of cases) {
    test(`HTTP ${c.name} → ${c.code} (retryable=${c.retryable}), not billed`, async () => {
      const s = stubFetch(() => json(c.status, c.body));
      const r = failed(await provider(s.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM }));
      expect(r.errorCode).toBe(c.code);
      expect(r.retryable).toBe(c.retryable);
      expect(r.error.startsWith(`${c.code}: HTTP ${c.status}`)).toBe(true);
      expect(r.usage).toBeUndefined();
      expect(classifyGeminiHttpError(c.status, typeof c.body === "string" ? c.body : JSON.stringify(c.body)).code).toBe(c.code);
    });
  }

  test("a retryable 429 carries a bounded wait hint from Retry-After or RetryInfo", async () => {
    const hdr = stubFetch(() => json(429, { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "slow down" } }, { "retry-after": "7" }));
    const r1 = failed(await provider(hdr.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM }));
    expect(r1.errorCode).toBe("rate_limit");
    expect(r1.retryAfterMs).toBe(7000);

    const info = stubFetch(() =>
      json(429, { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "slow down", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "2.5s" }] } }),
    );
    expect(failed(await provider(info.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM })).retryAfterMs).toBe(2500);

    const huge = stubFetch(() => json(429, { error: { code: 429, message: "slow" } }, { "retry-after": "99999" }));
    expect(failed(await provider(huge.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM })).retryAfterMs).toBe(GEMINI_MAX_RETRY_AFTER_MS);

    const noHint = stubFetch(() => json(401, { error: { code: 401, status: "UNAUTHENTICATED", message: "no" } }, { "retry-after": "5" }));
    expect(failed(await provider(noHint.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM })).retryAfterMs).toBeUndefined();
  });

  test("redirects are never followed and a 3xx is rejected", async () => {
    let redirect: string | undefined;
    const f: GeminiFetch = async (_url, init) => {
      redirect = init.redirect;
      return new Response("", { status: 302, headers: { location: "https://evil.example/" } });
    };
    const r = failed(await provider(f).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM }));
    expect(redirect).toBe("manual");
    expect(r.errorCode).toBe("invalid_request");
    expect(r.error).toContain("HTTP 302");
    expect(r.usage).toBeUndefined();
  });

  test("a key echoed in an error body or thrown network error never leaks", async () => {
    const echo = stubFetch(() => json(401, { error: { code: 401, status: "UNAUTHENTICATED", message: `bad key ${KEY} for https://x/?key=${KEY}` } }));
    const r1 = failed(await provider(echo.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM }));
    expect(JSON.stringify(r1)).not.toContain(KEY);
    expect(JSON.stringify(r1)).not.toContain("AIza");
    expect(r1.error).toContain("[REDACTED]");

    // A non-Google-shaped key echoed raw, and one split across the truncation boundary.
    const odd = "sk-odd-key-value-9999";
    const padded = stubFetch(() => new Response(`${"x".repeat(GEMINI_ERROR_MAX_CHARS - 30)}${odd}${"y".repeat(500)}`, { status: 400 }));
    const r2 = failed(await provider(padded.fetch, odd).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM }));
    expect(JSON.stringify(r2)).not.toContain(odd);
    expect(JSON.stringify(r2)).not.toContain("sk-odd-key");

    const thrower: GeminiFetch = async () => {
      throw new TypeError(`connect failed to host with header ${KEY}`);
    };
    const r3 = failed(await provider(thrower).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM }));
    expect(r3.errorCode).toBe("transient");
    expect(r3.retryable).toBe(true);
    expect(JSON.stringify(r3)).not.toContain(KEY);
  });

  test("a huge error body yields a bounded, single-line message", async () => {
    const s = stubFetch(() => new Response(`${"E\n\u0007".repeat(50_000)}`, { status: 400 }));
    const r = failed(await provider(s.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM }));
    expect(r.error.length).toBeLessThanOrEqual(GEMINI_ERROR_MAX_CHARS);
    expect(r.error).not.toMatch(/[\u0000-\u001f]/);
  });

  test("a timeout is retryable and charged as an unknown-cost call", async () => {
    const hang: GeminiFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason));
      });
    const r = failed(await provider(hang, KEY, { timeoutMs: 20 }).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM }));
    expect(r.errorCode).toBe("timeout");
    expect(r.retryable).toBe(true);
    expect(r.usage?.costUsd).toBe(UNKNOWN_COST_CHARGE_USD);
  });

  test("a caller abort is cancelled: before sending, nothing is called; in flight, charged unknown", async () => {
    const s = stubFetch(() => json(200, GOOD_REPLY));
    const pre = new AbortController();
    pre.abort();
    const r1 = failed(await provider(s.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM, signal: pre.signal }));
    expect(r1.errorCode).toBe("cancelled");
    expect(s.calls.length).toBe(0);

    const mid = new AbortController();
    const hang: GeminiFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason));
        setTimeout(() => mid.abort(), 5);
      });
    const r2 = failed(await provider(hang).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM, signal: mid.signal }));
    expect(r2.errorCode).toBe("cancelled");
    expect(r2.usage?.unknownCalls).toBe(1);
  });
});

describe("review regressions", () => {
  test("a choice label or probability key outside the question's options is a bad_response", async () => {
    const badChoice = stubFetch(() =>
      json(200, { ...GOOD_REPLY, answers: { ...GOOD_REPLY.answers, color: { choice: "green", probabilities: { green: 0.9, red: 0.1 } } } }),
    );
    const r1 = failed(await provider(badChoice.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM }));
    expect(r1.errorCode).toBe("bad_response");
    const badKey = stubFetch(() =>
      json(200, { ...GOOD_REPLY, answers: { ...GOOD_REPLY.answers, color: { choice: "red", probabilities: { red: 0.7, purple: 0.3 } } } }),
    );
    const r2 = failed(await provider(badKey.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM }));
    expect(r2.errorCode).toBe("bad_response");
  });

  test("a 200 choice reply that echoes the API key is rejected and never serializes the key", async () => {
    const qs: DecisionQuestion[] = [{ id: "c", type: "choice", instructions: "?", options: [{ label: KEY, description: "" }, { label: "no", description: "" }] }];
    const s = stubFetch(() => json(200, { answers: { c: { choice: KEY, probabilities: { [KEY]: 0.9, no: 0.1 } } }, usage: { total_input_tokens: 5 } }));
    const r = failed(await provider(s.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: qs, item: TEXT_ITEM }));
    expect(r.errorCode).toBe("bad_response");
    expect(JSON.stringify(r)).not.toContain(KEY);
    // A JSON-escaped echo the raw text check cannot see is caught after parsing.
    const escaped = `\\u0041${KEY.slice(1)}`;
    const s2 = stubFetch(() => json(200, `{"answers":{"c":{"choice":"${escaped}","probabilities":{"${escaped}":0.9,"no":0.1}}},"usage":{"total_input_tokens":5}}`));
    const r2 = failed(await provider(s2.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: qs, item: TEXT_ITEM }));
    expect(r2.errorCode).toBe("bad_response");
    expect(JSON.stringify(r2)).not.toContain(KEY);
  });

  test("a 2xx body read that fails after an abort or timeout is cancelled/timeout, still charged unknown", async () => {
    const ctl = new AbortController();
    const abortingBody: GeminiFetch = async () =>
      new Response(
        new ReadableStream({
          pull(c) {
            ctl.abort();
            c.error(new Error("body aborted"));
          },
        }),
        { status: 200 },
      );
    const r1 = failed(await provider(abortingBody).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM, signal: ctl.signal }));
    expect(r1.errorCode).toBe("cancelled");
    expect(r1.retryable).toBe(false);
    expect(r1.usage?.unknownCalls).toBe(1);
    expect(r1.usage?.costUsd).toBe(UNKNOWN_COST_CHARGE_USD);

    const stallingBody: GeminiFetch = async (_url, init) =>
      new Response(
        new ReadableStream({
          start(c) {
            init.signal.addEventListener("abort", () => c.error(init.signal.reason));
          },
        }),
        { status: 200 },
      );
    const r2 = failed(await provider(stallingBody, KEY, { timeoutMs: 20 }).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: QUESTIONS, item: TEXT_ITEM }));
    expect(r2.errorCode).toBe("timeout");
    expect(r2.retryable).toBe(true);
    expect(r2.usage?.unknownCalls).toBe(1);
  });

  test("an abort between request chunks returns cancelled without sending or billing the next chunk", async () => {
    const n = 1001; // GEMINI_MAX_QUESTIONS_PER_REQUEST + 1 → two chunks
    const qs: DecisionQuestion[] = Array.from({ length: n }, (_, i) => ({
      id: `q${i}`,
      type: "boolean" as const,
      instructions: "?",
      trueDescription: "yes",
      falseDescription: "no",
    }));
    const ctl = new AbortController();
    const s = stubFetch((call) => {
      ctl.abort();
      const sent = call.body.questions;
      const ids = isRecord(sent) ? Object.keys(sent) : [];
      return json(200, { answers: Object.fromEntries(ids.map((id) => [id, { noul: 0.5 }])), usage: { total_input_tokens: 10, total_output_tokens: 0 } });
    });
    const r = failed(await provider(s.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: qs, item: TEXT_ITEM, signal: ctl.signal }));
    expect(r.errorCode).toBe("cancelled");
    expect(s.calls.length).toBe(1);
    expect(r.usage?.calls).toBe(1);
    expect(r.usage?.unknownCalls).toBeUndefined();
  });
});

describe("prototype-named ids and labels", () => {
  test('"__proto__" as a question id and a choice label survives the request and the reply', async () => {
    const qs: DecisionQuestion[] = [
      {
        id: "__proto__",
        type: "choice",
        instructions: "?",
        options: [
          { label: "__proto__", description: "proto" },
          { label: "constructor", description: "ctor" },
        ],
      },
    ];
    const s = stubFetch(() =>
      json(200, '{"answers":{"__proto__":{"choice":"__proto__","probabilities":{"__proto__":0.9,"constructor":0.1}}},"usage":{"total_input_tokens":3}}'),
    );
    const r = succeeded(await provider(s.fetch).evaluateItem({ model: GEMINI_DECISION_MODEL, questions: qs, item: TEXT_ITEM }));
    const sent = s.calls[0]?.body.questions;
    expect(isRecord(sent) && Object.hasOwn(sent, "__proto__")).toBe(true);
    expect(JSON.stringify(sent)).toContain('"__proto__":{"type":"choice","instructions":"?","criteria":{"__proto__":"proto","constructor":"ctor"}}');
    expect(Object.hasOwn(r.answers, "__proto__")).toBe(true);
    const a = Object.entries(r.answers).find(([k]) => k === "__proto__")?.[1];
    expect(a).toEqual({ type: "choice", choice: "__proto__", probabilities: Object.fromEntries([["__proto__", 0.9], ["constructor", 0.1]]), confidence: null });
  });
});

describe("key resolution", () => {
  test("env wins; then the sdd .env file; missing file → null", () => {
    expect(resolveGeminiApiKey({ env: { GEMINI_API_KEY: "from-env" }, readText: () => "GEMINI_API_KEY=from-file" })).toBe("from-env");
    expect(resolveGeminiApiKey({ env: {}, envFile: "/x/.env", readText: () => "# c\nOTHER=1\nexport GEMINI_API_KEY=\"from-file\"\n" })).toBe("from-file");
    expect(resolveGeminiApiKey({ env: {}, envFile: "/x/.env", readText: () => "GEMINI_API_KEY='quoted' # note" })).toBe("quoted");
    expect(
      resolveGeminiApiKey({
        env: {},
        envFile: "/x/.env",
        readText: () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      }),
    ).toBeNull();
    expect(resolveGeminiApiKey({ env: { GEMINI_API_KEY: "" }, envFile: "/x/.env", readText: () => "" })).toBeNull();
  });

  test("an empty GEMINI_API_KEY= never captures the next line's value", () => {
    expect(resolveGeminiApiKey({ env: {}, envFile: "/x/.env", readText: () => "GEMINI_API_KEY=\nOTHER_SECRET=abcdef\n" })).toBeNull();
    expect(resolveGeminiApiKey({ env: {}, envFile: "/x/.env", readText: () => "GEMINI_API_KEY= \t\nabcdef\n" })).toBeNull();
    expect(resolveGeminiApiKey({ env: {}, envFile: "/x/.env", readText: () => "GEMINI_API_KEY = \t'spaced'\n" })).toBe("spaced");
  });

  test("the .env path honours XDG_CONFIG_HOME and reads that file, not the cwd's", () => {
    expect(geminiEnvFilePath({ XDG_CONFIG_HOME: "/xdg" })).toBe("/xdg/sdd/.env");
    const read: string[] = [];
    resolveGeminiApiKey({
      env: { XDG_CONFIG_HOME: "/xdg" },
      readText: (p) => {
        read.push(p);
        return "";
      },
    });
    expect(read).toEqual(["/xdg/sdd/.env"]);
  });
});

describe("sanitizeGeminiText", () => {
  test("redacts before truncating, strips control chars, bounds length", () => {
    const s = sanitizeGeminiText(`${"a".repeat(290)}${KEY}`, KEY, 300);
    expect(s).not.toContain("AIza");
    expect(s.length).toBeLessThanOrEqual(300);
    expect(sanitizeGeminiText("x\u0000y\n\tz", null)).toBe("x y z");
    expect(sanitizeGeminiText("see https://h/p?alt=1&key=secret123", null)).toBe("see https://h/p?alt=1&key=[REDACTED]");
  });
});
