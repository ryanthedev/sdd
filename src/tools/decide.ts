/**
 * decide — answer typed questions (boolean / choice / score) about a batch of
 * items with a metered decision provider (Gemini Decisions, OpenAI logprobs),
 * IN-PROCESS: the tool calls `runDecisionBatch` directly, so no child process
 * is spawned and nothing goes through the JobStore.
 *
 * Input is either inline `{questions, items}` or a `requestPath` to a request
 * JSON file (canonical or the legacy gemini-decide shape; see
 * `src/decisions/schema.ts`). Exactly one of the two. Tool args are the
 * TRUSTED caller and win over the request: `provider`, `model`, `dryRun`,
 * `imageResolution` (the default image `resolution`), `maxConcurrency`,
 * `allowFallback`, `outputPath`, `timeoutMs`. Containment of media paths and
 * `outputPath` is never lifted from here.
 *
 * `timeoutMs` is a whole-batch deadline: when it fires, in-flight calls are
 * aborted and the remaining items come back skipped (`errorCode: "cancelled"`),
 * reported as a timeout.
 *
 * Every dependency with I/O (providers, budget file, spend ledger, cooldown
 * store, cwd, clock) is injectable through `DecideToolDeps`, so tests run
 * with fake providers and temp files and never touch the network or the
 * user's real ledger.
 */
import { accountNameSchema } from "../lib/accounts.ts";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import {
  type DecisionBatchOpts,
  type DecisionBatchOutcome,
  type DecisionProvider,
  type DecisionRequest,
  type DecisionRouteSkip,
  type DecisionUsage,
  DecisionSchemaError,
  parseDecisionRequest,
  runDecisionBatch,
} from "../decisions/index.ts";
import { realpathOrNearest, resolveContainedPath } from "../lib/path-barricade.ts";
import type { Runtime } from "./runtime.ts";
import { err, friendlyMessage, ok, type ToolModule, type ToolResult } from "./shared.ts";

export const name = "decide";
export const title = "Answer typed questions about a batch of items with a metered decision model";
export const description =
  "Answer typed questions — boolean (P(true)), choice (pick one label), or score (rubric, expected value) — about " +
  "each item in a batch, with calibrated probabilities from a metered decision provider (gemini = Gemini Decisions, " +
  "openai = OpenAI logprobs). Runs IN-PROCESS and returns when the batch is done (no job id, no child process). " +
  "Items are lists of parts: text, json, image, audio, video, pdf (local `path`, https `uri`, or base64 `data`; " +
  "audio/video/pdf only route to gemini). Pass inline `questions` + `items`, OR `requestPath` to a request JSON file " +
  "— not both. `provider` 'auto' (default) picks the first configured, compatible provider within budget; an explicit " +
  "provider is never silently replaced. Spend is gated fail-closed against ~/.config/sdd/budget.json and recorded in " +
  "the ledger (counts and cost only). `dryRun: true` validates and estimates cost with zero provider calls. " +
  "`allowFallback: true` moves unanswered items to the next provider when one hits a quota / rate-limit wall. " +
  "`outputPath` writes the full results JSON (inside the cwd). Returns {provider, model, calibration, dryRun, " +
  "results, usage, artifactPath?} plus summary/estimate details.";

const PROVIDERS = ["auto", "gemini", "openai"] as const;
const RESOLUTIONS = ["low", "medium", "high", "ultra_high"] as const;
export const MAX_DECIDE_CONCURRENCY = 32;
export const MAX_DECIDE_TIMEOUT_MS = 3_600_000;

