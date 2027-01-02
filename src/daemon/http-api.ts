/**
 * Local HTTP/JSON API — `/v1/*` routes over the same Runtime the MCP tools use.
 *
 * Delegation, never re-implementation:
 * - gate → `runGate`; decide → the `decide` tool (in-process `runDecisionBatch`);
 *   dispatch / ensemble / jobs → the matching MCP tool handlers over `deps.runtime`.
 *
 * Request hygiene, in order: `/v1/` prefix (else `null`) → strict path-segment
 * decoding (400) → route match (404) → method (405 + `Allow`) → bounded
 * streaming body read (413 before any JSON.parse) → JSON object (400) → strict
 * Zod body schema (400; unknown keys are refused, not dropped).
 *
 * Every error body is `{ ok: false, code, error }` (plus tool `details` when a
 * tool reported structured context). Error text is bounded and secret-redacted;
 * unexpected exceptions become a fixed `internal_error` and their detail goes to
 * the stderr log only — never a stack or upstream body in a response.
 *
 * `POST /v1/decide` containment: when the body names any local path
 * (`requestPath`, `outputPath`, or a media part with `path`), an explicit
 * absolute `cwd` is REQUIRED. The daemon's own `process.cwd()` is never used as
 * the containment root for caller-supplied paths.
 */
import { buildOverview, type SddOverview } from "../lib/overview.ts";
import { discoverPlugins, inspectPlugins, pluginDefaults } from "../lib/plugins.ts";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { accountNameSchema } from "../lib/accounts.ts";
import { accountMetadata, UnknownAccount, useAccount } from "../tools/accounts.ts";
import { capabilityReports } from "../tools/list-adapters.ts";
import type { AdapterModalities, ParamSchema, UsageRecord } from "../types.ts";
import { loadRouterConfig } from "../lib/credit-policy.ts";
import type { JobEvent } from "../lib/jobs.ts";
import { log } from "../lib/log.ts";
import { hasModelDiscovery } from "../lib/models.ts";
import { effectiveWeight, targetKey } from "../lib/task-profiles.ts";
import { timingSafeEqual } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { WakeError } from "../lib/wake.ts";
import { verifyOrigin, type WakeOutbox } from "./wakes.ts";
import { createHttpMcpServer, readVersion } from "../register.ts";
import { createCancelTool } from "../tools/cancel.ts";
import { createDecideTool, inputShape as decideInputShape, type DecideToolDeps } from "../tools/decide.ts";
import { createDispatchTool, inputShape as dispatchInputShape } from "../tools/dispatch.ts";
import { createEnsembleTool, inputShape as ensembleInputShape } from "../tools/ensemble.ts";
import { inputShape as gateInputShape, runGate } from "../tools/gate.ts";
import { withLocalJobBackend } from "../tools/job-backend.ts";
import { createListJobsTool } from "../tools/list-jobs.ts";
import { listAdapters, type Runtime } from "../tools/runtime.ts";
import type { ToolResult } from "../tools/shared.ts";
import { createWaitTool, inputShape as waitInputShape } from "../tools/wait.ts";
import { stepSchema } from "../tools/workflow.ts";
import { containsReadOnlyKey, READ_ONLY_REMOVED_CODE, READ_ONLY_REMOVED_MESSAGE } from "../lib/read-only-removed.ts";
import { SessionError } from "./session.ts";
import { DAEMON_SERVICE_NAMES, defaultDaemonConfig, trimBase, type DaemonClient } from "./client.ts";
import type { SessionState, SessionTurnRequest, SessionTurnResult } from "./types.ts";

// ── Public types ────────────────────────────────────────────────────────────

export const HTTP_API_VERSION = "v1";
export const HTTP_API_PREFIX = "/v1/";
/** Default cap on a request body: 4 MiB. */
export const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;
/** Upper bound for `wait` on POST /v1/dispatch and /v1/jobs/:id/wait (JobStore's own clamp). */
export const MAX_HTTP_WAIT_MS = 600_000;
/** Max length of a decoded path parameter (job / session / run id). */
export const MAX_PATH_PARAM_LENGTH = 256;

/** The narrow daemon-client slice the session routes call. `DaemonClient` satisfies it as-is. */
export type HttpApiDaemonClient = Pick<
  DaemonClient,
  "sessionTurn" | "getSessionState" | "closeSession"
>;

// Match the literal authority before URL parsing can normalize aliases or userinfo.
function localAuthority(value: string): boolean {
  const match = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::([0-9]{1,5}))?$/i.exec(value);
  return match !== null && (match[1] === undefined || Number(match[1]) <= 65535);
}

export function localHeaders(headers: Headers): boolean {
  if (!localAuthority(headers.get("host") ?? "")) return false;
  const origin = headers.get("origin");
  if (origin === null) return true;
  const match = /^https?:\/\/(.+)$/i.exec(origin);
  return match !== null && localAuthority(match[1]!);
}

export interface HttpApiDeps {
  /** Bearer secret for /mcp. An absent secret disables access. */
  mcpToken?: string;
  /** The Runtime every job-shaped route delegates to (JobStore, adapters dir, state paths). */
  runtime: Runtime;
  wakes?: WakeOutbox;
  /** Session store. Undefined = not configured → 503 on those routes. */
  daemon?: HttpApiDaemonClient;
  /** Version reported by GET /v1/health. Defaults to the plugin manifest version. */
  version?: string;
  /** Services reported by GET /v1/health. Defaults to the worker's services. */
  services?: readonly string[];
  /** Max request body bytes (default 4 MiB). Larger bodies are refused with 413. */
  maxBodyBytes?: number;
  maxSseSubscribers?: number;
  sseKeepaliveMs?: number;
  /** PATH probe for GET /v1/adapters (tests). Defaults to `Bun.which(bin) !== null`. */
  binaryPresent?: (bin: string) => boolean;
  /** Decide-tool dependencies (providers, budget, ledger, ...). `cwd` always comes from the request. */
  decide?: Omit<DecideToolDeps, "cwd">;
}

interface HttpPeer {
  timeout?(request: Request, seconds: number): void;
}

export interface HttpApiHandler {
  /** Answer a `/v1/*` request; `null` for every other pathname (body untouched). */
  handle(request: Request, peer?: HttpPeer): Promise<Response | null>;
}

