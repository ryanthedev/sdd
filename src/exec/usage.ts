/**
 * Token & cost telemetry parsers across `claude`, `codex`, and `agy`.
 *
 * Pure functions, zero I/O. Handles both streaming NDJSON and single-envelope
 * JSON stdout, computes USD estimates when the CLI does not emit a native cost
 * figure, supports resumed-session baseline subtraction, and converts to `sdd`'s
 * ledger `UsageRecord` format.
 */
import type { UsageRecord } from "../types.ts";
import type { HarnessName, TokenUsage, UsageBaseline } from "./types.ts";

/** Per-million-token USD pricing entry. */
interface ModelPricing {
  match: RegExp;
  inputPerM: number;
  outputPerM: number;
  cacheReadPerM: number;
  cacheWritePerM: number;
  thinkingPerM?: number;
}

/**
 * Curated list-price table (USD per 1M tokens) for estimation when a harness
 * reports token counts without a native `total_cost_usd`. Ordered most-specific
 * first. Unknown models return `null` costUsd (fail-closed, never $0).
 */
const MODEL_PRICING: readonly ModelPricing[] = [
  // Anthropic Claude
  { match: /opus/i, inputPerM: 15.0, outputPerM: 75.0, cacheReadPerM: 1.5, cacheWritePerM: 18.75 },
  { match: /sonnet/i, inputPerM: 3.0, outputPerM: 15.0, cacheReadPerM: 0.3, cacheWritePerM: 3.75 },
  { match: /fable/i, inputPerM: 3.0, outputPerM: 15.0, cacheReadPerM: 0.3, cacheWritePerM: 3.75 },
  { match: /haiku/i, inputPerM: 0.8, outputPerM: 4.0, cacheReadPerM: 0.08, cacheWritePerM: 1.0 },
  // OpenAI / Codex
  { match: /gpt-5(?:\.\d+)?-codex|codex-mini|o4-mini/i, inputPerM: 1.5, outputPerM: 6.0, cacheReadPerM: 0.375, cacheWritePerM: 1.5 },
  { match: /gpt-6|astra/i, inputPerM: 2.5, outputPerM: 10.0, cacheReadPerM: 0.625, cacheWritePerM: 2.5 },
  { match: /gpt-5|o3/i, inputPerM: 2.0, outputPerM: 8.0, cacheReadPerM: 0.5, cacheWritePerM: 2.0 },
  { match: /gpt-4\.1-mini|gpt-4o-mini/i, inputPerM: 0.4, outputPerM: 1.6, cacheReadPerM: 0.1, cacheWritePerM: 0.4 },
  { match: /gpt-4/i, inputPerM: 2.5, outputPerM: 10.0, cacheReadPerM: 1.25, cacheWritePerM: 2.5 },
  // Google Gemini / AGY
  { match: /flash|helium|hydrogen/i, inputPerM: 0.3, outputPerM: 2.5, cacheReadPerM: 0.075, cacheWritePerM: 0.3 },
  { match: /gemini|neon|carbon/i, inputPerM: 1.25, outputPerM: 10.0, cacheReadPerM: 0.3125, cacheWritePerM: 1.25 },
];

/** Estimate USD cost from token counts and model id. Returns null when model is unknown. */
export function estimateCostUsd(
  model: string | null | undefined,
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; thinking: number },
): number | null {
  if (!model) return null;
  const pricing = MODEL_PRICING.find((p) => p.match.test(model));
  if (!pricing) return null;
  const thinkingRate = pricing.thinkingPerM ?? pricing.outputPerM;
  const usd =
    (tokens.input * pricing.inputPerM +
      tokens.output * pricing.outputPerM +
      tokens.cacheRead * pricing.cacheReadPerM +
      tokens.cacheWrite * pricing.cacheWritePerM +
      tokens.thinking * thinkingRate) /
    1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}