export const inputShape = {
  questions: z
    .union([z.array(z.unknown()), z.record(z.string(), z.unknown())])
    .optional()
    .describe(
      "Inline questions: [{id, type: 'boolean'|'choice'|'score', instructions, trueDescription?/falseDescription? " +
        "(boolean), options: [label | {label, description?}] (choice), rubric (score)}]. Use with `items`; " +
        "omit when passing `requestPath`.",
    ),
  items: z
    .array(z.unknown())
    .optional()
    .describe(
      "Inline items: [{id, parts: [{type:'text', text} | {type:'json', data} | {type:'image'|'audio'|'video'|'pdf', " +
        "path|uri|data, mimeType?}]}]. Local paths are relative to the cwd and must stay inside it. Use with `questions`.",
    ),
  requestPath: z
    .string()
    .min(1)
    .optional()
    .describe("Path to a decision request JSON file inside the cwd (cwd-relative or absolute). Relative media paths resolve against its directory. Exclusive with inline questions/items."),
  account: accountNameSchema.optional().describe("Named decision account. Overrides the request and active account."),
  provider: z
    .enum(PROVIDERS)
    .optional()
    .describe("Decision provider: 'auto' (default: router preference, gemini then openai), 'gemini', or 'openai'. Overrides the request's provider."),
  model: z.string().min(1).optional().describe("Model id; default the provider's default model. Overrides the request's model."),
  dryRun: z.boolean().optional().describe("Validate and estimate cost only; zero provider calls. Overrides the request's dryRun when given."),
  outputPath: z
    .string()
    .min(1)
    .optional()
    .describe("Write the full results JSON here (cwd-relative or absolute, must stay inside the cwd). Its path comes back as artifactPath."),
  imageResolution: z
    .enum(RESOLUTIONS)
    .optional()
    .describe("Default media resolution for image parts that set none (Gemini media_resolution). Overrides the request's resolution."),
  maxConcurrency: z
    .number()
    .int()
    .min(1)
    .max(MAX_DECIDE_CONCURRENCY)
    .optional()
    .describe(`Max items in flight (1-${MAX_DECIDE_CONCURRENCY}). Default min(request concurrency, 4).`),
  allowFallback: z
    .boolean()
    .optional()
    .describe("On a quota / rate-limit wall, move unanswered items to the next compatible configured provider. Default false (the batch stops)."),
  timeoutMs: z
    .number()
    .int()
    .min(1)
    .max(MAX_DECIDE_TIMEOUT_MS)
    .optional()
    .describe("Whole-batch deadline in ms. When it fires, in-flight calls are aborted and unanswered items come back skipped (cancelled)."),
};

type Input = z.output<z.ZodObject<typeof inputShape>>;

/** Injectable dependencies: everything with I/O. Undefined = the production default. */
export interface DecideToolDeps {
  /** Decision providers to route among (default: the registry, real keys + network). */
  providers?: readonly DecisionProvider[];
  /** Spend ledger (default: `rt.ledgerPath`, else the standard ledger). */
  ledgerPath?: string;
  /** Budget file (default: `rt.budgetPath`, else ~/.config/sdd/budget.json). */
  budgetPath?: string;
  /** Cooldown store (default: `rt.cooldownPath`, else the standard store). */
  cooldownPath?: string;
  /** Router preference for auto routing. */
  preference?: readonly string[];
  /** Job cwd: relative paths resolve here and outputPath must stay inside it (default `process.cwd()`). */
  cwd?: () => string;
  /** Clock (ms). */
  now?: () => number;
  /** Reads the request file (default `readFileSync(path, "utf8")`). */
  readText?: (path: string) => string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function fmtUsd(n: number | null): string {
  return n === null ? "unknown" : `$${n.toFixed(4)}`;
}

function skippedText(skipped: readonly DecisionRouteSkip[]): string {
  return skipped.length === 0 ? "" : ` Skipped: ${skipped.map((s) => `${s.provider} (${s.reason}: ${s.detail})`).join("; ")}.`;
}

const ZERO_USAGE: DecisionUsage = { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };

/**
 * Barricade `requestPath` and keep it inside the cwd (realpath containment, as
 * for `outputPath`): its directory becomes an extra media root, so a request
 * file outside the cwd would widen media containment. Throws TypeError.
 */
function resolveRequestPath(raw: string, cwd: string): string {
  const base = resolve(cwd);
  const resolved = resolveContainedPath("decide", raw, base, "requestPath");
  const abs = isAbsolute(resolved) ? resolved : resolve(base, resolved);
  const rel = relative(realpathOrNearest(base), realpathOrNearest(abs));
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new TypeError(`decide: requestPath must be a file inside the cwd: ${raw}`);
  }
  return abs;
}

