/**
 * `sdd wait [--any] [--timeout-ms N] [--json] [--url <url>] <jobId...>` — block
 * on daemon jobs over the loopback `/v1` HTTP API.
 *
 * One server wait is bounded (`POST /v1/jobs/wait` caps `timeoutMs` at 10 min),
 * so this loops over bounded chunks until the jobs finish or the overall
 * `--timeout-ms` deadline passes — a chunk that ends with jobs still running
 * is never reported as the final answer. Without `--timeout-ms` it waits
 * until the jobs finish.
 *
 * The daemon's JobStore lives in memory, so a restarted daemon no longer knows
 * the ids. The daemon's `instanceId` (GET /v1/health) is read first and checked
 * again before an unknown id or a failed request is interpreted, so a restart
 * is reported as a restart, not as an unknown job.
 *
 * Exit codes: 0 all returned jobs done · 1 at least one returned job failed ·
 * 2 usage error, unknown job id, daemon unavailable or restarted · 124 the
 * overall timeout expired while jobs were still running.
 */
import { parseArgs } from "node:util";
import type { JobWaitResponse, SddHttpClient } from "../daemon/http-client.ts";

export const WAIT_ARGS = "[--any] [--timeout-ms N] [--json] [--url <url>] <jobId...>";

export const WAIT_EXIT_DONE = 0;
export const WAIT_EXIT_FAILED = 1;
export const WAIT_EXIT_USAGE = 2;
export const WAIT_EXIT_TIMEOUT = 124;

/** Server-side cap on one `POST /v1/jobs/wait` (MAX_HTTP_WAIT_MS). */
const MAX_CHUNK_MS = 600_000;
const DEFAULT_CHUNK_MS = 60_000;
const DEFAULT_CHUNK_GRACE_MS = 5_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 5_000;
const SUMMARY_TEXT_MAX = 300;

export interface WaitIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

/** Injectable seams so tests never open a socket or sleep. */
export interface WaitCliDeps {
  /** Build the HTTP client. `baseUrl` is `--url` when given. Throws TypeError on a non-loopback URL. */
  createClient(baseUrl: string | undefined): Promise<SddHttpClient>;
  /** Clock for the overall deadline. */
  now(): number;
  /** Max length of one server wait chunk (clamped to 1..600000 ms). */
  chunkMs: number;
  /**
   * How long past a chunk's own timeout to wait for the server's reply before
   * aborting the request, so a stalled daemon cannot hold the CLI past its
   * overall deadline by the client's 11-minute transport limit.
   */
  chunkGraceMs: number;
  /**
   * Cap on one `GET /v1/health` (the initial read and every restart check).
   * With `--timeout-ms` it is further capped by the time left before the
   * overall deadline.
   */
  healthTimeoutMs: number;
}

export const DEFAULT_WAIT_CLI_DEPS: WaitCliDeps = {
  async createClient(baseUrl) {
    // Imported lazily: http-client resolves SDD_DAEMON_URL at module load, and
    // nothing but this command should pay (or fail on) that.
    const { createSddHttpClient } = await import("../daemon/http-client.ts");
    return createSddHttpClient(baseUrl === undefined ? {} : { baseUrl });
  },
  now: () => Date.now(),
  chunkMs: DEFAULT_CHUNK_MS,
  chunkGraceMs: DEFAULT_CHUNK_GRACE_MS,
  healthTimeoutMs: DEFAULT_HEALTH_TIMEOUT_MS,
};

type Outcome = "done" | "failed" | "timeout" | "unknown_job" | "daemon_unavailable" | "daemon_restarted" | "invalid_request";

interface ParsedWaitArgs {
  jobIds: string[];
  mode: "all" | "any";
  timeoutMs?: number;
  json: boolean;
  url?: string;
}

