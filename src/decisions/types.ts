/**
 * Canonical domain types for typed decision calls: a batch of items (each a
 * list of multimodal parts) and a set of named questions with typed answers
 * (boolean / choice / score). Provider-neutral: a Gemini Decisions adapter, an
 * OpenAI logprob adapter, or any future metered provider implements
 * `DecisionProvider` and consumes a normalized `DecisionRequest`.
 *
 * PURE: no runtime, fs or network imports. `src/decisions/schema.ts` turns raw
 * request JSON (canonical, or the legacy gemini-decide shape) into these types;
 * `src/decisions/budget.ts` gates the spend.
 */

// ── Questions ───────────────────────────────────────────────────────────────

/** The three canonical question types. */
export type DecisionQuestionType = "boolean" | "choice" | "score";

/**
 * Legacy spellings accepted on input and normalized away by the schema; never
 * present on a normalized `DecisionQuestion`.
 *   - `noul`      the Gemini Decisions API's yes/no type → `boolean`
 *   - `predicate` a yes/no predicate                     → `boolean`
 *   - `state`     "which state is it in" (pick one)      → `choice`
 */
export type LegacyDecisionQuestionType = "noul" | "predicate" | "state";

/** Fixed alias table: every accepted input type → its canonical type. */
export const QUESTION_TYPE_ALIASES: Readonly<Record<DecisionQuestionType | LegacyDecisionQuestionType, DecisionQuestionType>> = {
  boolean: "boolean",
  choice: "choice",
  score: "score",
  noul: "boolean",
  predicate: "boolean",
  state: "choice",
};

interface DecisionQuestionBase {
  /** Unique question id, `[A-Za-z0-9_-]{1,64}`. */
  id: string;
  /** What to decide, in natural language. Non-empty. */
  instructions: string;
}

export interface BooleanDecisionQuestion extends DecisionQuestionBase {
  type: "boolean";
  /** Optional meaning of "true". */
  trueDescription?: string;
  /** Optional meaning of "false". */
  falseDescription?: string;
}

export interface DecisionChoiceOption {
  label: string;
  /** Empty string when the caller gave only a label. */
  description: string;
}

export interface ChoiceDecisionQuestion extends DecisionQuestionBase {
  type: "choice";
  /** At least two distinct labels, in caller order. */
  options: DecisionChoiceOption[];
}

export interface ScoreDecisionQuestion extends DecisionQuestionBase {
  type: "score";
  /** One string rubric (e.g. "1 = awful, 3 = fine, 5 = excellent"). */
  rubric: string;
}

export type DecisionQuestion = BooleanDecisionQuestion | ChoiceDecisionQuestion | ScoreDecisionQuestion;

// ── Parts and items ─────────────────────────────────────────────────────────

export type DecisionMediaType = "image" | "audio" | "video" | "pdf";
export type DecisionPartType = "text" | "json" | DecisionMediaType;

/** Image resolution hint (Gemini `media_resolution`); only image parts carry it. */
export type DecisionImageResolution = "low" | "medium" | "high" | "ultra_high";

/**
 * Where a media part's bytes come from — exactly one:
 *   - `path`: a LOCAL file, already resolved to an absolute path by the schema
 *     after path-barricade checks;
 *   - `uri`:  a remote `https://` URL or a provider file handle (never `file:`);
 *   - `data`: inline base64.
 */
export type DecisionMediaSource =
  | { kind: "path"; path: string }
  | { kind: "uri"; uri: string }
  | { kind: "data"; data: string };

export interface TextDecisionPart {
  type: "text";
  text: string;
}

export interface ImageDecisionPart {
  type: "image";
  source: DecisionMediaSource;
  mimeType?: string;
  resolution?: DecisionImageResolution;
}

export interface AudioDecisionPart {
  type: "audio";
  source: DecisionMediaSource;
  mimeType?: string;
}

export interface VideoDecisionPart {
  type: "video";
  source: DecisionMediaSource;
  mimeType?: string;
}

export interface PdfDecisionPart {
  type: "pdf";
  source: DecisionMediaSource;
  mimeType?: string;
}

export type DecisionMediaPart = ImageDecisionPart | AudioDecisionPart | VideoDecisionPart | PdfDecisionPart;
export interface JsonDecisionPart {
  type: "json";
  data: Record<string, unknown> | Record<string, unknown>[];
}

export type DecisionPart = TextDecisionPart | JsonDecisionPart | DecisionMediaPart;

export interface DecisionItem {
  /** Unique item id within the request. */
  id: string;
  /** At least one part. */
  parts: DecisionPart[];
}

// ── Request ─────────────────────────────────────────────────────────────────

export interface DecisionRequest {
  account?: string;
  /** Provider name (e.g. "gemini-decisions"); absent = caller/router picks. */
  provider?: string;
  /** Model id; absent = the provider's `defaultModel`. */
  model?: string;
  questions: DecisionQuestion[];
  items: DecisionItem[];
  /** Per-job USD cap. */
  maxCostUsd: number;
  /** Validate and estimate only; call nothing. */
  dryRun: boolean;
  /** Item concurrency hint, 1..32. */
  concurrency: number;
}