/** Subtract a resumed-session baseline from cumulative usage, clamping deltas at >= 0. */
export function subtractUsageBaseline(current: TokenUsage, baseline?: UsageBaseline): TokenUsage {
  if (!baseline) return current;
  const input = Math.max(0, current.input - (baseline.input ?? 0));
  const output = Math.max(0, current.output - (baseline.output ?? 0));
  const cacheRead = Math.max(0, current.cacheRead - (baseline.cacheRead ?? 0));
  const cacheWrite = Math.max(0, current.cacheWrite - (baseline.cacheWrite ?? 0));
  const thinking = Math.max(0, current.thinking - (baseline.thinking ?? 0));
  const totalTokens = input + output + cacheRead + cacheWrite + thinking;
  const turns = Math.max(0, current.turns - (baseline.turns ?? 0));

  let costUsd: number | null = current.costUsd;
  if (current.costUsd !== null && typeof baseline.costUsd === "number" && Number.isFinite(baseline.costUsd)) {
    costUsd = Math.round(Math.max(0, current.costUsd - baseline.costUsd) * 1_000_000) / 1_000_000;
  } else if (current.costIsEstimate) {
    costUsd = estimateCostUsd(current.model, { input, output, cacheRead, cacheWrite, thinking });
  }

  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    thinking,
    totalTokens,
    costUsd,
    costIsEstimate: current.costIsEstimate,
    model: current.model,
    turns,
  };
}

/** Convert a `TokenUsage` to `sdd`'s ledger `UsageRecord` format. */
export function toUsageRecord(usage: TokenUsage | null): UsageRecord | null {
  if (!usage) return null;
  const totalInput = usage.input + usage.cacheRead + usage.cacheWrite;
  const totalOutput = usage.output + usage.thinking;
  return {
    model: usage.model,
    calls: Math.max(1, usage.turns),
    items: null,
    ok: null,
    failed: null,
    inputTokens: totalInput,
    outputTokens: totalOutput,
    costUsd: usage.costUsd,
    costIsEstimate: usage.costIsEstimate,
  };
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function nonNegNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

function parseJsonLines(stdout: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const trimmed = stdout.trim();
  if (!trimmed) return out;
  // Fast path for a single pretty-printed JSON envelope.
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const rec = asRecord(parsed);
      if (rec) return [rec];
    } catch {
      // Fall through to line-by-line NDJSON parsing.
    }
  }
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      const rec = asRecord(parsed);
      if (rec) out.push(rec);
    } catch {
      // Ignore non-JSON lines.
    }
  }
  return out;
}

function buildTokenUsage(params: {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  thinking: number;
  reportedCostUsd: number | null;
  model: string | null;
  turns: number;
  baseline?: UsageBaseline;
}): TokenUsage {
  const totalTokens = params.input + params.output + params.cacheRead + params.cacheWrite + params.thinking;
  const hasReportedCost = params.reportedCostUsd !== null;
  const costUsd = hasReportedCost
    ? Math.round(params.reportedCostUsd! * 1_000_000) / 1_000_000
    : estimateCostUsd(params.model, params);

  const usage: TokenUsage = {
    input: params.input,
    output: params.output,
    cacheRead: params.cacheRead,
    cacheWrite: params.cacheWrite,
    thinking: params.thinking,
    totalTokens,
    costUsd,
    costIsEstimate: !hasReportedCost,
    model: params.model,
    turns: Math.max(1, params.turns),
  };
  return subtractUsageBaseline(usage, params.baseline);
}

/**
 * Split an inclusive `output_tokens` count into non-thinking `output` and
 * `thinking` so disjoint TokenUsage buckets never double-count thinking tokens
 * in `totalTokens`, `toUsageRecord().outputTokens`, or `estimateCostUsd()`.
 */
function splitInclusiveOutput(rawOutput: number, thinking: number): number {
  return thinking > 0 && rawOutput >= thinking ? rawOutput - thinking : rawOutput;
}

export interface ParseUsageOptions {
  model?: string;
  baseline?: UsageBaseline;
}