export const HTTP_METHODS = ["GET", "POST", "DELETE"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

function isHttpMethod(m: string): m is HttpMethod {
  return HTTP_METHODS.some((h) => h === m);
}

export interface HttpApiErrorBody {
  ok: false;
  code: string;
  error: string;
  details?: Record<string, unknown>;
}

export interface HttpApiEndpoint {
  method: HttpMethod;
  path: string;
}

export type AccountsResponse = { ok: true } & ReturnType<typeof accountMetadata>;
export type OverviewResponse = SddOverview & { ok: true };

export interface PluginsResponse {
  ok: true;
  dirs: string[];
  plugins: {
    dir: string;
    name: string;
    version: string | null;
    profiles: string[];
    billingTier: Record<string, "metered">;
    adapters: { name: string; kinds: string[]; hasParamSchema: boolean; hasEstimateCost: boolean }[];
  }[];
  skipped: { dir: string }[];
}

export interface HealthResponse {
  ok: true;
  instanceId: string;
  apiVersion: typeof HTTP_API_VERSION;
  version: string;
  services: string[];
  endpoints: HttpApiEndpoint[];
}

export interface AdapterCapabilityReport {
  paramSchema?: ParamSchema;
  kind: string;
  modalities: AdapterModalities;
}

export interface AdapterReport {
  name: string;
  binary: string;
  binaryPresent: boolean;
  kinds: string[];
  defaultKind?: string;
  capabilities: AdapterCapabilityReport[];
  modalities: AdapterModalities;
  supportsSessions: boolean;
  supportsLimits: boolean;
  supportsModels: boolean;
  effortLevels: string[];
}

export interface AdaptersResponse {
  ok: true;
  adapters: AdapterReport[];
}

export interface ProfileTargetReport {
  adapter: string;
  key: string;
  model?: string;
  effort?: string;
  kind?: string;
  serviceTier?: string;
  effectiveWeight: number;
  targetShare: number;
}

export interface ProfileReport {
  name: string;
  description?: string;
  kind?: string;
  targets: ProfileTargetReport[];
}

export interface ProfilesResponse {
  ok: true;
  routingMode: string;
  weights: Record<string, number>;
  profiles: ProfileReport[];
}

export interface JobResultReport {
  cacheHit?: boolean;
  artifactDigests?: Record<string, string>;
  status: string;
  summary: string;
  artifacts: string[];
  raw: string;
  errorCode?: string;
  structuredOutput?: unknown;
}

export interface JobReport {
  account?: string;
  jobId: string;
  adapter: string;
  kind: string;
  state: string;
  cwd: string;
  logPath: string;
  createdAt: number;
  finishedAt?: number;
  exitCode?: number;
  usage?: UsageRecord;
  result?: JobResultReport;
}

export interface SessionTurnResponse extends SessionTurnResult {
  ok: true;
  mode: "durable";
}

export interface SessionStateResponse {
  ok: true;
  sessionId: string;
  state: SessionState;
}

export interface WorkflowStartResponse {
  ok: true;
  runId: string;
  invocationId: string;
}

export interface WorkflowStatusResponse {
  ok: true;
  runId: string;
}

// ── Request schemas (all strict: unknown keys are a 400) ────────────────────

export const gateRequestSchema = z
  .object({
    ...gateInputShape,
    cachedOnly: z.boolean().optional(),
    commit: z.boolean().optional(),
  })
  .strict();
export type GateRequest = z.output<typeof gateRequestSchema>;

export const decideRequestSchema = z
  .object({
    ...decideInputShape,
    cwd: z
      .string()
      .min(1)
      .refine((p) => isAbsolute(p), { message: "cwd must be an absolute path" })
      .optional(),
  })
  .strict();
export type DecideRequest = z.output<typeof decideRequestSchema>;

const absoluteCwd = z.string().refine(isAbsolute, "cwd must be an absolute path");

export const dispatchRequestSchema = z
  .object({
    ...dispatchInputShape,
    cwd: absoluteCwd,
    callerDepth: z.number().int().nonnegative().safe().optional(),
    idempotencyKey: z.string().min(1).optional(),
    wait: z.boolean().optional(),
    waitTimeoutMs: z.number().int().positive().max(MAX_HTTP_WAIT_MS).optional(),
  })
  .strict()
  .refine((b) => !(b.dryRun && b.wait), { message: "dryRun and wait are incompatible" })
  .refine((b) => b.waitTimeoutMs === undefined || b.wait === true, {
    message: "waitTimeoutMs requires wait: true",
    path: ["waitTimeoutMs"],
  });
export type DispatchRequest = z.output<typeof dispatchRequestSchema>;

const durableRequest = z.strictObject({
  adapter: dispatchInputShape.adapter.refine(name => name !== "auto"),
  cwd: absoluteCwd,
  model: dispatchInputShape.model.unwrap(),
  effort: dispatchInputShape.effort,
  prompt: dispatchInputShape.prompt,
  timeoutMs: dispatchInputShape.timeoutMs.unwrap(),
  outputSchema: dispatchInputShape.outputSchema.unwrap(),
  waitTimeoutMs: dispatchRequestSchema.shape.waitTimeoutMs,
});

export const ensembleRequestSchema = z.object({ ...ensembleInputShape, cwd: absoluteCwd, callerDepth: dispatchRequestSchema.shape.callerDepth }).strict();
export type EnsembleRequest = z.output<typeof ensembleRequestSchema>;

export const jobWaitRequestSchema = z
  .object({ timeoutMs: z.number().int().positive().max(MAX_HTTP_WAIT_MS).optional() })
  .strict();
export type JobWaitRequest = z.output<typeof jobWaitRequestSchema>;

export const jobsWaitRequestSchema = z.object({ ...waitInputShape, ...jobWaitRequestSchema.shape }).strict();
export type JobsWaitRequest = z.output<typeof jobsWaitRequestSchema>;

const emptyBodySchema = z.object({}).strict();

const effortSchema = z.enum(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
const quotaPolicySchema = z.enum(["fail", "wait", "fallback"]);

export const sessionTurnRequestSchema = z
  .object({
    callerDepth: dispatchRequestSchema.shape.callerDepth,
    prompt: z.string().min(1),
    adapter: z.string().min(1).optional(),
    account: accountNameSchema.optional(),
    profile: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    effort: effortSchema.optional(),
    kind: z.string().min(1).optional(),
    cwd: z.string().min(1).optional(),
    timeoutMs: z.number().int().positive().max(24 * 60 * 60 * 1000).optional(),
    onQuota: quotaPolicySchema.optional(),
    quotaPolicy: quotaPolicySchema.optional(),
    allowHandoff: z.boolean().optional(),
    fallback: z.array(z.string().min(1)).optional(),
  })
  .strict();
export type SessionTurnHttpRequest = z.output<typeof sessionTurnRequestSchema>;

/**
 * The workflow tool's step union, with EVERY variant made strict: a misspelled
 * nested field (`readonly` for `readOnly`) is a 400, never silently dropped
 * before the request reaches the daemon.
 */
const [dispatchStepVariant, sessionTurnStepVariant, sleepStepVariant, waitSignalStepVariant, decideStepVariant] = stepSchema.options;
export const strictStepSchema = z.discriminatedUnion("kind", [
  z.strictObject(dispatchStepVariant.shape),
  z.strictObject(sessionTurnStepVariant.shape),
  sleepStepVariant.strict(),
  waitSignalStepVariant.strict(),
  decideStepVariant.strict(),
]);

export const workflowStartRequestSchema = z
  .object({
    maxTotalCostUsd: z.number().positive().optional().describe("Cumulative workflow budget in USD."),
    steps: z.array(strictStepSchema).min(1),
    cwd: z.string().min(1).optional(),
    onQuota: quotaPolicySchema.optional(),
  })
  .strict();
export type WorkflowDispatchStepRequest = Extract<z.output<typeof strictStepSchema>, { kind: "dispatch" }>;
export type WorkflowStartRequest = z.output<typeof workflowStartRequestSchema>;

export const workflowSignalRequestSchema = z
  .object({
    name: z.string().min(1),
    payload: z.unknown().optional(),
  })
  .strict();
export type WorkflowSignalRequest = z.output<typeof workflowSignalRequestSchema>;

const jobStateQuery = z.enum(["running", "done", "failed"]);

// ── Errors, redaction, responses ────────────────────────────────────────────

const MAX_ERROR_TEXT = 1024;

/** Credential-shaped substrings, each with its replacement; applied before any text leaves the process. */
const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, "[redacted]"],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, "[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, "[redacted]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{8,}/g, "[redacted]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"],
  [/\b([A-Za-z0-9_]*(?:api[_-]?key|token|secret|password|passwd)[A-Za-z0-9_]*)(\s*[=:]\s*)("?)[^\s"',;&]{4,}/gi, "$1$2$3[redacted]"],
];

/** Replace credential-shaped substrings. Also applied to stderr log lines. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const [re, replacement] of SECRET_PATTERNS) out = out.replace(re, replacement);
  return out;
}

/** Bounded, secret-redacted error text with stack-frame lines dropped. */
export function sanitizeErrorText(text: string): string {
  const out = redactSecrets(text)
    .split("\n")
    .filter((line) => !/^\s*at\s+\S/.test(line))
    .join("\n")
    .trim();
  return out.length > MAX_ERROR_TEXT ? `${out.slice(0, MAX_ERROR_TEXT)}…` : out;
}

const BASE_HEADERS: Record<string, string> = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

const MAX_SANITIZE_DEPTH = 32;

/**
 * Recursively sanitize a JSON-ish value: every string (values AND object keys)
 * goes through sanitizeErrorText, arrays/objects are walked. Anything deeper
 * than MAX_SANITIZE_DEPTH is replaced, never emitted unsanitized.
 */
export function sanitizeDetails(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return sanitizeErrorText(value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_SANITIZE_DEPTH) return "[truncated]";
  if (Array.isArray(value)) return value.map((v) => sanitizeDetails(v, depth + 1));
  return sanitizeRecord(value, depth);
}

function sanitizeRecord(value: object, depth = 0): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[sanitizeErrorText(k)] = sanitizeDetails(v, depth + 1);
  return out;
}