type RawLoad = { ok: true; raw: Record<string, unknown>; baseDir?: string } | { ok: false; code: string; error: string };

function loadRaw(args: Input, cwd: string, readText: (path: string) => string): RawLoad {
  const inline = args.questions !== undefined || args.items !== undefined;
  if (inline && args.requestPath !== undefined) {
    return { ok: false, code: "conflicting_args", error: "pass either inline `questions` + `items` or `requestPath`, not both." };
  }
  if (args.requestPath !== undefined) {
    let path: string;
    try {
      path = resolveRequestPath(args.requestPath, cwd);
    } catch (e) {
      return { ok: false, code: "invalid_request_path", error: friendlyMessage(e) };
    }
    let text: string;
    try {
      text = readText(path);
    } catch (e) {
      return { ok: false, code: "invalid_request_path", error: `could not read ${args.requestPath}: ${friendlyMessage(e)}` };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      return { ok: false, code: "invalid_request", error: `${args.requestPath} is not valid JSON: ${friendlyMessage(e)}` };
    }
    if (!isRecord(parsed)) return { ok: false, code: "invalid_request", error: `${args.requestPath} must hold a JSON object` };
    return { ok: true, raw: { ...parsed }, baseDir: dirname(path) };
  }
  if (args.questions === undefined || args.items === undefined) {
    return { ok: false, code: "missing_request", error: "pass inline `questions` and `items`, or a `requestPath`." };
  }
  return { ok: true, raw: { questions: args.questions, items: args.items } };
}

export function createDecideTool(rt: Runtime, deps: DecideToolDeps = {}): ToolModule<typeof inputShape> {
  return {
    name,
    title,
    description,
    inputShape,
    handler: async (args: Input) => {
      const cwd = (deps.cwd ?? (() => process.cwd()))();
      const loaded = loadRaw(args, cwd, deps.readText ?? ((p) => readFileSync(p, "utf8")));
      if (!loaded.ok) return err(`decide: ${loaded.error}`, { code: loaded.code, error: loaded.error });

      // Trusted tool args win over the (untrusted) request JSON.
      const raw: Record<string, unknown> = { ...loaded.raw };
      if (args.dryRun !== undefined) raw.dryRun = args.dryRun;
      if (args.imageResolution !== undefined) raw.resolution = args.imageResolution;

      let request: DecisionRequest;
      try {
        request = parseDecisionRequest(raw, {
          cwd,
          ...(loaded.baseDir !== undefined ? { baseDir: loaded.baseDir } : {}),
          account: args.account,
          ...(args.model !== undefined ? { model: args.model } : {}),
        });
      } catch (e) {
        const code = e instanceof DecisionSchemaError ? "invalid_request" : "invalid_media_path";
        return err(`decide: ${friendlyMessage(e)}`, { code, error: friendlyMessage(e) });
      }

      const ledgerPath = deps.ledgerPath ?? rt.ledgerPath;
      const budgetPath = deps.budgetPath ?? rt.budgetPath;
      const cooldownPath = deps.cooldownPath ?? rt.cooldownPath;
      const deadline = args.timeoutMs !== undefined ? AbortSignal.timeout(args.timeoutMs) : undefined;
      const opts: DecisionBatchOpts = {
        cwd,
        accountsConfigPath: rt.accountsConfigPath,
        ...(deps.providers !== undefined ? { providers: deps.providers } : {}),
        ...(deps.preference !== undefined ? { preference: deps.preference } : {}),
        ...(ledgerPath !== undefined ? { ledgerPath } : {}),
        ...(budgetPath !== undefined ? { budgetPath } : {}),
        ...(cooldownPath !== undefined ? { cooldownPath } : {}),
        ...(deps.now !== undefined ? { now: deps.now } : {}),
        ...(args.provider !== undefined ? { provider: args.provider } : {}),
        ...(args.maxConcurrency !== undefined ? { concurrency: args.maxConcurrency } : {}),
        ...(args.allowFallback !== undefined ? { fallback: args.allowFallback } : {}),
        ...(args.outputPath !== undefined ? { outputPath: args.outputPath } : {}),
        ...(deadline !== undefined ? { signal: deadline } : {}),
      };

      const outcome = await runDecisionBatch(request, opts);
      return render(outcome, deadline?.aborted === true ? args.timeoutMs : undefined);
    },
  };
}