/**
 * Parse Claude usage from either `stream-json` NDJSON or `--output-format json`
 * stdout. Prefers the authoritative `result` event (which includes `total_cost_usd`
 * and aggregated `usage`/`modelUsage`), falling back to summing `assistant`
 * `message.usage` frames when a job was killed before `result` was emitted.
 */
export function parseClaudeUsage(stdout: string, opts: ParseUsageOptions = {}): TokenUsage | null {
  const records = parseJsonLines(stdout);
  if (records.length === 0) return null;

  let detectedModel: string | null = opts.model ?? null;
  let resultRec: Record<string, unknown> | null = null;

  // Assistant-turn fallback accumulator (used if no `result` frame arrived).
  let fallbackInput = 0;
  let fallbackOutput = 0;
  let fallbackCacheRead = 0;
  let fallbackCacheWrite = 0;
  let fallbackThinking = 0;
  let fallbackTurns = 0;
  const seenMessageIds = new Set<string>();

  for (const rec of records) {
    const type = str(rec.type);
    if (type === "system") {
      detectedModel = str(rec.model) ?? detectedModel;
      continue;
    }
    if (type === "result" || (type === null && ("session_id" in rec || "total_cost_usd" in rec || "usage" in rec))) {
      resultRec = rec;
      const mu = asRecord(rec.modelUsage);
      if (mu) {
        const firstModel = Object.keys(mu)[0];
        if (firstModel) detectedModel = firstModel;
      }
      detectedModel = str(rec.model) ?? detectedModel;
      continue;
    }
    if (type === "assistant") {
      const msg = asRecord(rec.message);
      if (!msg) continue;
      detectedModel = str(msg.model) ?? detectedModel;
      const msgId = str(msg.id);
      if (msgId && seenMessageIds.has(msgId)) continue;
      const u = asRecord(msg.usage);
      if (!u) continue;
      if (msgId) seenMessageIds.add(msgId);
      const inp = nonNegNum(u.input_tokens) ?? 0;
      const rawOut = nonNegNum(u.output_tokens) ?? 0;
      const cr = nonNegNum(u.cache_read_input_tokens) ?? 0;
      const cw = nonNegNum(u.cache_creation_input_tokens) ?? 0;
      const th = nonNegNum(u.thinking_tokens) ?? nonNegNum(u.reasoning_tokens) ?? 0;
      // Anthropic `output_tokens` is inclusive of thinking tokens; split cleanly.
      const out = splitInclusiveOutput(rawOut, th);
      if (inp + out + cr + cw + th > 0) {
        fallbackInput += inp;
        fallbackOutput += out;
        fallbackCacheRead += cr;
        fallbackCacheWrite += cw;
        fallbackThinking += th;
        fallbackTurns += 1;
      }
    }
  }

  if (resultRec) {
    const u = asRecord(resultRec.usage);
    const mu = asRecord(resultRec.modelUsage);
    let input = nonNegNum(u?.input_tokens) ?? 0;
    const rawOutput = nonNegNum(u?.output_tokens) ?? 0;
    let cacheRead = nonNegNum(u?.cache_read_input_tokens) ?? 0;
    let cacheWrite = nonNegNum(u?.cache_creation_input_tokens) ?? 0;
    let thinking = nonNegNum(u?.thinking_tokens) ?? nonNegNum(u?.reasoning_tokens) ?? 0;
    let output = splitInclusiveOutput(rawOutput, thinking);
    let reportedCost = nonNegNum(resultRec.total_cost_usd) ?? nonNegNum(resultRec.cost_usd);

    // If `usage` was absent or all zeros, try aggregating `modelUsage`.
    if (input + output + cacheRead + cacheWrite + thinking === 0 && mu) {
      let muCost = 0;
      let hasMuCost = false;
      for (const [mName, rawEntry] of Object.entries(mu)) {
        const entry = asRecord(rawEntry);
        if (!entry) continue;
        detectedModel ??= mName;
        input += nonNegNum(entry.inputTokens) ?? nonNegNum(entry.input_tokens) ?? 0;
        const entryRawOut = nonNegNum(entry.outputTokens) ?? nonNegNum(entry.output_tokens) ?? 0;
        cacheRead += nonNegNum(entry.cacheReadInputTokens) ?? nonNegNum(entry.cache_read_input_tokens) ?? 0;
        cacheWrite += nonNegNum(entry.cacheCreationInputTokens) ?? nonNegNum(entry.cache_creation_input_tokens) ?? 0;
        const entryTh = nonNegNum(entry.thinkingTokens) ?? nonNegNum(entry.thinking_tokens) ?? 0;
        output += splitInclusiveOutput(entryRawOut, entryTh);
        thinking += entryTh;
        const c = nonNegNum(entry.costUSD) ?? nonNegNum(entry.cost_usd);
        if (c !== null) {
          muCost += c;
          hasMuCost = true;
        }
      }
      if (reportedCost === null && hasMuCost) reportedCost = muCost;
    }

    const hasAnyData =
      u !== null ||
      mu !== null ||
      reportedCost !== null ||
      input + output + cacheRead + cacheWrite + thinking > 0;
    if (!hasAnyData) return null;

    const turns = nonNegNum(resultRec.num_turns) ?? (fallbackTurns > 0 ? fallbackTurns : 1);
    return buildTokenUsage({
      input,
      output,
      cacheRead,
      cacheWrite,
      thinking,
      reportedCostUsd: reportedCost,
      model: detectedModel,
      turns,
      baseline: opts.baseline,
    });
  }

  if (fallbackTurns > 0) {
    return buildTokenUsage({
      input: fallbackInput,
      output: fallbackOutput,
      cacheRead: fallbackCacheRead,
      cacheWrite: fallbackCacheWrite,
      thinking: fallbackThinking,
      reportedCostUsd: null,
      model: detectedModel,
      turns: fallbackTurns,
      baseline: opts.baseline,
    });
  }

  return null;
}