function json(status: number, body: object, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...BASE_HEADERS, ...headers } });
}

function fail(
  status: number,
  code: string,
  error: string,
  opts: { details?: Record<string, unknown>; headers?: Record<string, string> } = {},
): Response {
  const body: HttpApiErrorBody = {
    ok: false,
    code,
    error: sanitizeErrorText(error),
    ...(opts.details !== undefined && Object.keys(opts.details).length > 0
      ? { details: sanitizeRecord(opts.details) }
      : {}),
  };
  return json(status, body, opts.headers);
}

/** Error text of the 403 `forbidden_remote_client` refusal. */
export const REMOTE_CLIENT_REFUSED_ERROR = "the sdd /v1 HTTP API is unauthenticated and only answers loopback clients";

/**
 * The 403 a host (the daemon worker) answers a non-loopback `/v1/*` request
 * with, in the API's standard error shape and headers.
 */
export function remoteClientRefused(): Response {
  return fail(403, "forbidden_remote_client", REMOTE_CLIENT_REFUSED_ERROR);
}

/** Thrown inside route handlers to short-circuit with a specific HTTP error. */
class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers: Record<string, string>;
  constructor(status: number, code: string, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

/** Tool error code → HTTP status. Anything unlisted is a 422 (understood, but not processable). */
const STATUS_BY_CODE: Readonly<Record<string, number>> = {
  invalid_request: 400,
  invalid_input: 400,
  invalid_params: 400,
  conflicting_args: 400,
  missing_request: 400,
  invalid_request_path: 400,
  invalid_media_path: 400,
  unknown_profile: 400,
  unknown_kind: 400,
  unknown_adapter: 400,
  unknown_account: 400,
  unsupported_modality: 400,
  invalid_target: 400,
  ensemble_invalid_input: 400,
  unknown_job: 404,
  unknown_session: 404,
  idempotency_conflict: 409,
  no_healthy_adapter: 409,
  ensemble_no_targets: 409,
};

function textOf(r: ToolResult): string {
  return r.content.map((c) => c.text).join("\n");
}

/** Map an MCP ToolResult onto an HTTP response: 2xx spreads `structuredContent`, errors become `{ok:false, code, error, details}`. */
function toolResponse(r: ToolResult, opts: { okStatus?: number; fallbackCode: string }): Response {
  const structured = r.structuredContent ?? {};
  if (r.isError !== true) {
    return json(opts.okStatus ?? 200, { ...structured, message: textOf(r), ok: true });
  }
  const { code: rawCode, error: _error, ...details } = structured;
  const code = typeof rawCode === "string" && rawCode.length > 0 ? rawCode : opts.fallbackCode;
  return fail(STATUS_BY_CODE[code] ?? 422, code, textOf(r), { details });
}

function zodMessage(e: z.ZodError): string {
  // Paths and messages only — never the offending values.
  return e.issues
    .slice(0, 10)
    .map((i) => `${i.path.length > 0 ? i.path.join(".") : "(body)"}: ${i.message}`)
    .join("; ");
}

function parseWith<S extends z.ZodTypeAny>(schema: S, value: unknown): z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const paramsIssue = parsed.error.issues.some(({ path }) => path[0] === "params" ||
      (path[0] === "steps" && path[2] === "params"));
    throw new HttpError(400, paramsIssue ? "invalid_params" : "invalid_request", zodMessage(parsed.error));
  }
  return parsed.data;
}

// ── Body reading ────────────────────────────────────────────────────────────

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Read the body as a JSON object, bounded by `maxBytes` WHILE streaming: an
 * oversized declared Content-Length is refused before reading, and a stream
 * that crosses the cap mid-read is cancelled. JSON.parse only ever sees a
 * body that is within the cap. An empty body reads as `{}`.
 */
const JSON_CONTENT_TYPE_RE = /^application\/json\s*(;|$)/i;

function unsupportedMediaType(): HttpError {
  return new HttpError(415, "unsupported_media_type", "request body must be sent with Content-Type: application/json");
}

async function readJsonObject(request: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const n = Number(declared);
    if (!/^\d+$/.test(declared.trim()) || !Number.isSafeInteger(n)) {
      throw new HttpError(400, "invalid_request", "malformed Content-Length header");
    }
    if (n > maxBytes) throw new HttpError(413, "payload_too_large", `request body exceeds ${maxBytes} bytes`);
  }

  // Refuse a present, non-JSON Content-Type BEFORE buffering any of the body.
  const contentType = request.headers.get("content-type");
  if (contentType !== null && !JSON_CONTENT_TYPE_RE.test(contentType.trim())) throw unsupportedMediaType();

  const chunks: Uint8Array[] = [];
  let total = 0;
  if (request.body !== null) {
    const reader = request.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new HttpError(413, "payload_too_large", `request body exceeds ${maxBytes} bytes`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  if (total === 0) return {};
  // A body arrived with no Content-Type at all (the upfront check only sees a present header).
  if (contentType === null) throw unsupportedMediaType();

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new HttpError(400, "invalid_json", "request body is not valid UTF-8");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid_json", "request body is not valid JSON");
  }
  if (!isRecord(parsed)) throw new HttpError(400, "invalid_json", "request body must be a JSON object");
  if (containsReadOnlyKey(parsed)) throw new HttpError(400, READ_ONLY_REMOVED_CODE, READ_ONLY_REMOVED_MESSAGE);
  return parsed;
}

// ── Path matching ───────────────────────────────────────────────────────────

/** A decoded path parameter: starts alphanumeric, then a conservative id charset. */
const PARAM_RE = /^[A-Za-z0-9][A-Za-z0-9._:@~+-]*$/;

function decodeParam(raw: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "invalid_path", "path segment is not valid percent-encoding");
  }
  if (decoded.length === 0 || decoded.length > MAX_PATH_PARAM_LENGTH || !PARAM_RE.test(decoded)) {
    throw new HttpError(
      400,
      "invalid_path",
      `path parameter must be 1-${MAX_PATH_PARAM_LENGTH} characters of [A-Za-z0-9._:@~+-], starting alphanumeric`,
    );
  }
  return decoded;
}

interface RouteContext {
  peer?: HttpPeer;
  request: Request;
  params: Record<string, string>;
  url: URL;
}

type RouteHandler = (ctx: RouteContext) => Promise<Response>;

interface Route {
  /** Path pattern, e.g. `/v1/jobs/:id/wait`. */
  path: string;
  segments: string[];
  methods: Partial<Record<HttpMethod, RouteHandler>>;
}

function compileRoute(path: string, methods: Partial<Record<HttpMethod, RouteHandler>>): Route {
  return { path, segments: path.split("/").slice(1), methods };
}

function allowedMethods(route: Route): HttpMethod[] {
  return HTTP_METHODS.filter((m) => route.methods[m] !== undefined);
}