function render(outcome: DecisionBatchOutcome, timedOutAfterMs: number | undefined): ToolResult {
  if (!outcome.ok) {
    return err(`decide refused (${outcome.code}): ${outcome.error}${skippedText(outcome.skipped)}`, {
      code: outcome.code,
      error: outcome.error,
      skipped: outcome.skipped,
    });
  }

  if (outcome.dryRun) {
    const est = outcome.estimate;
    const lines = [
      `decide dry run on ${outcome.provider} (${outcome.model}): ${est.items} item(s), ${est.calls} call(s), ` +
        `~${est.inputTokens} input tokens, est. cost ${fmtUsd(est.costUsd)}. No provider calls made.` +
        skippedText(outcome.skipped),
    ];
    if (est.problems.length > 0) lines.push(`Estimate problems: ${est.problems.map((p) => `${p.id}: ${p.error}`).join("; ")}`);
    return ok(lines.join("\n"), {
      provider: outcome.provider,
      ...(outcome.account && { account: outcome.account }),
      model: outcome.model,
      // The engine reports native calibration for every registered provider.
      calibration: "native",
      dryRun: true,
      results: [],
      usage: { ...ZERO_USAGE },
      estimate: est,
      budget: outcome.budget,
      skipped: outcome.skipped,
    });
  }

  const r = outcome.response;
  const s = r.summary;
  const fallbacks = outcome.byProvider.filter((p) => p.provider !== r.provider && p.items > 0).map((p) => p.provider);
  const stopped =
    timedOutAfterMs !== undefined
      ? ` Stopped: timed out after ${timedOutAfterMs} ms.`
      : s.stopped !== undefined
        ? ` Stopped: ${s.stopped}.`
        : "";
  const lines = [
    `decide on ${r.provider} (${r.model}, ${r.calibration} calibration): ${s.ok}/${s.items} ok, ${s.failed} failed, ` +
      `${s.skipped} skipped; ${r.usage.calls} call(s), cost ${fmtUsd(r.usage.costUsd)}.` +
      (fallbacks.length > 0 ? ` Fell back to ${fallbacks.join(", ")}.` : "") +
      stopped +
      skippedText(outcome.skipped),
  ];
  if (r.artifactPath !== undefined) lines.push(`Results written to ${r.artifactPath}`);
  if (outcome.outputError !== undefined) lines.push(`WARNING: results file NOT written (the batch ran and was billed): ${outcome.outputError}`);
  const structured: Record<string, unknown> = {
    provider: r.provider,
    ...(r.account && { account: r.account }),
    model: r.model,
    calibration: r.calibration,
    dryRun: false,
    results: r.results,
    usage: r.usage,
    summary: s,
    byProvider: outcome.byProvider,
    skipped: outcome.skipped,
    ...(r.artifactPath !== undefined ? { artifactPath: r.artifactPath } : {}),
    ...(outcome.outputError !== undefined ? { outputError: outcome.outputError } : {}),
    ...(timedOutAfterMs !== undefined ? { timedOut: true } : {}),
  };
  // A batch with no successful item is a failed call; partial success is reported, not hidden.
  return s.ok === 0 ? err(lines.join("\n"), structured) : ok(lines.join("\n"), structured);
}