// ── Answers ─────────────────────────────────────────────────────────────────

export interface BooleanDecisionAnswer {
  type: "boolean";
  /** P(true), 0..1. */
  probability: number;
  /** `probability >= 0.5`. */
  answer: boolean;
  confidence: number | null;
}

export interface ChoiceDecisionAnswer {
  type: "choice";
  /** The most likely label. */
  choice: string;
  /** Label → probability. */
  probabilities: Record<string, number>;
  confidence: number | null;
}

export interface ScoreDecisionAnswer {
  type: "score";
  /** Probability-weighted score. */
  expectedScore: number;
  /** Score label → probability. */
  probabilities: Record<string, number>;
  confidence: number | null;
}

export type DecisionAnswer = BooleanDecisionAnswer | ChoiceDecisionAnswer | ScoreDecisionAnswer;

// ── Usage and results ───────────────────────────────────────────────────────

export interface DecisionUsage {
  /** Calls that reached the provider (0 = nothing billed). */
  calls: number;
  /** null when any call's usage was unknown — never a guessed 0. */
  inputTokens: number | null;
  cachedInputTokens?: number | null;
  uncachedInputTokens?: number | null;
  outputTokens: number | null;
  /** List price × tokens plus the fail-closed charge per unknown-cost call. */
  costUsd: number | null;
  /** Calls charged at the flat fail-closed rate (already inside `costUsd`). */
  unknownCalls?: number;
}

/**
 * Stable failure category of a failed item:
 *   - `auth`            missing / invalid / unauthorized API key
 *   - `quota`           account or project quota exhausted (retrying soon won't help)
 *   - `rate_limit`      throttled (HTTP 429 without a quota signal); retry with backoff
 *   - `invalid_model`   the model id is not supported by the provider
 *   - `invalid_request` the provider rejected the request (4xx) or an input could not be prepared
 *   - `bad_response`    a 2xx reply that could not be read as answers
 *   - `timeout`         the call timed out
 *   - `cancelled`       the caller aborted
 *   - `transient`       5xx or a network error; retry
 */
export type DecisionErrorCode =
  | "auth"
  | "quota"
  | "rate_limit"
  | "invalid_model"
  | "invalid_request"
  | "bad_response"
  | "timeout"
  | "cancelled"
  | "transient";

export type DecisionItemResult =
  | { id: string; ok: true; answers: Record<string, DecisionAnswer>; usage: DecisionUsage; seconds: number }
  | {
      id: string;
      ok: false;
      error: string;
      errorCode?: DecisionErrorCode;
      retryable?: boolean;
      skipped?: boolean;
      /** Server-suggested wait before a retry (bounded), only on a retryable failure. */
      retryAfterMs?: number;
      /** What the failed item may already have been billed (e.g. a 2xx with an unreadable body); absent = nothing billed. */
      usage?: DecisionUsage;
    };

export interface DecisionSummary {
  items: number;
  ok: number;
  failed: number;
  skipped: number;
  /** Why the batch stopped early, if it did. */
  stopped?: "budget" | "deadline" | "fatal" | "circuit";
}

export interface DecisionResponse {
  account?: string;
  provider: string;
  model: string;
  /** `native` = probabilities from the model's own distribution; `verbalized` = self-reported. */
  calibration: "native" | "verbalized";
  results: DecisionItemResult[];
  summary: DecisionSummary;
  usage: DecisionUsage;
  /** Absolute path of a results file written for the caller, if any. */
  artifactPath?: string;
}

// ── Provider port ───────────────────────────────────────────────────────────

/** Input modalities a provider accepts or a request requires. Text is always accepted. */
export interface DecisionModalities {
  json?: boolean;
  image?: boolean;
  audio?: boolean;
  video?: boolean;
  pdf?: boolean;
}

/** List price per 1M tokens, USD. */
export interface DecisionModelPricing {
  inputPerMTokUsd: number;
  outputPerMTokUsd: number;
}

export interface DecisionEvaluateInput {
  model: string;
  questions: DecisionQuestion[];
  item: DecisionItem;
  signal?: AbortSignal;
}

export interface DecisionProvider {
  withEnvFile?(envFile: string): DecisionProvider;
  /** Unique name; also the budget-file block and ledger adapter name. */
  readonly name: string;
  readonly defaultModel: string;
  readonly models: readonly string[];
  readonly modalities: DecisionModalities;
  /** Model id → list price. A model absent here has an UNKNOWN cost, never $0. */
  readonly pricing: Readonly<Record<string, DecisionModelPricing>>;
  readonly supportsCaching: boolean;
  readonly maxQuestionsPerRequest: number;
  /** Credentials present (no network call). */
  isConfigured(): boolean;
  /** Answer every question about one item. Must not throw for per-item failures. */
  evaluateItem(input: DecisionEvaluateInput): Promise<DecisionItemResult>;
}
