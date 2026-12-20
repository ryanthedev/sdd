import { expect, test } from "bun:test";
import { createOpenAIDecisionProvider, resolveOpenAIKey } from "../src/decisions/providers/openai.ts";
import { parseDecisionRequest, requiredModalities } from "../src/decisions/schema.ts";
import type { DecisionEvaluateInput } from "../src/decisions/types.ts";

const secret = "sk-unit-secret";
const request = parseDecisionRequest({
  questions: [
    { id: "p", type: "boolean", instructions: "Valid?" },
    { id: "c", type: "choice", instructions: "Which?", options: ["a", "b"] },
    { id: "s", type: "score", instructions: "Rate", rubric: "1 = poor, 5 = great" },
  ],
  items: [{ id: "i", parts: [
    { type: "text", text: "example" }, { type: "json", data: { x: 1 } },
    { type: "image", data: "AAAA", mimeType: "image/png" },
  ] }],
}, { cwd: process.cwd() });
const input: DecisionEvaluateInput = { model: "gpt-6-luna", questions: request.questions, item: request.items[0]! };
const answers = [
  { name: "s", type: "score", score: 0.75, confidence: 0.75, probabilities: [
    { label: "1", value: 0, probability: 0.25 }, { label: "5", value: 1, probability: 0.75 },
  ] },
  { name: "p", type: "predicate", probability: 0.5 },
  { name: "c", type: "choice", choice: "b", confidence: 0.9, probabilities: [
    { value: "a", probability: 0.1 }, { value: "b", probability: 0.9 },
  ] },
];

test("native multimodal request, named answers and cached input pricing", async () => {
  let sent;
  const provider = createOpenAIDecisionProvider({
    resolveKey: () => secret,
    fetch: async (url, init) => {
      sent = { url, auth: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)), method: init.method };
      return Response.json({ answers, usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 400 }, output_tokens: 0 } });
    },
  });
  expect(provider.defaultModel).toBe(input.model);
  expect(requiredModalities(request)).toEqual({ image: true, json: true });
  const result = await provider.evaluateItem(input);
  expect(sent).toMatchObject({
    url: "https://api.openai.com/v1/decisions", method: "POST", auth: "Bearer " + secret,
    body: { model: input.model, input: [{ role: "user", content: [
      { type: "input_text", text: "example" }, { type: "input_json", data: { x: 1 } },
      { type: "input_image", image_url: "data:image/png;base64,AAAA" },
    ] }], questions: [
      { type: "predicate", name: "p" },
      { type: "choice", choices: [{ value: "a" }, { value: "b" }] },
      { type: "score", levels: [{ label: "1", description: "poor" }, { label: "5", description: "great" }] },
    ] },
  });
  expect(result).toMatchObject({ ok: true, answers: {
    p: { answer: true, probability: 0.5 }, c: { choice: "b", probabilities: { a: 0.1, b: 0.9 } },
    s: { expectedScore: 0.75, probabilities: { "1": 0.25, "5": 0.75 } },
  }, usage: { calls: 1, inputTokens: 1000, cachedInputTokens: 400, uncachedInputTokens: 600, outputTokens: 0, costUsd: 0.000064 } });
  expect(JSON.stringify(result)).not.toContain(secret);
});

test("invalid questions and media fail before fetch", async () => {
  let calls = 0;
  const provider = createOpenAIDecisionProvider({ resolveKey: () => secret, fetch: async () => { calls++; return Response.json({}); } });
  for (const type of ["audio", "video", "pdf"] as const) {
    expect(await provider.evaluateItem({ ...input, item: { id: "i", parts: [{ type, source: { kind: "data", data: "AAAA" } }] } }))
      .toMatchObject({ ok: false, error: expect.stringContaining(type) });
  }
  for (const questions of [[], Array.from({ length: 401 }, (_, i) => ({ ...input.questions[0]!, id: String(i) })),
    [{ type: "score" as const, id: "s", instructions: "?", rubric: Array.from({ length: 11 }, (_, i) => String(i)).join("\n") }]]) {
    expect(await provider.evaluateItem({ ...input, questions })).toMatchObject({ ok: false, retryable: false });
  }
  expect(calls).toBe(0);
});

for (const [status, code, kind, retryable] of [
  [429, "rate_limit_exceeded", "rate", true], [429, "insufficient_quota", "quota", false], [401, "invalid_api_key", "auth", false],
] as const) {
  test(kind, async () => {
    const result = await createOpenAIDecisionProvider({ resolveKey: () => secret,
      fetch: async () => Response.json({ error: { code, message: secret } }, { status }) }).evaluateItem(input);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(kind), retryable });
    expect(JSON.stringify(result)).not.toContain(secret);
  });
}