/** Match raw (still percent-encoded) segments against a route; decode + validate only the params. */
function matchRoute(route: Route, raw: readonly string[]): Record<string, string> | null {
  if (route.segments.length !== raw.length) return null;
  const params: Record<string, string> = {};
  const pending: Array<[string, string]> = [];
  for (let i = 0; i < raw.length; i++) {
    const pattern = route.segments[i] ?? "";
    const seg = raw[i] ?? "";
    if (pattern.startsWith(":")) {
      if (seg.length === 0) return null;
      pending.push([pattern.slice(1), seg]);
    } else if (pattern !== seg) {
      return null;
    }
  }
  // Decode only after the static shape matched, so an unknown path stays a 404.
  for (const [name, seg] of pending) params[name] = decodeParam(seg);
  return params;
}

// ── Decide containment helpers ──────────────────────────────────────────────

/**
 * Does the inline request carry a LOCAL media path anywhere the decision
 * parser would read one? Over-approximates on purpose (fail-closed): every
 * block under an item's `parts`, `input`, or `state` (array or single object)
 * that has a `path` key counts, whatever its `type`.
 */
function inlineItemsUseLocalPaths(items: readonly unknown[] | undefined): boolean {
  if (items === undefined) return false;
  for (const item of items) {
    if (!isRecord(item)) continue;
    for (const key of ["parts", "input", "state"] as const) {
      const v = item[key];
      const blocks: readonly unknown[] = Array.isArray(v) ? v : isRecord(v) ? [v] : [];
      if (blocks.some((b) => isRecord(b) && Object.hasOwn(b, "path"))) return true;
    }
  }
  return false;
}

// ── Reports ─────────────────────────────────────────────────────────────────

function jobReport(rt: Runtime, jobId: string): JobReport | undefined {
  const job = rt.jobStore.get(jobId);
  if (!job) return undefined;
  const r = job.result;
  return {
    jobId: job.id,
    adapter: job.adapter,
    ...(job.account && { account: job.account }),
    kind: job.kind,
    state: job.state,
    cwd: job.cwd,
    logPath: job.logPath,
    createdAt: job.createdAt,
    ...(job.finishedAt !== undefined ? { finishedAt: job.finishedAt } : {}),
    ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
    ...(job.usage !== undefined ? { usage: job.usage } : {}),
    ...(job.state !== "running" && r
      ? {
          result: {
            status: r.status,
            summary: r.summary,
            artifacts: [...r.artifacts],
            ...(r.cacheHit !== undefined ? { cacheHit: r.cacheHit } : {}),
            ...(r.artifactDigests !== undefined ? { artifactDigests: r.artifactDigests } : {}),
            raw: r.raw,
            ...(r.errorCode ? { errorCode: r.errorCode } : {}),
            ...(r.structuredOutput !== undefined ? { structuredOutput: r.structuredOutput } : {}),
          },
        }
      : {}),
  };
}

function profilesReport(rt: Runtime): ProfilesResponse {
  const config = loadRouterConfig(rt.routerConfigPath, pluginDefaults(discoverPlugins(rt.pluginDirs)));
  const profiles: ProfileReport[] = Object.values(config.profiles).map((p) => {
    const weights = p.targets.map((t) => effectiveWeight(t, config.weights));
    const total = weights.reduce((sum, w) => sum + (w > 0 ? w : 0), 0);
    const targets: ProfileTargetReport[] = p.targets.map((t, i) => {
      const w = weights[i] ?? 0;
      return {
        adapter: t.adapter,
        key: targetKey(t),
        ...(t.model !== undefined ? { model: t.model } : {}),
        ...(t.effort !== undefined ? { effort: t.effort } : {}),
        ...(t.kind !== undefined ? { kind: t.kind } : {}),
        ...(t.serviceTier !== undefined ? { serviceTier: t.serviceTier } : {}),
        effectiveWeight: w,
        targetShare: w > 0 && total > 0 ? w / total : 0,
      };
    });
    return {
      name: p.name,
      ...(p.description !== undefined ? { description: p.description } : {}),
      ...(p.kind !== undefined ? { kind: p.kind } : {}),
      targets,
    };
  });
  return { ok: true, routingMode: config.routingMode, weights: { ...config.weights }, profiles };
}

// ── Daemon call wrapper ─────────────────────────────────────────────────────

const DAEMON_NOT_CONFIGURED = "sdd session store is not configured for this API";

/** Do not expose session storage errors to clients. */
async function daemonCall<T>(label: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    if (e instanceof SessionError) throw new HttpError(e.code, e.reasonCode ?? "session_failed", e.message);
    log(redactSecrets(`http-api: daemon ${label} unreachable: ${e instanceof Error ? e.message : String(e)}`));
    throw new HttpError(503, "daemon_unavailable", `sdd daemon is unreachable for ${label}`);
  }
}

// ── Handler ─────────────────────────────────────────────────────────────────

const eventQuery = z.object({
  jobIds: z.string().transform(value => value.split(","))
    .pipe(z.array(z.string().max(MAX_PATH_PARAM_LENGTH).regex(PARAM_RE))).optional(),
  afterSeq: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().safe()).optional(),
  instanceId: z.string().min(1).max(MAX_PATH_PARAM_LENGTH).optional(),
}).strict();

function createEventsRoute({ runtime: { jobStore }, maxSseSubscribers = 32, sseKeepaliveMs = 15_000 }: HttpApiDeps): RouteHandler {
  if (!Number.isSafeInteger(maxSseSubscribers) || maxSseSubscribers < 1) throw new RangeError("invalid maxSseSubscribers");
  if (!Number.isSafeInteger(sseKeepaliveMs) || sseKeepaliveMs < 1 || sseKeepaliveMs > 2_147_483_647) {
    throw new RangeError("invalid sseKeepaliveMs");
  }
  let subscribers = 0;
  const encoder = new TextEncoder();
  return async ({ request, peer, url }) => {
    const params = Object.fromEntries(url.searchParams);
    if (Object.keys(params).length !== url.searchParams.size) {
      throw new HttpError(400, "invalid_request", "duplicate event query parameter");
    }
    const { jobIds, afterSeq, instanceId } = parseWith(eventQuery, params);
    const filter = jobIds && new Set(jobIds);
    if (subscribers >= maxSseSubscribers) return fail(429, "too_many_subscribers", "event stream limit reached");
    const { signal } = request;
    if (signal.aborted) return fail(499, "aborted", "request aborted");
    peer?.timeout?.(request, 0);
    let cleanup: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (text: string) => controller.enqueue(encoder.encode(text));
        const publish = (metadata: JobEvent) => {
          if (filter && !filter.has(metadata.jobId)) return;
          // JobStore publishes immutable metadata only. Never serialize a job report.
          send(`id: ${metadata.seq}\nevent: ${metadata.event}\ndata: ${JSON.stringify(metadata)}\n\n`);
        };
        // Snapshot and subscribe synchronously so no completion can fall between them.
        const changed = instanceId !== undefined && instanceId !== jobStore.instanceId;
        const replay = !changed && afterSeq !== undefined ? jobStore.eventsSince(afterSeq) : undefined;
        if (changed || replay?.overflow) {
          const data = { instanceId: jobStore.instanceId, reason: changed ? "instance_changed" : "overflow" };
          send(`event: reconcile\ndata: ${JSON.stringify(data)}\n\n`);
        } else {
          for (const event of replay?.events ?? []) publish(event);
        }
        send(": connected\n\n");
        const unsubscribe = jobStore.subscribe(publish);
        const timer = setInterval(() => send(": keepalive\n\n"), sseKeepaliveMs);
        subscribers++;
        let closed = false;
        const abort = () => {
          cleanup();
          controller.close();
        };
        cleanup = () => {
          if (closed) return;
          closed = true;
          signal.removeEventListener("abort", abort);
          clearInterval(timer);
          unsubscribe();
          subscribers--;
        };
        signal.addEventListener("abort", abort, { once: true });
      },
      cancel() { cleanup(); },
    });
    return new Response(stream, { headers: { ...BASE_HEADERS, "content-type": "text/event-stream; charset=utf-8" } });
  };
}

