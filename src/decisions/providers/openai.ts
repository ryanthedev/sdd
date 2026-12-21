import { readAccountEnvFile } from "../../lib/accounts.ts";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { z } from "zod";
import type { DecisionAnswer, DecisionErrorCode, DecisionPart, DecisionProvider, DecisionQuestion, DecisionUsage } from "../types.ts";

const model = "gpt-6-luna";
const maxQuestions = 400;
const inputPrice = 0.10;
const cachedPrice = 0.01;

export interface OpenAIDecisionOptions {
  envFile?: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  resolveKey?: () => string | undefined | null;
}

export function resolveOpenAIKey(
  env: NodeJS.ProcessEnv = process.env,
  readConfig = () => readFileSync(join(homedir(), ".config", "sdd", ".env"), "utf8"),
  envFile?: string,
): string | undefined {
  try {
    if (envFile !== undefined) return parseEnv(readAccountEnvFile(envFile)).OPENAI_API_KEY?.trim() || undefined;
    return env.OPENAI_API_KEY?.trim() || parseEnv(readConfig()).OPENAI_API_KEY?.trim() || undefined;
  } catch {
    return undefined;
  }
}

// Only fixed local validation messages may cross the provider boundary.
class InvalidInput extends Error {}

function question(q: DecisionQuestion) {
  const base = { name: q.id, instructions: q.instructions };
  switch (q.type) {
    case "boolean":
      return { ...base, type: "predicate" as const, instructions: [
        q.instructions, q.trueDescription && "True: " + q.trueDescription, q.falseDescription && "False: " + q.falseDescription,
      ].filter(Boolean).join("\n") };
    case "choice": {
      const choices = q.options.map(({ label, description }) => ({ value: label, description }));
      if (choices.length < 2 || choices.length > 255 || new Set(choices.map(c => c.value)).size !== choices.length) {
        throw new InvalidInput("OpenAI choice requires 2–255 unique choices");
      }
      return { ...base, type: q.type, choices };
    }
    case "score": {
      // Normalized arrays/maps use one level per line. Also accept inline numbered rubrics.
      const rubric = q.rubric.trim();
      const lines = rubric.includes("\n") ? rubric.split(/\r?\n/) : rubric.split(/[;|]|,\s*(?=[+-]?\d+(?:\.\d+)?(?:\s|:|=|$))/);
      const levels = lines.map(line => {
        const text = line.trim();
        const match = /^([^:=]+?)\s*[:=]\s*(.*)$|^([+-]?\d+(?:\.\d+)?)\s+(.+)$/.exec(text);
        return { label: (match?.[1] ?? match?.[3] ?? text).trim(), description: match?.[2] ?? match?.[4] ?? "" };
      });
      if (levels.length < 2 || levels.length > 10 || levels.some(l => !l.label) ||
          new Set(levels.map(l => l.label)).size !== levels.length) {
        throw new InvalidInput("OpenAI score requires 2–10 distinct levels, one per line or numbered with commas");
      }
      return { ...base, type: q.type, levels };
    }
  }
}

function validateQuestion(q: ReturnType<typeof question>) {
  const fields = [q.name, q.instructions];
  if (q.type === "choice") for (const c of q.choices) fields.push(c.value, c.description);
  if (q.type === "score") for (const l of q.levels) fields.push(l.label, l.description);
  if (fields.some(field => field.length > 1048576 && Array.from(field).length > 1048576)) {
    throw new InvalidInput("OpenAI question field exceeds 1048576 characters");
  }
}

function validateJson(data: unknown) {
  let count = 0;
  function visit(value: unknown, depth: number) {
    if (++count > 10000) throw new InvalidInput("OpenAI JSON exceeds 10000 values");
    if (value === null || typeof value !== "object") return;
    if (depth > 32) throw new InvalidInput("OpenAI JSON exceeds 32 container levels");
    for (const child of Object.values(value)) visit(child, depth + 1);
  }
  visit(data, 1);
  if (Buffer.byteLength(JSON.stringify(data)) > 256 * 1024) throw new InvalidInput("OpenAI JSON exceeds 256 KiB");
}