test("resolver, transport and malformed responses cannot expose secrets", async () => {
  const fail = (): never => { throw new Error(secret); };
  for (const options of [
    { resolveKey: fail, fetch: fail }, { resolveKey: () => secret, fetch: fail },
    { resolveKey: () => secret, fetch: async () => Response.json({ answers: [answers[0], answers[1], { ...answers[2], choice: secret }] }) },
  ]) {
    const result = await createOpenAIDecisionProvider(options).evaluateItem(input);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(secret);
  }
});

test("environment takes precedence over quoted config", () => {
  expect(resolveOpenAIKey({ OPENAI_API_KEY: secret }, () => "OPENAI_API_KEY=file")).toBe(secret);
  expect(resolveOpenAIKey({}, () => 'OPENAI_API_KEY="file" # comment')).toBe("file");
});

test("accepts 400 questions and 10 levels, keeps missing usage unknown", async () => {
  const levels = Array.from({ length: 10 }, (_, i) => String(i));
  const questions = Array.from({ length: 400 }, (_, i) => ({
    id: String(i), type: "score" as const, instructions: "Rate", rubric: levels.join("\n"),
  }));
  const provider = createOpenAIDecisionProvider({ resolveKey: () => secret, fetch: async () => Response.json({
    answers: questions.map(q => ({ type: "score", name: q.id, score: 4.5, confidence: 0.1,
      probabilities: levels.map(label => ({ label, probability: 0.1 })) })),
  }) });
  expect(await provider.evaluateItem({ ...input, questions })).toMatchObject({
    ok: true, usage: { calls: 1, inputTokens: null, costUsd: null, unknownCalls: 1 },
  });
});

test("rejects excessive choice, instruction and JSON sizes locally", async () => {
  let calls = 0;
  const provider = createOpenAIDecisionProvider({ resolveKey: () => secret, fetch: async () => { calls++; return Response.json({}); } });
  const options = Array.from({ length: 256 }, (_, i) => ({ label: String(i), description: "" }));
  for (const invalid of [
    { ...input, questions: [{ id: "c", type: "choice" as const, instructions: "Pick", options }] },
    { ...input, questions: [{ id: "b", type: "boolean" as const, instructions: "x".repeat(1048577) }] },
    { ...input, item: { id: "j", parts: [{ type: "json" as const, data: { a: Array(10001).fill(0) } }] } },
  ]) expect(await provider.evaluateItem(invalid)).toMatchObject({ ok: false, retryable: false });
  expect(calls).toBe(0);
});

test("billed failures carry usage; unbilled failures carry none", async () => {
  const run = (fetch: () => Promise<Response>, signal?: AbortSignal) =>
    createOpenAIDecisionProvider({ resolveKey: () => secret, fetch }).evaluateItem({ ...input, ...(signal ? { signal } : {}) });
  const known = { input_tokens: 1000, output_tokens: 0 };
  const unknown = { calls: 1, inputTokens: null, costUsd: null, unknownCalls: 1 };
  // A refusal on a 2xx is billed at the reported usage.
  const refused = await run(async () => Response.json({ answers: [{ name: "p", type: "refusal" }], usage: known }));
  expect(refused).toMatchObject({ ok: false, errorCode: "bad_response", usage: { calls: 1, inputTokens: 1000 } });
  // A 2xx whose answers do not parse is billed at the reported usage.
  const mismatched = await run(async () => Response.json({ answers: [answers[0]], usage: known }));
  expect(mismatched).toMatchObject({ ok: false, errorCode: "bad_response", usage: { calls: 1, inputTokens: 1000 } });
  // A 2xx with an unreadable body is billed as unknown (fail-closed flat rate in the engine).
  const garbage = await run(async () => new Response("not json", { status: 200 }));
  expect(garbage).toMatchObject({ ok: false, errorCode: "bad_response", usage: unknown });
  // An abort while in flight may already be billed.
  const ctl = new AbortController();
  const aborted = await run(async () => { ctl.abort(); throw new DOMException("aborted", "AbortError"); }, ctl.signal);
  expect(aborted).toMatchObject({ ok: false, errorCode: "cancelled", usage: unknown });
  // Non-2xx and plain network errors were not billed.
  const limited = await run(async () => Response.json({ error: { code: "rate_limit" } }, { status: 429 }));
  expect(limited.ok === false && limited.usage).toBe(undefined);
  const network = await run(async () => { throw new Error("ECONNRESET"); });
  expect(network.ok === false && network.usage).toBe(undefined);
});