export function createHttpApiHandler(deps: HttpApiDeps): HttpApiHandler {
  // Every route executes on the daemon's own JobStore, whatever job plane the
  // injected runtime carries: an HTTP request is never forwarded to HTTP again.
  const rt = withLocalJobBackend(deps.runtime);
  const requestRuntime = (request: Request): Runtime => ({
    ...rt,
    prepareWake: async () => {
      if (!deps.wakes) throw new WakeError("worker_unavailable");
      return deps.wakes.binding(await verifyOrigin(request.headers.get("x-omni-conv-token")));
    },
  });
  const maxBodyBytes = deps.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new RangeError(`maxBodyBytes must be a positive integer, got ${maxBodyBytes}`);
  }
  const binaryPresent = deps.binaryPresent ?? ((bin: string) => Bun.which(bin) !== null);
  let version: string | undefined = deps.version;
  const services = [...(deps.services ?? DAEMON_SERVICE_NAMES)];


  const events = createEventsRoute(deps);
  const listJobsTool = createListJobsTool(rt);
  const waitTool = createWaitTool(rt);
  const cancelTool = createCancelTool(rt);

  const requireDaemon = (): HttpApiDaemonClient => {
    if (deps.daemon === undefined) throw new HttpError(503, "daemon_not_configured", DAEMON_NOT_CONFIGURED);
    return deps.daemon;
  };
  const body = (ctx: RouteContext) => readJsonObject(ctx.request, maxBodyBytes);
  const param = (ctx: RouteContext, name: string): string => {
    const v = ctx.params[name];
    if (v === undefined) throw new HttpError(500, "internal_error", "internal error");
    return v;
  };
  const refuseQuery = (ctx: RouteContext): void => {
    if ([...ctx.url.searchParams.keys()].length > 0) {
      throw new HttpError(400, "invalid_request", "this endpoint takes no query parameters");
    }
  };

  // ── Route handlers ──

  const accounts: RouteHandler = async ctx => {
    refuseQuery(ctx);
    try {
      return json(200, { ok: true, ...accountMetadata(rt.accountsConfigPath) });
    } catch {
      throw new HttpError(500, "accounts_error", "Cannot read account configuration");
    }
  };

  const switchAccount: RouteHandler = async ctx => {
    refuseQuery(ctx);
    const adapter = parseWith(accountNameSchema, param(ctx, "adapter"));
    const { account } = parseWith(z.strictObject({ account: accountNameSchema }), await body(ctx));
    try {
      useAccount(rt.accountsConfigPath, adapter, account);
    } catch (error) {
      if (error instanceof UnknownAccount) throw new HttpError(400, "unknown_account", "Unknown account");
      throw new HttpError(500, "accounts_error", "Cannot update account configuration");
    }
    return accounts(ctx);
  };

  const health: RouteHandler = async (ctx) => {
    refuseQuery(ctx);
    version ??= readVersion();
    const out: HealthResponse = { ok: true, apiVersion: HTTP_API_VERSION, instanceId: rt.jobStore.instanceId, version, services, endpoints };
    return json(200, out);
  };

  const overview: RouteHandler = async (ctx) => {
    refuseQuery(ctx);
    version ??= readVersion();
    const out: OverviewResponse = { ok: true, ...await buildOverview(rt, { version }) };
    return json(200, out);
  };

  const plugins: RouteHandler = async (ctx) => {
    refuseQuery(ctx);
    const report = inspectPlugins(rt.pluginDirs ?? []);
    // The CLI report contains arbitrary module errors, environment settings and command arguments.
    const out: PluginsResponse = {
      ok: true,
      dirs: report.dirs.map(redactSecrets),
      plugins: report.plugins.map(bundle => ({
        dir: redactSecrets(bundle.dir),
        name: redactSecrets(bundle.name),
        version: bundle.version && /^v?\d+(?:\.\d+)*$/.test(bundle.version) ? bundle.version : null,
        profiles: bundle.profiles.map(redactSecrets),
        billingTier: Object.fromEntries(
          Object.entries(bundle.billingTier).map(([name, tier]) => [redactSecrets(name), tier]),
        ),
        adapters: bundle.adapters.map(({ name, kinds, hasParamSchema, hasEstimateCost }) => ({
          name: redactSecrets(name),
          kinds: kinds.map(kind => /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/.test(kind) ? redactSecrets(kind) : "unknown"),
          hasParamSchema, hasEstimateCost,
        })),
      })),
      skipped: report.skipped.map(({ dir }) => ({ dir: redactSecrets(dir) })),
    };
    return json(200, out);
  };

  const adapters: RouteHandler = async (ctx) => {
    refuseQuery(ctx);
    const list: AdapterReport[] = listAdapters(rt).map((a) => {
      const bin = a.binary ?? a.name;
      return {
        name: a.name,
        binary: bin,
        binaryPresent: binaryPresent(bin),
        kinds: Object.keys(a.capabilities),
        ...(a.defaultKind !== undefined ? { defaultKind: a.defaultKind } : {}),
        capabilities: capabilityReports(a),
        modalities: { ...(a.modalities ?? {}) },
        supportsSessions: a.supportsSessions === true,
        supportsLimits: a.readLimits !== undefined && a.parseLimits !== undefined,
        supportsModels: hasModelDiscovery(a),
        effortLevels: a.effortLevels !== undefined ? [...a.effortLevels] : [],
      };
    });
    const out: AdaptersResponse = { ok: true, adapters: list };
    return json(200, out);
  };

  const profiles: RouteHandler = async (ctx) => {
    refuseQuery(ctx);
    return json(200, profilesReport(rt));
  };

  const gate: RouteHandler = async (ctx) => {
    const args: GateRequest = parseWith(gateRequestSchema, await body(ctx));
    const decision = await runGate(rt, args);
    return json(200, { ...decision, ok: true });
  };

  const decide: RouteHandler = async (ctx) => {
    const args: DecideRequest = parseWith(decideRequestSchema, await body(ctx));
    const usesLocalPaths =
      args.requestPath !== undefined || args.outputPath !== undefined || inlineItemsUseLocalPaths(args.items);
    if (usesLocalPaths && args.cwd === undefined) {
      throw new HttpError(
        400,
        "cwd_required",
        "decide: an explicit absolute `cwd` is required when requestPath, outputPath, or local media paths are used",
      );
    }
    const { cwd, ...toolArgs } = args;
    // No local path in the request → no containment root is consulted; the engine
    // still needs a cwd value, and only then is the daemon's own cwd passed through.
    const root = cwd ?? process.cwd();
    const tool = createDecideTool(rt, { ...deps.decide, cwd: () => root });
    return toolResponse(await tool.handler(toolArgs), { fallbackCode: "decide_failed" });
  };

  const wakeList: RouteHandler = async () => {
    if (!deps.wakes) return fail(503, "wake_unavailable", "worker_unavailable");
    return json(200, { ok: true, ...deps.wakes.list() });
  };
  const wakeMutation = (op: "add" | "retry"): RouteHandler => async ctx => {
    try {
      if (!deps.wakes) throw new WakeError("worker_unavailable");
      const origin = await verifyOrigin(ctx.request.headers.get("x-omni-conv-token"));
      const input = await body(ctx);
      const notifications = op === "add"
        ? deps.wakes.add(parseWith(z.strictObject({ jobIds: z.array(z.string().min(1)).min(1) }), input).jobIds, origin)
        : [deps.wakes.retry(parseWith(z.strictObject({ notificationId: z.string().min(1) }), input).notificationId, origin)];
      return json(200, { ok: true, notifications });
    } catch (e) {
      if (!(e instanceof WakeError)) throw e;
      return fail(422, "wake_unavailable", e.message, { details: { reason: e.reason } });
    }
  };

  const dispatch: RouteHandler = async (ctx) => {
    const args: DispatchRequest = parseWith(dispatchRequestSchema, await body(ctx));
    const { wait, waitTimeoutMs, callerDepth, idempotencyKey, ...toolArgs } = args;
    const dispatchTool = createDispatchTool(requestRuntime(ctx.request), { callerDepth, idempotencyKey });
    const r = await dispatchTool.handler(toolArgs);
    if (r.isError === true || wait !== true) return toolResponse(r, { okStatus: args.dryRun ? 200 : 202, fallbackCode: "dispatch_failed" });
    const started = r.structuredContent ?? {};
    const jobId = started.jobId;
    if (typeof jobId !== "string") throw new Error("dispatch tool returned no jobId");
    ctx.peer?.timeout?.(ctx.request, 0);
    await rt.jobStore.wait([jobId], waitTimeoutMs ?? MAX_HTTP_WAIT_MS, "all", ctx.request.signal);
    if (ctx.request.signal.aborted) throw new HttpError(499, "aborted", "request aborted");
    const job = jobReport(rt, jobId);
    const completed = job !== undefined && job.state !== "running";
    return json(completed ? 200 : 202, { ...started, message: textOf(r), ok: true, completed, ...(job ? { job } : {}) });
  };

  const jobsList: RouteHandler = async (ctx) => {
    const keys = [...ctx.url.searchParams.keys()];
    if (keys.some((k) => k !== "state") || ctx.url.searchParams.getAll("state").length > 1) {
      throw new HttpError(400, "invalid_request", "only a single `state` query parameter is accepted");
    }
    const raw = ctx.url.searchParams.get("state");
    const state = raw === null ? undefined : parseWith(jobStateQuery, raw);
    return toolResponse(await listJobsTool.handler(state === undefined ? {} : { state }), { fallbackCode: "list_jobs_failed" });
  };

  const unknownJob = (jobId: string): HttpError => new HttpError(404, "unknown_job", `unknown job id "${jobId}"`);

  const jobGet: RouteHandler = async (ctx) => {
    refuseQuery(ctx);
    const jobId = param(ctx, "id");
    const job = jobReport(rt, jobId);
    if (!job) throw unknownJob(jobId);
    return json(200, { ok: true, job });
  };

  const waitForJobs = async ({ request, peer }: RouteContext, args: JobsWaitRequest) => {
    peer?.timeout?.(request, 0);
    const result = await waitTool.handler(args, { signal: request.signal });
    if (request.signal.aborted) throw new HttpError(499, "aborted", "request aborted");
    return result;
  };

  const jobsWait: RouteHandler = async (ctx) => {
    refuseQuery(ctx);
    const args = parseWith(jobsWaitRequestSchema, await body(ctx));
    return toolResponse(await waitForJobs(ctx, args), { fallbackCode: "wait_failed" });
  };

  const jobWait: RouteHandler = async (ctx) => {
    const jobId = param(ctx, "id");
    const args: JobWaitRequest = parseWith(jobWaitRequestSchema, await body(ctx));
    if (!rt.jobStore.get(jobId)) throw unknownJob(jobId);
    const r = await waitForJobs(ctx, { jobIds: [jobId], ...args });
    const job = jobReport(rt, jobId);
    return toolResponse(
      { ...r, structuredContent: { ...(r.structuredContent ?? {}), ...(job ? { job } : {}) } },
      { fallbackCode: "wait_failed" },
    );
  };

  const jobCancel: RouteHandler = async (ctx) => {
    const jobId = param(ctx, "id");
    parseWith(emptyBodySchema, await body(ctx));
    if (!rt.jobStore.get(jobId)) throw unknownJob(jobId);
    return toolResponse(await cancelTool.handler({ jobId }), { fallbackCode: "cancel_failed" });
  };

  const ensemble: RouteHandler = async (ctx) => {
    const args: EnsembleRequest = parseWith(ensembleRequestSchema, await body(ctx));
    const { callerDepth, ...toolArgs } = args;
    return toolResponse(await createEnsembleTool(rt, callerDepth).handler(toolArgs), { fallbackCode: "ensemble_failed" });
  };

  const sessionTurn: RouteHandler = async (ctx) => {
    const sessionId = param(ctx, "id");
    const args: SessionTurnHttpRequest = parseWith(sessionTurnRequestSchema, await body(ctx));
    const daemon = requireDaemon();
    ctx.peer?.timeout?.(ctx.request, 0);
    const req: SessionTurnRequest = { ...args };
    const result = await daemonCall("session turn", () => daemon.sessionTurn(sessionId, req));
    const out: SessionTurnResponse = { ...result, ok: true, mode: "durable" };
    return json(200, out);
  };

  const sessionGet: RouteHandler = async (ctx) => {
    refuseQuery(ctx);
    const sessionId = param(ctx, "id");
    const daemon = requireDaemon();
    const state = await daemonCall("session status", () => daemon.getSessionState(sessionId));
    if (state === null) throw new HttpError(404, "unknown_session", `unknown session "${sessionId}"`);
    const out: SessionStateResponse = { ok: true, sessionId, state };
    return json(200, out);
  };

  const sessionDelete: RouteHandler = async (ctx) => {
    refuseQuery(ctx);
    const sessionId = param(ctx, "id");
    parseWith(emptyBodySchema, await body(ctx));
    const daemon = requireDaemon();
    await daemonCall("session close", () => daemon.closeSession(sessionId));
    return json(200, { ok: true, sessionId, closed: true });
  };


  const unsupported: RouteHandler = async (ctx) => {
    if (ctx.request.method === "POST") {
      try {
        await body(ctx);
      } catch (e) {
        if (e instanceof HttpError && e.code === READ_ONLY_REMOVED_CODE) throw e;
      }
    }
    return fail(501, "unsupported", "Workflow and signal execution has been retired");
  };

  const routes: Route[] = [
    compileRoute("/v1/health", { GET: health }),
    compileRoute("/v1/overview", { GET: overview }),
    compileRoute("/v1/plugins", { GET: plugins }),
    compileRoute("/v1/adapters", { GET: adapters }),
    compileRoute("/v1/accounts", { GET: accounts }),
    compileRoute("/v1/accounts/:adapter/use", { POST: switchAccount }),
    compileRoute("/v1/profiles", { GET: profiles }),
    compileRoute("/v1/gate", { POST: gate }),
    compileRoute("/v1/decide", { POST: decide }),
    compileRoute("/v1/wake/add", { POST: wakeMutation("add") }),
    compileRoute("/v1/wake/list", { GET: wakeList }),
    compileRoute("/v1/wake/retry", { POST: wakeMutation("retry") }),
    compileRoute("/v1/dispatch", { POST: dispatch }),
    compileRoute("/v1/events", { GET: events }),
    compileRoute("/v1/jobs", { GET: jobsList }),
    compileRoute("/v1/jobs/wait", { POST: jobsWait }),
    compileRoute("/v1/jobs/:id", { GET: jobGet }),
    compileRoute("/v1/jobs/:id/wait", { POST: jobWait }),
    compileRoute("/v1/jobs/:id/cancel", { POST: jobCancel }),
    compileRoute("/v1/ensemble", { POST: ensemble }),
    compileRoute("/v1/sessions/:id/turn", { POST: sessionTurn }),
    compileRoute("/v1/sessions/:id/turns", { POST: sessionTurn }),
    compileRoute("/v1/sessions/:id", { GET: sessionGet, DELETE: sessionDelete }),
    compileRoute("/v1/workflows/:id/start", { POST: unsupported }),
    compileRoute("/v1/workflows/:id", { GET: unsupported }),
    compileRoute("/v1/workflows/:id/signal", { POST: unsupported }),
  ];

  const journal = rt.jobStore.durable;
  if (journal) {
    const { serviceId } = journal;
    const scope = (ctx: RouteContext) => {
      refuseQuery(ctx);
      if (param(ctx, "service") !== serviceId) throw new HttpError(409, "wrong_service", "Dispatch service changed");
      return param(ctx, "key");
    };
    const report = (key: string) => {
      const row = journal.read(key);
      const base = { ok: true, serviceId, key, adapter: row?.adapter, jobId: row?.jobId };
      if (row?.stopped && (!row.jobId || row.result)) return json(200, { ...base, status: "cancelled" });
      if (row?.result) {
        const result = JSON.parse(row.result);
        if (result.status === "failed") result.reason = sanitizeErrorText(result.reason);
        return json(200, { ...result, ...base });
      }
      if (row?.jobId && rt.jobStore.get(row.jobId)?.state === "running") return json(202, { ...base, status: "running" });
      return json(200, { ...base, status: "unknown" });
    };
    routes.push(
      compileRoute("/v1/dispatches", { GET: async ctx => {
        refuseQuery(ctx);
        const adapters = listAdapters(rt).filter(a => binaryPresent(a.binary ?? a.name)).map(a => a.name);
        return json(200, { ok: true, serviceId, protocol: 2, adapters });
      } }),
      compileRoute("/v1/dispatches/:service/:key", {
        GET: async ctx => report(scope(ctx)),
        POST: async ctx => {
          const key = scope(ctx);
          const { waitTimeoutMs, ...args } = parseWith(durableRequest, await body(ctx));
          const reserved = journal.claim(key, args);
          if (reserved === "conflict") throw new HttpError(409, "idempotency_conflict", "Different request for this key");
          if (reserved === "claimed") {
            try {
              const tool = createDispatchTool(rt, { durableKey: key });
              const reply = await tool.handler(args);
              if (reply.isError) journal.refuse(key, sanitizeErrorText(textOf(reply)));
            } catch (error) {
              journal.refuse(key, sanitizeErrorText(String(error)));
            }
          }
          const row = journal.read(key);
          if (waitTimeoutMs && row?.jobId && !row.result && !row.stopped && rt.jobStore.get(row.jobId)?.state === "running") {
            await rt.jobStore.wait([row.jobId], waitTimeoutMs, "all", ctx.request.signal);
          }
          return report(key);
        },
      }),
      compileRoute("/v1/dispatches/:service/:key/cancel", { POST: async ctx => {
        const key = scope(ctx);
        parseWith(z.strictObject({}), await body(ctx));
        journal.stop(key);
        const row = journal.read(key)!;
        if (row.jobId && !row.result && rt.jobStore.get(row.jobId)?.state === "running") {
          await rt.jobStore.cancel(row.jobId);
        }
        // A missing process after a restart is not proof of a successful stop.
        const final = journal.read(key)!;
        return json(200, { ok: true, serviceId, key, cancelled: !final.jobId || final.result !== null });
      } }),
    );
  }
  const endpoints: HttpApiEndpoint[] = routes.flatMap((r) => allowedMethods(r).map((method) => ({ method, path: r.path })));

  async function route(request: Request, url: URL, peer?: HttpPeer): Promise<Response> {
    const raw = url.pathname.split("/").slice(1);
    for (const r of routes) {
      const params = matchRoute(r, raw);
      if (params === null) continue;
      const allowed = allowedMethods(r);
      const handler = isHttpMethod(request.method) ? r.methods[request.method] : undefined;
      if (handler === undefined) {
        throw new HttpError(405, "method_not_allowed", `${request.method} is not allowed on ${r.path}`, {
          allow: allowed.join(", "),
        });
      }
      return await handler({ request, params, url, peer });
    }
    throw new HttpError(404, "not_found", "unknown /v1 endpoint");
  }

  return {
    async handle(request: Request, peer?: HttpPeer): Promise<Response | null> {
      let url: URL;
      try {
        url = new URL(request.url);
      } catch {
        return null;
      }
      try {
        if (url.pathname === "/mcp") {
          if (!localHeaders(request.headers)) return remoteClientRefused();
          const token = deps.mcpToken ?? process.env.SDD_MCP_TOKEN;
          const provided = Buffer.from(request.headers.get("authorization") ?? "");
          const expected = Buffer.from(`Bearer ${token}`);
          if (!token?.trim() || provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
            return fail(401, "unauthorized", "MCP bearer token required", { headers: { "www-authenticate": "Bearer" } });
          }
          if (request.method !== "POST") return fail(405, "method_not_allowed", "POST required", { headers: { allow: "POST" } });
          const parsedBody = await readJsonObject(request, maxBodyBytes);
          const server = createHttpMcpServer(requestRuntime(request), parsedBody);
          const transport = new WebStandardStreamableHTTPServerTransport({
            sessionIdGenerator: undefined, enableJsonResponse: true,
          });
          peer?.timeout?.(request, 0);
          try {
            await server.connect(transport);
            return await transport.handleRequest(request, { parsedBody });
          } finally {
            await server.close();
          }
        }
        if (!url.pathname.startsWith(HTTP_API_PREFIX)) return null;
        return await route(request, url, peer);
      } catch (e) {
        if (e instanceof HttpError) return fail(e.status, e.code, e.message, { headers: e.headers });
        log(redactSecrets(`http-api: ${request.method} ${url.pathname} failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`));
        return fail(500, "internal_error", "internal error");
      }
    },
  };
}