function parse(argv: readonly string[]): ParsedWaitArgs {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      any: { type: "boolean" },
      "timeout-ms": { type: "string" },
      json: { type: "boolean" },
      url: { type: "string" },
    },
  });
  const jobIds = positionals.map((id) => id.trim());
  if (jobIds.length === 0) throw new Error("missing required argument <jobId...>");
  if (jobIds.some((id) => id.length === 0)) throw new Error("<jobId> must not be empty");
  let timeoutMs: number | undefined;
  const raw = values["timeout-ms"];
  if (raw !== undefined) {
    timeoutMs = Number(raw);
    if (!/^\d+$/.test(raw) || timeoutMs < 1 || timeoutMs > Number.MAX_SAFE_INTEGER) {
      throw new Error("--timeout-ms must be a positive integer");
    }
  }
  return {
    jobIds,
    mode: values.any === true ? "any" : "all",
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    json: values.json === true,
    ...(values.url !== undefined ? { url: values.url } : {}),
  };
}

function messageOf(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 512);
}

/** An HTTP error reply (SddHttpError, matched structurally) that is not a 5xx: the request itself was refused. */
function clientRefusal(e: unknown): { status: number; code: string } | undefined {
  if (!(e instanceof Error) || e.name !== "SddHttpError") return undefined;
  if (!("status" in e) || typeof e.status !== "number" || e.status >= 500) return undefined;
  const code = "code" in e && typeof e.code === "string" ? e.code : "http_error";
  return { status: e.status, code };
}

function resultLines(res: JobWaitResponse): string {
  const head = `done: ${res.done.length}, stillRunning: ${res.stillRunning.length}, unknown: ${res.unknown.length}`;
  const lines = res.results.map(
    (r) => `- ${r.jobId} [${r.adapter}/${r.kind}] ${r.status}: ${r.summary.replace(/\s+/g, " ").slice(0, SUMMARY_TEXT_MAX)}`,
  );
  return lines.length > 0 ? `${head}\n${lines.join("\n")}` : head;
}