async function content(part: DecisionPart) {
  if (part.type === "text") return { type: "input_text", text: part.text };
  if (part.type === "json") {
    validateJson(part.data);
    return { type: "input_json", data: part.data };
  }
  if (part.type !== "image") throw new InvalidInput("OpenAI Decisions does not support " + part.type);
  const { source, resolution } = part;
  const detail = resolution === "ultra_high" ? "original" : resolution === "medium" ? "auto" : resolution;
  if (source.kind === "uri") return { type: "input_image", image_url: source.uri, detail };
  const data = source.kind === "path" ? await readFile(source.path, "base64") : source.data;
  const mime = part.mimeType ?? (data.startsWith("/9j/") ? "image/jpeg" : data.startsWith("iVBOR") ? "image/png"
    : data.startsWith("R0lGOD") ? "image/gif" : data.startsWith("UklGR") ? "image/webp" : undefined);
  if (!mime) throw new InvalidInput("OpenAI image requires a known MIME type");
  return { type: "input_image", image_url: `data:${mime};base64,${data}`, detail };
}

const probability = z.number().min(0).max(1);
const responseSchema = z.object({
  answers: z.array(z.discriminatedUnion("type", [
    z.object({ type: z.literal("predicate"), name: z.string(), probability }),
    z.object({ type: z.literal("choice"), name: z.string(), choice: z.string(), confidence: probability,
      probabilities: z.array(z.object({ value: z.string(), probability })) }),
    z.object({ type: z.literal("score"), name: z.string(), score: z.number(), confidence: probability,
      probabilities: z.array(z.object({ label: z.string(), probability })) }),
    z.object({ type: z.literal("refusal"), name: z.string() }),
  ])),
  usage: z.unknown().optional(),
});

function distribution(labels: string[], entries: [string, number][]) {
  const values = new Map(entries);
  if (entries.length !== labels.length || labels.some(label => !values.has(label)) ||
      Math.abs(entries.reduce((sum, [, p]) => sum + p, 0) - 1) > 0.001) throw new Error("Invalid distribution");
  return Object.fromEntries(values);
}

function parseAnswers(questions: ReturnType<typeof question>[], body: z.infer<typeof responseSchema>) {
  const named = new Map(body.answers.map(a => [a.name, a]));
  if (body.answers.length !== questions.length) throw new Error("Wrong answer count");
  function answer(q: ReturnType<typeof question>): DecisionAnswer {
    const a = named.get(q.name);
    if (a?.type === "predicate" && q.type === "predicate") {
      return { type: "boolean", probability: a.probability, answer: a.probability >= 0.5, confidence: null };
    }
    if (a?.type === "choice" && q.type === "choice") {
      const probabilities = distribution(q.choices.map(c => c.value), a.probabilities.map(p => [p.value, p.probability]));
      if (!Object.hasOwn(probabilities, a.choice)) throw new Error("Invalid choice");
      return { type: "choice", choice: a.choice, confidence: a.confidence, probabilities };
    }
    if (a?.type === "score" && q.type === "score") {
      const probabilities = distribution(q.levels.map(l => l.label), a.probabilities.map(p => [p.label, p.probability]));
      return { type: "score", expectedScore: a.score, confidence: a.confidence, probabilities };
    }
    throw new Error("Missing or mismatched answer");
  }
  return Object.fromEntries(questions.map(q => [q.name, answer(q)]));
}

const tokens = z.number().int().nonnegative();
const usageSchema = z.object({
  input_tokens: tokens, input_tokens_details: z.object({ cached_tokens: tokens }).optional(), output_tokens: tokens.optional(),
});
/** A billed call whose usage could not be read: cost unknown, charged the flat rate by the engine. */
function unknownUsage(): DecisionUsage {
  return { calls: 1, inputTokens: null, outputTokens: null, costUsd: null, unknownCalls: 1 };
}
function usage(raw: unknown): DecisionUsage {
  const data = usageSchema.safeParse(raw).data;
  const inputTokens = data?.input_tokens ?? null;
  const cached = data?.input_tokens_details?.cached_tokens ?? 0;
  if (inputTokens === null || cached > inputTokens) return unknownUsage();
  const uncached = inputTokens - cached;
  return { calls: 1, inputTokens, cachedInputTokens: cached, uncachedInputTokens: uncached,
    outputTokens: data?.output_tokens ?? null, costUsd: (uncached * inputPrice + cached * cachedPrice) / 1e6 };
}