// ── Stateless HTTP /mcp smoke check ─────────────────────────────────────────

export type McpTokenSource = "env" | "env_file" | "launch_agent" | "missing";

export interface ResolvedMcpToken {
  token: string | null;
  source: McpTokenSource;
}

export interface ResolveLocalMcpTokenOptions {
  env?: Readonly<Record<string, string | undefined>>;
  envFilePath?: string;
  launchAgentPlistPath?: string;
}

export interface McpCheckStepResult {
  ok: boolean;
  status?: number;
  sessionIdHeader: boolean;
  error?: string;
}

export interface McpInitializeCheck extends McpCheckStepResult {
  serverName?: string;
  serverVersion?: string;
  protocolVersion?: string;
}

export interface McpToolsListCheck extends McpCheckStepResult {
  toolCount?: number;
  tools?: string[];
}

export interface McpCheckResult {
  ok: boolean;
  endpoint: string;
  tokenSource: McpTokenSource;
  stateless: boolean;
  initialize: McpInitializeCheck;
  toolsList: McpToolsListCheck;
  error?: string;
}

export interface CheckMcpEndpointOptions extends ResolveLocalMcpTokenOptions {
  /** Base daemon URL, e.g. `http://127.0.0.1:9080`. Defaults to `defaultDaemonConfig(env).workerUrl`. */
  workerUrl?: string;
  /** Explicit bearer token override (tests). */
  token?: string;
  /** Per-request timeout in ms. Default 5000. */
  timeoutMs?: number;
  /** Custom fetch implementation (tests). */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}