/**
 * Parse Codex usage from `codex exec --json` JSONL stdout.
 * Sums all `turn.completed` `usage` objects across the run.
 */
export function parseCodexUsage(stdout: string, opts: ParseUsageOptions = {}): TokenUsage | null {
  const records = parseJsonLines(stdout);
  if (records.length === 0) return null;

  let detectedModel: string | null = opts.model ?? null;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let thinking = 0;
  let turns = 0;
  let reportedCost: number | null = null;
  let sawUsage = false;

  for (const rec of records) {
    const type = str(rec.type);
    detectedModel = str(rec.model) ?? detectedModel;
    if (type === "turn.completed" || type === "response.completed") {
      const u = asRecord(rec.usage) ?? asRecord(asRecord(rec.response)?.usage);
      if (!u) continue;
      sawUsage = true;
      turns += 1;
      const rawInput = nonNegNum(u.input_tokens) ?? nonNegNum(u.prompt_tokens) ?? 0;
      const cr = nonNegNum(u.cached_input_tokens) ?? nonNegNum(u.cache_read_input_tokens) ?? 0;
      // Codex reports `input_tokens` inclusive of `cached_input_tokens`; split non-cached vs cached cleanly.
      const nonCachedInput = cr > 0 && rawInput >= cr ? rawInput - cr : rawInput;
      const rawOut = nonNegNum(u.output_tokens) ?? nonNegNum(u.completion_tokens) ?? 0;
      const th = nonNegNum(u.reasoning_output_tokens) ?? nonNegNum(u.thinking_tokens) ?? 0;
      // Codex reports `output_tokens` inclusive of `reasoning_output_tokens`; split cleanly.
      const out = splitInclusiveOutput(rawOut, th);
      const cw = nonNegNum(u.cache_creation_input_tokens) ?? 0;
      input += nonCachedInput;
      cacheRead += cr;
      cacheWrite += cw;
      output += out;
      thinking += th;
      const c = nonNegNum(rec.cost_usd) ?? nonNegNum(rec.total_cost_usd) ?? nonNegNum(u.cost_usd);
      if (c !== null) reportedCost = (reportedCost ?? 0) + c;
    }
  }

  if (!sawUsage) return null;

  return buildTokenUsage({
    input,
    output,
    cacheRead,
    cacheWrite,
    thinking,
    reportedCostUsd: reportedCost,
    model: detectedModel,
    turns,
    baseline: opts.baseline,
  });
}

