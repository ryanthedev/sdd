import type { DecisionBatchOutcome } from "../decisions/engine.ts";
import type { DecisionResponse } from "../decisions/types.ts";
import type { GateDecision } from "../lib/credit-policy.ts";
import type { SpendPreview } from "../lib/spend-guard.ts";
import type { WaitResult } from "../lib/jobs.ts";
import type {
  AccountsResponse, AdaptersResponse, DecideRequest, DispatchRequest, EnsembleRequest, GateRequest, HealthResponse,
  HttpMethod, JobReport, JobWaitRequest, JobsWaitRequest, OverviewResponse, PluginsResponse, ProfilesResponse, SessionStateResponse, SessionTurnHttpRequest,
  SessionTurnResponse, WorkflowStartRequest, WorkflowStartResponse, WorkflowStatusResponse,
} from "./http-api.ts";

export type { AdapterCapabilityReport, AdapterReport, AdaptersResponse, DispatchRequest, WorkflowDispatchStepRequest, WorkflowStartRequest, WorkflowStatusResponse } from "./http-api.ts";

export interface WakeResponse {
  ok: true;
  notifications: import("./wakes.ts").Wake[];
  error?: string | null;
}

interface ToolResponse {
  ok: true;
  message: string;
}

export type GateResponse = GateDecision & { ok: true };
export type DecideResponse = ToolResponse & (
  | (DecisionResponse & Omit<Extract<DecisionBatchOutcome, { dryRun: false }>, "response"> & { timedOut?: true })
  | (Extract<DecisionBatchOutcome, { dryRun: true }> & { calibration: "native"; results: []; usage: DecisionResponse["usage"] })
);
export type DispatchResponse = ToolResponse & { account?: string } & (
  | ({ dryRun: true; adapter: string; kind?: string } & SpendPreview)
  | {
      dryRun?: false;
      origin?: string;
      notificationId?: string;
      jobId: string;
      adapter: string;
      profile?: string;
      model?: string;
      effort?: string;
      kind?: string;
      routedFrom?: string;
      routeReason?: string;
      completed?: boolean;
      job?: JobReport;
    }
);
export interface JobsResponse extends ToolResponse {
  jobs: Array<Omit<JobReport, "result" | "finishedAt"> & { durationMs: number; summary?: string; errorCode?: string }>;
}
export interface JobResponse {
  ok: true;
  job: JobReport;
}
interface ResultSummary {
  account?: string;
  jobId: string;
  adapter: string;
  status: string;
  summary: string;
  logPath: string;
  errorCode?: string;
}
export interface JobWaitResponse extends ToolResponse, WaitResult {
  job?: JobReport;
  results: Array<ResultSummary & { kind: string; artifacts: string[] }>;
}
export interface JobCancelResponse extends ToolResponse {
  jobId: string;
  cancelled: boolean;
}
export interface EnsembleResponse extends ToolResponse {
  done: string[];
  stillRunning: string[];
  dispatchErrors: Array<{ adapter: string; error: string }>;
  results: Array<ResultSummary & { verdict?: string }>;
}
export interface SessionCloseResponse {
  ok: true;
  sessionId: string;
  closed: true;
}
export interface WorkflowSignalResponse {
  ok: true;
  runId: string;
  signal: string;
}

export interface EventsUrlOptions {
  jobIds?: readonly string[];
  afterSeq?: number;
  instanceId?: string;
}

export interface RequestOptions {
  /** Aborts the HTTP request (in addition to the client's transport deadline). */
  signal?: AbortSignal;
}

export interface ListJobsOptions {
  /** Server-side lifecycle filter (`GET /v1/jobs?state=`). */
  state?: "running" | "done" | "failed";
}

export interface SddHttpClient {
  eventsUrl(opts?: EventsUrlOptions): string;
  waitJobs(req: JobsWaitRequest, opts?: RequestOptions): Promise<JobWaitResponse>;
  overview(opts?: RequestOptions): Promise<OverviewResponse>;
  plugins(opts?: RequestOptions): Promise<PluginsResponse>;
  health(opts?: RequestOptions): Promise<HealthResponse>;
  accounts(opts?: RequestOptions): Promise<AccountsResponse>;
  useAccount(adapter: string, account: string, opts?: RequestOptions): Promise<AccountsResponse>;
  adapters(): Promise<AdaptersResponse>;
  profiles(): Promise<ProfilesResponse>;
  gate(req: GateRequest): Promise<GateResponse>;
  decide(req: DecideRequest): Promise<DecideResponse>;
  dispatch(req: DispatchRequest, originToken?: string): Promise<DispatchResponse>;
  wakeAdd(jobIds: string[], originToken?: string): Promise<WakeResponse>;
  wakeList(): Promise<WakeResponse>;
  wakeRetry(notificationId: string, originToken?: string): Promise<WakeResponse>;
  listJobs(opts?: ListJobsOptions): Promise<JobsResponse>;
  getJob(id: string): Promise<JobResponse>;
  waitJob(id: string, opts?: JobWaitRequest): Promise<JobWaitResponse>;
  cancelJob(id: string): Promise<JobCancelResponse>;
  ensemble(req: EnsembleRequest): Promise<EnsembleResponse>;
  sessionTurn(id: string, req: SessionTurnHttpRequest): Promise<SessionTurnResponse>;
  sessionStatus(id: string): Promise<SessionStateResponse>;
  sessionClose(id: string): Promise<SessionCloseResponse>;
  workflowStart(id: string, req: WorkflowStartRequest): Promise<WorkflowStartResponse>;
  workflowStatus(id: string): Promise<WorkflowStatusResponse>;
  workflowSignal(id: string, name: string, payload?: unknown): Promise<WorkflowSignalResponse>;
}