export async function runWait(argv: readonly string[], io: WaitIo, deps: WaitCliDeps = DEFAULT_WAIT_CLI_DEPS): Promise<number> {
  let args: ParsedWaitArgs;
  try {
    args = parse(argv);
  } catch (e) {
    io.stderr(`sdd wait: ${messageOf(e)}\nUsage: sdd wait ${WAIT_ARGS}\n`);
    return WAIT_EXIT_USAGE;
  }
  let client: SddHttpClient;
  try {
    client = await deps.createClient(args.url);
  } catch (e) {
    io.stderr(`sdd wait: invalid daemon URL: ${messageOf(e)}\n`);
    return WAIT_EXIT_USAGE;
  }

  const chunkMs = Math.min(Math.max(Math.trunc(deps.chunkMs), 1), MAX_CHUNK_MS);
  let instanceId: string | undefined;
  let last: JobWaitResponse | undefined;

  const finish = (outcome: Outcome, code: number, message?: string): number => {
    if (message !== undefined) io.stderr(`sdd wait: ${message}\n`);
    if (args.json) {
      io.stdout(
        `${JSON.stringify(
          {
            ok: code === WAIT_EXIT_DONE,
            outcome,
            exitCode: code,
            ...(instanceId !== undefined ? { instanceId } : {}),
            ...(message !== undefined ? { error: message } : {}),
            done: last?.done ?? [],
            stillRunning: last?.stillRunning ?? (outcome === "timeout" ? args.jobIds : []),
            unknown: last?.unknown ?? [],
            results: last?.results ?? [],
          },
          null,
          2,
        )}\n`,
      );
    } else if (last !== undefined) {
      io.stdout(`${resultLines(last)}\n`);
    }
    return code;
  };

  // The overall deadline starts before the first request, so no request —
  // the initial health read included — can hold the CLI past --timeout-ms.
  const deadline = args.timeoutMs !== undefined ? deps.now() + args.timeoutMs : undefined;
  const remainingMs = (): number | undefined => (deadline === undefined ? undefined : deadline - deps.now());
  const pastDeadline = (): boolean => deadline !== undefined && deps.now() >= deadline;
  /**
   * Abort budget for one request: `cap`, strictly bounded by the time left before
   * the deadline. `boundedByDeadline` is true whenever the overall deadline is
   * what capped this timer — so if `signal.aborted` fires a fraction of a ms
   * before `Date.now()` ticks over `deadline` (monotonic vs wall-clock jitter on
   * Linux), we still classify the abort as the overall timeout rather than an
   * unavailable daemon.
   */
  const requestSignal = (cap: number): { ms: number; signal: AbortSignal; boundedByDeadline: boolean } => {
    const left = remainingMs();
    const boundedByDeadline = left !== undefined && left <= cap;
    const ms = Math.max(1, left === undefined ? cap : Math.min(cap, left));
    return { ms, signal: AbortSignal.timeout(ms), boundedByDeadline };
  };
  const healthCap = Math.max(1, Math.trunc(deps.healthTimeoutMs));
  const timedOut = (detail: string): number =>
    finish("timeout", WAIT_EXIT_TIMEOUT, `timed out after ${args.timeoutMs}ms (${detail})`);

  /** Re-read health after a surprise: a changed instanceId means the daemon restarted. */
  const restartCheck = async (): Promise<{ outcome: Outcome; code: number; message: string } | undefined> => {
    const req = requestSignal(healthCap);
    try {
      const h = await client.health({ signal: req.signal });
      if (h.instanceId !== instanceId) {
        return {
          outcome: "daemon_restarted",
          code: WAIT_EXIT_USAGE,
          message: `sdd daemon restarted (instance ${instanceId} → ${h.instanceId}); its in-memory jobs are gone`,
        };
      }
      return undefined;
    } catch (e) {
      if (pastDeadline() || (req.boundedByDeadline && req.signal.aborted)) {
        return {
          outcome: "timeout",
          code: WAIT_EXIT_TIMEOUT,
          message: `timed out after ${args.timeoutMs}ms (the daemon did not answer the health check: ${messageOf(e)})`,
        };
      }
      return { outcome: "daemon_unavailable", code: WAIT_EXIT_USAGE, message: `sdd daemon unavailable: ${messageOf(e)}` };
    }
  };

  {
    const req = requestSignal(healthCap);
    try {
      instanceId = (await client.health({ signal: req.signal })).instanceId;
    } catch (e) {
      if (pastDeadline() || (req.boundedByDeadline && req.signal.aborted)) {
        return timedOut(`the daemon did not answer the health check: ${messageOf(e)}`);
      }
      return finish("daemon_unavailable", WAIT_EXIT_USAGE, `sdd daemon unavailable: ${messageOf(e)}`);
    }
  }

  for (;;) {
    const left = remainingMs();
    const timeoutMs = Math.max(1, left === undefined ? chunkMs : Math.min(chunkMs, left));
    // Without a deadline a chunk may overrun its own timeout by the grace; with
    // one, the abort never lands past the overall deadline.
    const abortReq = requestSignal(timeoutMs + Math.max(0, deps.chunkGraceMs));
    let res: JobWaitResponse;
    try {
      res = await client.waitJobs(
        { jobIds: args.jobIds, mode: args.mode, timeoutMs },
        { signal: abortReq.signal },
      );
    } catch (e) {
      if (pastDeadline() || (abortReq.boundedByDeadline && abortReq.signal.aborted)) {
        return timedOut(`the daemon did not answer the last wait: ${messageOf(e)}`);
      }
      const refused = clientRefusal(e);
      if (refused) {
        return finish("invalid_request", WAIT_EXIT_USAGE, `daemon refused the wait (HTTP ${refused.status} ${refused.code}): ${messageOf(e)}`);
      }
      const surprise = await restartCheck();
      if (surprise) return finish(surprise.outcome, surprise.code, surprise.message);
      return finish("daemon_unavailable", WAIT_EXIT_USAGE, `wait request failed: ${messageOf(e)}`);
    }
    last = res;
    if (res.unknown.length > 0) {
      const surprise = await restartCheck();
      if (surprise) return finish(surprise.outcome, surprise.code, surprise.message);
      return finish("unknown_job", WAIT_EXIT_USAGE, `unknown job id(s): ${res.unknown.join(", ")}`);
    }
    const complete = args.mode === "any" ? res.done.length > 0 : res.stillRunning.length === 0;
    if (complete) {
      const failed = res.results.some((r) => r.status !== "done");
      return failed ? finish("failed", WAIT_EXIT_FAILED) : finish("done", WAIT_EXIT_DONE);
    }
    if (pastDeadline()) {
      return finish(
        "timeout",
        WAIT_EXIT_TIMEOUT,
        `timed out after ${args.timeoutMs}ms; still running: ${res.stillRunning.join(", ")}`,
      );
    }
  }
}