/**
 * Parse AGY usage from `agy --output-format stream-json` NDJSON or
 * `--output-format json` envelope stdout.
 */
export function parseAgyUsage(stdout: string, opts: ParseUsageOptions = {}): TokenUsage | null {
  const records = parseJsonLines(stdout);
  if (records.length === 0) return null;

  let detectedModel: string | null = opts.model ?? null;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let thinking = 0;
  let turns = 0;
  let reportedCost: number | null = null;
  let sawUsage = false;

  // Prefer final result/envelope record if it carries cumulative usage; else sum per-turn usage events.
  let finalEnvelopeUsage: Record<string, unknown> | null = null;
  let finalEnvelopeRec: Record<string, unknown> | null = null;

  for (const rec of records) {
    detectedModel = str(rec.model) ?? detectedModel;
    const type = str(rec.type);
    const u = asRecord(rec.usage) ?? asRecord(rec.token_usage) ?? asRecord(rec.stats);

    if (type === "result" || (type === null && ("conversation_id" in rec || "response" in rec))) {
      if (u || nonNegNum(rec.total_cost_usd) !== null || nonNegNum(rec.cost_usd) !== null) {
        finalEnvelopeRec = rec;
        finalEnvelopeUsage = u;
      }
      continue;
    }

    if (u && (type === "usage" || type === "turn_end" || type === "turn.completed" || type === "message" || type === "assistant")) {
      const extracted = extractAgyTokenFields(u);
      if (extracted) {
        sawUsage = true;
        turns += 1;
        input += extracted.input;
        output += extracted.output;
        cacheRead += extracted.cacheRead;
        cacheWrite += extracted.cacheWrite;
        thinking += extracted.thinking;
        const c = nonNegNum(rec.total_cost_usd) ?? nonNegNum(rec.cost_usd) ?? nonNegNum(u.cost_usd);
        if (c !== null) reportedCost = (reportedCost ?? 0) + c;
      }
    }
  }

  if (finalEnvelopeRec) {
    const u = finalEnvelopeUsage;
    const extracted = u ? extractAgyTokenFields(u) : null;
    const cost =
      nonNegNum(finalEnvelopeRec.total_cost_usd) ??
      nonNegNum(finalEnvelopeRec.cost_usd) ??
      (u ? nonNegNum(u.cost_usd) : null);
    if (extracted || cost !== null) {
      const envTurns = nonNegNum(finalEnvelopeRec.num_turns) ?? (turns > 0 ? turns : 1);
      return buildTokenUsage({
        input: extracted?.input ?? 0,
        output: extracted?.output ?? 0,
        cacheRead: extracted?.cacheRead ?? 0,
        cacheWrite: extracted?.cacheWrite ?? 0,
        thinking: extracted?.thinking ?? 0,
        reportedCostUsd: cost,
        model: str(finalEnvelopeRec.model) ?? detectedModel,
        turns: envTurns,
        baseline: opts.baseline,
      });
    }
  }

  if (!sawUsage) return null;

  return buildTokenUsage({
    input,
    output,
    cacheRead,
    cacheWrite,
    thinking,
    reportedCostUsd: reportedCost,
    model: detectedModel,
    turns,
    baseline: opts.baseline,
  });
}