export interface SddHttpClientOptions {
  baseUrl?: string;
  /** Transport deadline, independent of server-side job waits. Defaults to 11 minutes. */
  timeoutMs?: number;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

export class SddHttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly body: unknown) {
    super(message);
    this.name = "SddHttpError";
  }
}

function loopbackOrigin(value: string): string {
  const url = new URL(value);
  if (!/^https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?\/?$/i.test(value)
    || !(url.hostname === "localhost" || url.hostname === "[::1]" || url.hostname.startsWith("127."))
    || url.port === "0") {
    throw new TypeError("Expected an HTTP(S) loopback origin without credentials, path, query or fragment");
  }
  return url.origin;
}

function defaultUrl(): string {
  const env = typeof process === "undefined" ? {} : process.env;
  if (env.SDD_DAEMON_URL !== undefined) return loopbackOrigin(env.SDD_DAEMON_URL);
  const host = env.SDD_DAEMON_HOST ?? "127.0.0.1";
  const port = env.SDD_WORKER_PORT ?? "9080";
  if (!/^\d+$/.test(port)) throw new TypeError("Invalid SDD_WORKER_PORT");
  return loopbackOrigin(`http://${host === "::1" ? "[::1]" : host}:${port}`);
}

export const DEFAULT_SDD_HTTP_URL = defaultUrl();

function segment(id: string): string {
  // URL parsers normalize dot segments even when percent-encoded.
  if (!id.trim() || id === "." || id === "..") throw new TypeError("Invalid path ID");
  return encodeURIComponent(id);
}

async function httpError(response: Response): Promise<SddHttpError> {
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    body = text;
  }
  const fields = body && typeof body === "object" ? body : {};
  const code = "code" in fields && typeof fields.code === "string" ? fields.code : "http_error";
  const message = "error" in fields && typeof fields.error === "string" ? fields.error
    : text || response.statusText || `HTTP ${response.status}`;
  return new SddHttpError(response.status, code, message, body);
}

export function createSddHttpClient(opts: SddHttpClientOptions = {}): SddHttpClient {
  const origin = loopbackOrigin(opts.baseUrl ?? DEFAULT_SDD_HTTP_URL);
  const send = opts.fetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 660_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError("timeoutMs must be an integer between 1 and 2147483647");
  }

  async function request<T>(method: HttpMethod, path: string, body?: object, opts: RequestOptions = {}, token?: string): Promise<T> {
    const deadline = AbortSignal.timeout(timeoutMs);
    const response = await send(`${origin}/v1/${path}`, {
      method,
      redirect: "manual",
      signal: opts.signal === undefined ? deadline : AbortSignal.any([deadline, opts.signal]),
      ...(body === undefined ? {} : {
        headers: { "content-type": "application/json", ...(token && { "x-omni-conv-token": token }) },
        body: JSON.stringify(body),
      }),
    });
    if (!response.ok) throw await httpError(response);
    const result = JSON.parse(await response.text());
    if (result?.ok !== true) throw new TypeError("Invalid SDD success response");
    return result;
  }

  return {
    overview: opts => request("GET", "overview", undefined, opts),
    plugins: opts => request("GET", "plugins", undefined, opts),
    health: opts => request("GET", "health", undefined, opts),
    accounts: opts => request("GET", "accounts", undefined, opts),
    useAccount: async (adapter, account, opts) => request("POST", `accounts/${segment(adapter)}/use`, { account }, opts),
    adapters: () => request("GET", "adapters"),
    profiles: () => request("GET", "profiles"),
    gate: req => request("POST", "gate", req),
    decide: req => request("POST", "decide", req),
    dispatch: (req, token) => request("POST", "dispatch", req, {}, req.wakeOrigin ? token : undefined),
    wakeAdd: (jobIds, token) => request("POST", "wake/add", { jobIds }, {}, token),
    wakeList: () => request("GET", "wake/list"),
    wakeRetry: (notificationId, token) => request("POST", "wake/retry", { notificationId }, {}, token),
    eventsUrl({ jobIds, afterSeq, instanceId } = {}) {
      const url = new URL("/v1/events", origin);
      if (jobIds !== undefined) url.searchParams.set("jobIds", jobIds.join(","));
      if (afterSeq !== undefined) url.searchParams.set("afterSeq", String(afterSeq));
      if (instanceId !== undefined) url.searchParams.set("instanceId", instanceId);
      return url.href;
    },
    waitJobs: (req, opts) => request("POST", "jobs/wait", req, opts),
    listJobs: ({ state } = {}) => request("GET", state === undefined ? "jobs" : `jobs?state=${encodeURIComponent(state)}`),
    getJob: async id => request("GET", `jobs/${segment(id)}`),
    waitJob: async (id, opts = {}) => request("POST", `jobs/${segment(id)}/wait`, opts),
    cancelJob: async id => request("POST", `jobs/${segment(id)}/cancel`, {}),
    ensemble: req => request("POST", "ensemble", req),
    sessionTurn: async (id, req) => request("POST", `sessions/${segment(id)}/turn`, req),
    sessionStatus: async id => request("GET", `sessions/${segment(id)}`),
    sessionClose: async id => request("DELETE", `sessions/${segment(id)}`),
    workflowStart: async (id, req) => request("POST", `workflows/${segment(id)}/start`, req),
    workflowStatus: async id => request("GET", `workflows/${segment(id)}`),
    workflowSignal: async (id, name, payload) => request("POST", `workflows/${segment(id)}/signal`, { name, payload }),
  };
}