async function httpFailure(response: Response): Promise<{ error: string; errorCode: DecisionErrorCode; retryable: boolean }> {
  const status = response.status;
  if (status === 401 || status === 403) return { error: "OpenAI authentication failed", errorCode: "auth", retryable: false };
  if (status === 429) {
    const body = await response.json().catch(() => null);
    const error = z.object({ error: z.object({ code: z.string().nullish(), type: z.string().nullish() }) }).safeParse(body).data?.error;
    if (/quota|billing_hard_limit/.test([error?.code, error?.type].join(" "))) {
      return { error: "OpenAI quota exhausted", errorCode: "quota", retryable: false };
    }
    return { error: "OpenAI rate limited (429)", errorCode: "rate_limit", retryable: true };
  }
  if (status === 408) return { error: `OpenAI HTTP ${status}`, errorCode: "timeout", retryable: true };
  if (status >= 500) return { error: `OpenAI HTTP ${status}`, errorCode: "transient", retryable: true };
  return { error: `OpenAI HTTP ${status}`, errorCode: "invalid_request", retryable: false };
}

export function createOpenAIDecisionProvider(options: OpenAIDecisionOptions = {}): DecisionProvider {
  function key() {
    if (options.envFile !== undefined) return resolveOpenAIKey(undefined, undefined, options.envFile);
    try { return (options.resolveKey ?? resolveOpenAIKey)()?.trim(); }
    catch { return undefined; }
  }
  return {
    withEnvFile: envFile => createOpenAIDecisionProvider({ ...options, envFile }),
    name: "openai-decisions", defaultModel: model, models: [model], modalities: { image: true, json: true },
    pricing: { [model]: { inputPerMTokUsd: inputPrice, outputPerMTokUsd: 0 } },
    supportsCaching: true, maxQuestionsPerRequest: maxQuestions,
    isConfigured: () => Boolean(key()),
    async evaluateItem(input) {
      const start = performance.now();
      const secret = key();
      const id = secret && input.item.id.includes(secret) ? "[redacted]" : input.item.id;
      const fail = (error: string, errorCode: DecisionErrorCode, retryable = false, billed?: DecisionUsage) =>
        ({ id, ok: false as const, error, errorCode, retryable, ...(billed !== undefined ? { usage: billed } : {}) });
      if (!secret) return fail("OpenAI authentication key missing or unreadable", "auth");
      if (input.model !== model) return fail("Unsupported OpenAI Decisions model", "invalid_model");
      if (!input.questions.length || input.questions.length > maxQuestions ||
          new Set(input.questions.map(q => q.id)).size !== input.questions.length) {
        return fail("OpenAI requires 1–400 uniquely named questions", "invalid_request");
      }
      let phase: "input" | "fetch" | "response" = "input";
      let billed: DecisionUsage | undefined;
      try {
        const questions = input.questions.map(question);
        questions.forEach(validateQuestion);
        const parts = await Promise.all(input.item.parts.map(content));
        const body = JSON.stringify({ model, input: [{ role: "user", content: parts }], questions });
        if (body.includes(secret)) return fail("OpenAI credentials found in input", "invalid_request");
        phase = "fetch";
        const response = await (options.fetch ?? fetch)("https://api.openai.com/v1/decisions", {
          method: "POST", headers: { Authorization: "Bearer " + secret, "Content-Type": "application/json" },
          body, signal: input.signal, redirect: "error",
        });
        phase = "response";
        if (!response.ok) return { id, ok: false, ...await httpFailure(response) };
        // A 2xx reached the server and is billed: from here every failure carries usage,
        // unknown (charged the fail-closed flat rate) until the body's usage is read.
        billed = unknownUsage();
        const parsed = responseSchema.parse(await response.json());
        billed = usage(parsed.usage);
        if (parsed.answers.some(a => a.type === "refusal")) return fail("OpenAI refused a question", "bad_response", false, billed);
        const answers = parseAnswers(questions, parsed);
        return { id, ok: true, answers, usage: billed, seconds: (performance.now() - start) / 1000 };
      } catch (error) {
        // An abort while the request was in flight may already have been processed (and billed).
        if (input.signal?.aborted) {
          return fail("OpenAI request aborted", "cancelled", false, phase === "input" ? undefined : billed ?? unknownUsage());
        }
        if (phase === "input") {
          return fail(error instanceof InvalidInput ? error.message : "Invalid or unreadable OpenAI input", "invalid_request");
        }
        return phase === "fetch"
          ? fail("OpenAI network failure", "transient", true)
          : fail("Invalid OpenAI Decisions response", "bad_response", false, billed);
      }
    },
  };
}