function extractAgyTokenFields(u: Record<string, unknown>): {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  thinking: number;
} | null {
  const rawInput =
    nonNegNum(u.input_tokens) ??
    nonNegNum(u.inputTokens) ??
    nonNegNum(u.prompt_tokens) ??
    nonNegNum(u.promptTokenCount);
  const directOutput = nonNegNum(u.output_tokens) ?? nonNegNum(u.outputTokens);
  const candidatesOutput = nonNegNum(u.candidates_tokens) ?? nonNegNum(u.candidatesTokenCount);
  const rawOutput = directOutput ?? candidatesOutput;
  const cacheRead =
    nonNegNum(u.cache_read_tokens) ??
    nonNegNum(u.cacheReadTokens) ??
    nonNegNum(u.cache_read_input_tokens) ??
    nonNegNum(u.cacheReadInputTokens) ??
    nonNegNum(u.cached_input_tokens) ??
    nonNegNum(u.cached_content_token_count) ??
    nonNegNum(u.cachedContentTokenCount);
  const cacheWrite =
    nonNegNum(u.cache_creation_input_tokens) ??
    nonNegNum(u.cacheCreationInputTokens);
  const thinking =
    nonNegNum(u.thinking_tokens) ??
    nonNegNum(u.thinkingTokens) ??
    nonNegNum(u.thoughts_token_count) ??
    nonNegNum(u.thoughtsTokenCount) ??
    nonNegNum(u.reasoning_tokens);
  const reportedTotal = nonNegNum(u.total_tokens) ?? nonNegNum(u.totalTokens) ?? nonNegNum(u.totalTokenCount);

  if (rawInput === null && rawOutput === null && cacheRead === null && cacheWrite === null && thinking === null) {
    return null;
  }

  const inputVal = rawInput ?? 0;
  const outputVal = rawOutput ?? 0;
  const cacheReadVal = cacheRead ?? 0;
  const cacheWriteVal = cacheWrite ?? 0;
  const thinkingVal = thinking ?? 0;

  // In agy 1.6.1 envelopes (`output_tokens` + `thinking_tokens`, with
  // `total_tokens = input_tokens + output_tokens`), `output_tokens` already
  // includes `thinking_tokens`. In raw Gemini API payloads (`candidatesTokenCount`
  // + `thoughtsTokenCount`), candidates and thoughts are disjoint. Respect an
  // explicit `total_tokens` when present to distinguish exclusive vs inclusive.
  let nonThinkingOutput = outputVal;
  if (directOutput !== null && thinkingVal > 0 && outputVal >= thinkingVal) {
    const exclusiveTotalMatches =
      reportedTotal !== null &&
      (inputVal + outputVal + thinkingVal === reportedTotal ||
        inputVal + cacheReadVal + cacheWriteVal + outputVal + thinkingVal === reportedTotal);
    if (!exclusiveTotalMatches) {
      nonThinkingOutput = outputVal - thinkingVal;
    }
  }

  // If `total_tokens` proves `input_tokens` already includes `cache_read_tokens`,
  // split non-cached vs cached input cleanly so `totalTokens` and `inputTokens`
  // do not double-count cached reads.
  let nonCachedInput = inputVal;
  if (
    cacheReadVal > 0 &&
    inputVal >= cacheReadVal &&
    reportedTotal !== null &&
    inputVal + nonThinkingOutput + thinkingVal === reportedTotal
  ) {
    nonCachedInput = inputVal - cacheReadVal;
  }

  return {
    input: nonCachedInput,
    output: nonThinkingOutput,
    cacheRead: cacheReadVal,
    cacheWrite: cacheWriteVal,
    thinking: thinkingVal,
  };
}

/** Unified usage parser across `claude`, `codex`, and `agy`. */
export function parseHarnessUsage(
  harness: HarnessName,
  stdout: string,
  opts: ParseUsageOptions = {},
): TokenUsage | null {
  switch (harness) {
    case "claude":
      return parseClaudeUsage(stdout, opts);
    case "codex":
      return parseCodexUsage(stdout, opts);
    case "agy":
      return parseAgyUsage(stdout, opts);
  }
}