const MCP_DOTENV_TOKEN_RE = /^\s*(?:export\s+)?SDD_MCP_TOKEN\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/;
const MCP_PLIST_TOKEN_RE = /<key>SDD_MCP_TOKEN<\/key>\s*<string>([^<]*)<\/string>/;

function readOwnerFile(path: string): string | null {
  try {
    const lst = lstatSync(path);
    if (!lst.isFile() || lst.isSymbolicLink()) return null;
    if (process.getuid && lst.uid !== process.getuid()) return null;
    if (lst.mode & 0o022) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function unescapeXml(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

/**
 * Resolve the local `SDD_MCP_TOKEN` from (1) environment, (2) owner-only
 * `${XDG_CONFIG_HOME:-~/.config}/sdd/.env`, or (3) the macOS worker
 * LaunchAgent plist. Never throws.
 */
export function resolveLocalMcpToken(opts: ResolveLocalMcpTokenOptions = {}): ResolvedMcpToken {
  const env = opts.env ?? process.env;
  const fromEnv = env.SDD_MCP_TOKEN?.trim();
  if (fromEnv) return { token: fromEnv, source: "env" };

  const home = env.HOME && isAbsolute(env.HOME) ? env.HOME : homedir();
  const xdgConfig = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, ".config");
  const envFile = opts.envFilePath ?? join(xdgConfig, "sdd", ".env");
  const dotenvRaw = readOwnerFile(envFile);
  if (dotenvRaw !== null) {
    for (const line of dotenvRaw.split(/\r?\n/)) {
      const m = MCP_DOTENV_TOKEN_RE.exec(line);
      if (!m) continue;
      const val = (m[1] ?? m[2] ?? m[3] ?? "").trim();
      if (val.length > 0) return { token: val, source: "env_file" };
    }
  }

  const plistPath = opts.launchAgentPlistPath ?? join(home, "Library", "LaunchAgents", "dev.ryanthedev.sdd.worker.plist");
  const plistRaw = readOwnerFile(plistPath);
  if (plistRaw !== null) {
    const m = MCP_PLIST_TOKEN_RE.exec(plistRaw);
    if (m) {
      const val = unescapeXml(m[1] ?? "").trim();
      if (val.length > 0) return { token: val, source: "launch_agent" };
    }
  }

  return { token: null, source: "missing" };
}

function extractRpcError(status: number, body: unknown, fallback: string): string {
  if (isRecord(body)) {
    if (typeof body.error === "string" && body.error.length > 0) return sanitizeErrorText(body.error);
    if (isRecord(body.error) && typeof body.error.message === "string" && body.error.message.length > 0) {
      return sanitizeErrorText(body.error.message);
    }
  }
  return sanitizeErrorText(fallback || `HTTP ${status}`);
}

/**
 * Probe a live stateless Streamable HTTP `/mcp` endpoint with `initialize` +
 * `tools/list` using the local bearer token. Never leaks the token in results.
 */
export async function checkMcpEndpoint(opts: CheckMcpEndpointOptions = {}): Promise<McpCheckResult> {
  const env = opts.env ?? process.env;
  const baseUrl = opts.workerUrl ?? defaultDaemonConfig(env).workerUrl;
  const endpoint = `${trimBase(baseUrl)}/mcp`;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const doFetch = opts.fetch ?? globalThis.fetch;

  const resolved: ResolvedMcpToken = opts.token !== undefined
    ? { token: opts.token.trim() || null, source: opts.token.trim() ? "env" : "missing" }
    : resolveLocalMcpToken(opts);

  if (resolved.token === null) {
    const msg = "SDD_MCP_TOKEN not found in environment, ~/.config/sdd/.env, or LaunchAgent plist";
    return {
      ok: false,
      endpoint,
      tokenSource: "missing",
      stateless: false,
      initialize: { ok: false, sessionIdHeader: false, error: msg },
      toolsList: { ok: false, sessionIdHeader: false, error: "skipped" },
      error: msg,
    };
  }

  const token = resolved.token;
  const postRpc = async (
    id: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<{ ok: true; status: number; sessionIdHeader: boolean; result: unknown } | { ok: false; status?: number; sessionIdHeader: boolean; error: string }> => {
    let res: Response;
    try {
      res = await doFetch(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      return {
        ok: false,
        sessionIdHeader: false,
        error: sanitizeErrorText(e instanceof Error ? e.message : String(e)),
      };
    }

    const sessionIdHeader = res.headers.has("mcp-session-id");
    let rawText = "";
    try {
      rawText = await res.text();
    } catch (e) {
      return {
        ok: false,
        status: res.status,
        sessionIdHeader,
        error: sanitizeErrorText(e instanceof Error ? e.message : String(e)),
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return {
        ok: false,
        status: res.status,
        sessionIdHeader,
        error: sanitizeErrorText(res.ok ? "non-JSON response from /mcp" : `HTTP ${res.status}: ${rawText || res.statusText}`),
      };
    }

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        sessionIdHeader,
        error: `HTTP ${res.status}: ${extractRpcError(res.status, parsed, res.statusText)}`,
      };
    }

    if (!isRecord(parsed)) {
      return { ok: false, status: res.status, sessionIdHeader, error: "invalid JSON-RPC response" };
    }
    if (parsed.error !== undefined) {
      return {
        ok: false,
        status: res.status,
        sessionIdHeader,
        error: extractRpcError(res.status, parsed, "JSON-RPC error"),
      };
    }
    return { ok: true, status: res.status, sessionIdHeader, result: parsed.result };
  };

  const initRpc = await postRpc(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "sdd-check-mcp", version: readVersion() },
  });

  if (!initRpc.ok) {
    return {
      ok: false,
      endpoint,
      tokenSource: resolved.source,
      stateless: !initRpc.sessionIdHeader,
      initialize: {
        ok: false,
        ...(initRpc.status !== undefined ? { status: initRpc.status } : {}),
        sessionIdHeader: initRpc.sessionIdHeader,
        error: initRpc.error,
      },
      toolsList: { ok: false, sessionIdHeader: false, error: "skipped" },
      error: initRpc.error,
    };
  }

  const initResult = isRecord(initRpc.result) ? initRpc.result : {};
  const serverInfo = isRecord(initResult.serverInfo) ? initResult.serverInfo : {};
  const initialize: McpInitializeCheck = {
    ok: true,
    status: initRpc.status,
    sessionIdHeader: initRpc.sessionIdHeader,
    ...(typeof serverInfo.name === "string" ? { serverName: serverInfo.name } : {}),
    ...(typeof serverInfo.version === "string" ? { serverVersion: serverInfo.version } : {}),
    ...(typeof initResult.protocolVersion === "string" ? { protocolVersion: initResult.protocolVersion } : {}),
  };

  const listRpc = await postRpc(2, "tools/list", {});
  let toolsList: McpToolsListCheck;
  if (!listRpc.ok) {
    toolsList = {
      ok: false,
      ...(listRpc.status !== undefined ? { status: listRpc.status } : {}),
      sessionIdHeader: listRpc.sessionIdHeader,
      error: listRpc.error,
    };
  } else {
    const listResult = isRecord(listRpc.result) ? listRpc.result : {};
    if (!Array.isArray(listResult.tools)) {
      toolsList = {
        ok: false,
        status: listRpc.status,
        sessionIdHeader: listRpc.sessionIdHeader,
        error: "tools/list response missing tools array",
      };
    } else {
      const tools = listResult.tools.flatMap((t) => (isRecord(t) && typeof t.name === "string" ? [t.name] : []));
      toolsList = {
        ok: true,
        status: listRpc.status,
        sessionIdHeader: listRpc.sessionIdHeader,
        toolCount: tools.length,
        tools,
      };
    }
  }

  const stateless = !initialize.sessionIdHeader && !toolsList.sessionIdHeader;
  const ok = initialize.ok && toolsList.ok && stateless;
  const error = ok
    ? undefined
    : toolsList.error ?? (!stateless ? "endpoint returned Mcp-Session-Id header; expected stateless MCP" : "MCP check failed");

  return {
    ok,
    endpoint,
    tokenSource: resolved.source,
    stateless,
    initialize,
    toolsList,
    ...(error !== undefined ? { error } : {}),
  };
}
