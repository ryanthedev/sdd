/**
 * Process launcher, detached process-group management, stdin prompt delivery,
 * live streaming + 3-limit watchdogs, and descendant leak auditing for `sdd/exec`.
 *
 * Zero dependency on Restate, MCP, or the HTTP daemon.
 */
import { spawn, spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { RunContext } from "../adapters/types.ts";
import {
  detectAgyDenial,
  detectStderrDenial,
  formatDenialSummary,
  scrubBypassHints,
} from "../lib/denial.ts";
import { classifyFailure } from "../lib/error-classify.ts";
import { parseReviewResult } from "../lib/review-contract.ts";
import { buildExecArgv } from "./argv.ts";
import { buildExecEnv } from "./env.ts";
import { createStreamDecoder, type StreamDecoderState } from "./stream.ts";
import type { DescendantAudit, ExecOptions, ExecResult, KillReason } from "./types.ts";
import { parseHarnessUsage, toUsageRecord } from "./usage.ts";
import { WatchdogController } from "./watchdog.ts";

const DEFAULT_KILL_GRACE_MS = 1500;
const DEFAULT_MAX_OUTPUT_CHARS = 2 * 1024 * 1024;
const PIPE_DRAIN_AFTER_KILL_MS = 250;
const AGY_RESULT_RE = /^AGY_RESULT:\s*(DONE|FAILED)\s*$/gm;

class BoundedTail {
  readonly #max: number;
  #chunks: string[] = [];
  #len = 0;

  constructor(max: number) {
    this.#max = Math.max(1, max);
  }

  push(text: string): void {
    if (!text) return;
    if (text.length >= this.#max) {
      this.#chunks = [text.slice(-this.#max)];
      this.#len = this.#max;
      return;
    }
    this.#chunks.push(text);
    this.#len += text.length;
    while (this.#len > this.#max && this.#chunks.length > 0) {
      const overflow = this.#len - this.#max;
      const head = this.#chunks[0]!;
      if (head.length <= overflow) {
        this.#chunks.shift();
        this.#len -= head.length;
      } else {
        this.#chunks[0] = head.slice(overflow);
        this.#len -= overflow;
      }
    }
  }

  toString(): string {
    return this.#chunks.join("");
  }
}

function signalGroup(pgid: number, signal: NodeJS.Signals, fallbackToPid = true): void {
  if (!Number.isInteger(pgid) || pgid <= 1) return;
  try {
    process.kill(-pgid, signal);
  } catch {
    if (!fallbackToPid) return;
    try {
      process.kill(pgid, signal);
    } catch {
      // Already exited.
    }
  }
}

/**
 * Audit for surviving processes in the detached process group `pgid` (or direct
 * children of `leaderPid`) after the leader settles, and reap any survivors
 * with SIGKILL. Works on both macOS and Linux via POSIX `ps`.
 */
export function auditAndReapDescendants(pgid: number, leaderPid = pgid): DescendantAudit {
  if (!Number.isInteger(pgid) || pgid <= 1) return { leakedPids: [], reapedPids: [] };
  const leakedPids: number[] = [];
  const reapedPids: number[] = [];

  try {
    const res = spawnSync("ps", ["-eo", "pid=,ppid=,pgid="], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.status !== 0 || !res.stdout) return { leakedPids, reapedPids };

    for (const line of res.stdout.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) continue;
      const pid = Number.parseInt(parts[0]!, 10);
      const ppid = Number.parseInt(parts[1]!, 10);
      const procPgid = Number.parseInt(parts[2]!, 10);
      if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
      if (procPgid === pgid || (ppid === leaderPid && leaderPid > 1)) {
        leakedPids.push(pid);
      }
    }
  } catch {
    return { leakedPids, reapedPids };
  }

  if (leakedPids.length === 0) return { leakedPids, reapedPids };

  // Reap the process group first, then any individual leaked PIDs that reparented.
  signalGroup(pgid, "SIGKILL", false);
  for (const pid of leakedPids) {
    try {
      process.kill(pid, "SIGKILL");
      reapedPids.push(pid);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") {
        // Already killed by group SIGKILL above.
        reapedPids.push(pid);
      }
    }
  }

  return { leakedPids, reapedPids };
}

function validateCwd(cwd: string): string {
  const target = isAbsolute(cwd) ? cwd : resolve(cwd);
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(target);
  } catch {
    throw new Error(`sdd/exec: cwd does not exist: ${target}`);
  }
  if (!st.isDirectory()) throw new Error(`sdd/exec: cwd is not a directory: ${target}`);
  return target;
}

function detectExecDenial(
  harness: ExecOptions["harness"],
  stderr: string,
  decoded: StreamDecoderState,
): string | undefined {
  if (decoded.permissionDenial !== undefined) return decoded.permissionDenial;
  if (decoded.lastError !== undefined) {
    const fromErr = detectStderrDenial(decoded.lastError);
    if (fromErr !== undefined) return fromErr;
  }
  return harness === "agy" ? detectAgyDenial(stderr) : detectStderrDenial(stderr);
}

function isQuotaOrRateLimit(text: string, stderr: string): boolean {
  const code = classifyFailure(text, stderr);
  return code === "quota" || code === "rate_limit";
}

function validateReviewContract(
  harness: ExecOptions["harness"],
  text: string,
  stderr: string,
  exitCode: number,
  denialCtx: RunContext,
  denied: string | undefined,
): { ok: boolean; summary: string } {
  if (harness === "agy") {
    let lastMatch: RegExpExecArray | undefined;
    for (const m of text.matchAll(AGY_RESULT_RE)) lastMatch = m;
    if (!lastMatch) {
      if (denied !== undefined && !isQuotaOrRateLimit(text, stderr)) {
        return { ok: false, summary: formatDenialSummary("agy", denied, denialCtx) };
      }
      return { ok: false, summary: `agy: missing AGY_RESULT marker (exit ${exitCode})` };
    }
    if (lastMatch[1] === "FAILED") {
      if (denied !== undefined && !isQuotaOrRateLimit(text, stderr)) {
        return { ok: false, summary: formatDenialSummary("agy", denied, denialCtx) };
      }
      return { ok: false, summary: "agy: reported FAILED" };
    }
    return { ok: true, summary: text.trim() };
  }
  const r = parseReviewResult(harness, text, exitCode, stderr, denialCtx);
  if (r.status !== "done" && denied !== undefined && !isQuotaOrRateLimit(r.summary, stderr)) {
    return { ok: false, summary: formatDenialSummary(harness, denied, denialCtx) };
  }
  return { ok: r.status === "done", summary: r.summary };
}

/**
 * Execute a harness (`claude`, `codex`, or `agy`) in a detached process group
 * with `shell: false`, optional stdin prompt delivery, live stream decoding,
 * 3-limit watchdogs (`wallMs`, `idleMs`, `toolStallMs`) + `turnEndGraceMs`,
 * real token/cost telemetry, and descendant leak auditing.
 */
export async function execHarness(opts: ExecOptions): Promise<ExecResult> {
  const cwd = validateCwd(opts.cwd);
  const built = buildExecArgv({ ...opts, cwd });
  const env = buildExecEnv(opts.harness, opts.env);
  const contract = opts.contract ?? "none";
  const killGraceMs = opts.watchdogs?.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const maxOutputChars = opts.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const auditDescendants = opts.auditDescendants !== false;

  const startedAt = Date.now();
  const stdoutBuf = new BoundedTail(maxOutputChars);
  const stderrBuf = new BoundedTail(maxOutputChars);
  const stdoutDec = new TextDecoder("utf-8");
  const stderrDec = new TextDecoder("utf-8");

  let settled = false;
  let killReason: KillReason | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let spawnError: Error | undefined;

  const decoder = createStreamDecoder(
    opts.harness,
    (ev) => {
      watchdog.onEvent(ev);
      opts.onEvent?.(ev);
    },
    { model: opts.model, baseline: opts.usageBaseline },
  );

  const child = spawn(built.argv[0]!, built.argv.slice(1), {
    cwd,
    detached: true,
    shell: false,
    stdio: [built.stdinText !== null ? "pipe" : "ignore", "pipe", "pipe"],
    env,
  });

  const terminate = (reason: KillReason): void => {
    if (settled || killReason !== undefined) return;
    killReason = reason;
    const pid = child.pid;
    if (pid !== undefined) {
      signalGroup(pid, "SIGTERM");
      killTimer = setTimeout(() => {
        if (!settled) signalGroup(pid, "SIGKILL");
      }, killGraceMs);
      killTimer.unref?.();
    }
    // Bound post-kill pipe draining so a descendant holding stdout open cannot hang us.
    drainTimer = setTimeout(() => {
      if (settled) return;
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (pid !== undefined) signalGroup(pid, "SIGKILL", false);
      finishNow();
    }, killGraceMs + PIPE_DRAIN_AFTER_KILL_MS);
    drainTimer.unref?.();
  };

  const watchdog = new WatchdogController(opts.watchdogs, terminate);
  watchdog.start();

  const onAbort = (): void => terminate("abort");
  if (opts.signal) {
    if (opts.signal.aborted) {
      terminate("abort");
    } else {
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  // Deliver prompt via stdin when requested or auto-selected (avoids Linux MAX_ARG_STRLEN).
  if (built.stdinText !== null && child.stdin) {
    child.stdin.on("error", () => {
      // Ignore EPIPE if child exits before reading all of stdin.
    });
    child.stdin.end(built.stdinText, "utf8");
  }

  child.stdout?.on("data", (chunk: Buffer) => {
    const text = stdoutDec.decode(chunk, { stream: true });
    stdoutBuf.push(text);
    watchdog.onActivity();
    if (opts.onOutput) {
      try {
        opts.onOutput({ stream: "stdout", text });
      } catch {
        // Never break stream consumption.
      }
    }
    decoder.push(text);
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    const text = stderrDec.decode(chunk, { stream: true });
    stderrBuf.push(text);
    watchdog.onActivity();
    if (opts.onOutput) {
      try {
        opts.onOutput({ stream: "stderr", text });
      } catch {
        // Never break stream consumption.
      }
    }
  });

  let resolvePromise!: (result: ExecResult) => void;
  const resultPromise = new Promise<ExecResult>((res) => {
    resolvePromise = res;
  });

  const finishNow = (): void => {
    if (settled) return;
    settled = true;
    watchdog.dispose();
    if (killTimer) clearTimeout(killTimer);
    if (drainTimer) clearTimeout(drainTimer);
    opts.signal?.removeEventListener("abort", onAbort);

    const trailingOut = stdoutDec.decode();
    if (trailingOut) {
      stdoutBuf.push(trailingOut);
      decoder.push(trailingOut);
    }
    const trailingErr = stderrDec.decode();
    if (trailingErr) stderrBuf.push(trailingErr);

    const decoded = decoder.finish();
    const stdout = stdoutBuf.toString();
    const stderr = stderrBuf.toString();

    // Audit & reap any surviving descendants in the detached process group.
    const descendantAudit: DescendantAudit =
      auditDescendants && child.pid !== undefined
        ? auditAndReapDescendants(child.pid, child.pid)
        : { leakedPids: [], reapedPids: [] };

    const usage =
      parseHarnessUsage(opts.harness, stdout, {
        model: decoded.model ?? opts.model,
        baseline: opts.usageBaseline,
      }) ?? decoded.usage;
    const usageRecord = toUsageRecord(usage);

    const durationMs = Math.max(0, Date.now() - startedAt);
    const finalText = decoded.finalText;
    const denialCtx: RunContext = {
      cwd,
      startedAtMs: startedAt,
      opts: {
        ...(opts.addDir ? { addDir: opts.addDir } : {}),
        ...(opts.images ? { images: opts.images } : {}),
        ...(opts.audio ? { audio: opts.audio } : {}),
        ...(opts.video ? { video: opts.video } : {}),
      },
    };
    const denied = detectExecDenial(opts.harness, stderr, decoded);

    let status: "done" | "failed" = "done";
    let summary = finalText.trim();

    if (spawnError) {
      status = "failed";
      summary = `spawn error: ${spawnError.message}`;
    } else if (killReason && killReason !== "turn_end_grace") {
      status = "failed";
      summary = `${opts.harness} terminated by ${killReason} watchdog`;
    } else if (killReason === "turn_end_grace") {
      // Turn completed, but a hanging background task held the process group open.
      if (decoded.turnIsError) {
        status = "failed";
        summary =
          denied !== undefined && !isQuotaOrRateLimit(finalText, stderr)
            ? formatDenialSummary(opts.harness, denied, denialCtx)
            : scrubBypassHints(finalText.trim()) || `${opts.harness} reported an error before turn_end_grace reap`;
      } else if (contract === "review") {
        const checked = validateReviewContract(opts.harness, finalText, stderr, 0, denialCtx, denied);
        status = checked.ok ? "done" : "failed";
        summary = checked.summary;
      } else if (finalText.trim().length === 0 && denied !== undefined) {
        status = "failed";
        summary = formatDenialSummary(opts.harness, denied, denialCtx);
      } else {
        status = "done";
        summary = finalText.trim();
      }
    } else if (exitSignal) {
      status = "failed";
      summary = `${opts.harness} terminated by signal ${exitSignal}`;
    } else if ((exitCode ?? -1) !== 0) {
      status = "failed";
      if (denied !== undefined && !isQuotaOrRateLimit(decoded.lastError ?? finalText, stderr)) {
        summary = formatDenialSummary(opts.harness, denied, denialCtx);
      } else {
        const errTail = scrubBypassHints(stderr.trim()).slice(-400);
        summary = errTail ? `${opts.harness} exited ${exitCode}: ${errTail}` : `${opts.harness} exited ${exitCode}`;
      }
    } else if (decoded.turnIsError) {
      status = "failed";
      summary =
        denied !== undefined && !isQuotaOrRateLimit(decoded.lastError ?? finalText, stderr)
          ? formatDenialSummary(opts.harness, denied, denialCtx)
          : scrubBypassHints(finalText.trim()) || `${opts.harness} reported an error`;
    } else if (contract === "review") {
      const checked = validateReviewContract(opts.harness, finalText, stderr, exitCode ?? 0, denialCtx, denied);
      status = checked.ok ? "done" : "failed";
      summary = checked.summary;
    } else if (finalText.trim().length === 0 && denied !== undefined) {
      status = "failed";
      summary = formatDenialSummary(opts.harness, denied, denialCtx);
    }

    resolvePromise({
      status,
      harness: opts.harness,
      exitCode,
      signal: exitSignal,
      ...(killReason ? { killReason } : {}),
      text: finalText,
      stdout,
      stderr,
      durationMs,
      ...(decoded.sessionId ? { sessionId: decoded.sessionId } : {}),
      usage,
      usageRecord,
      descendantAudit,
      eventsCount: decoded.eventsCount,
      summary,
    });
  };

  child.on("exit", (code, sig) => {
    exitCode = code;
    exitSignal = sig;
    // If the leader exited cleanly, arm a short drain cap so a leaked descendant
    // holding stdout/stderr open cannot hang the promise forever.
    if (!settled && !drainTimer) {
      drainTimer = setTimeout(() => {
        if (settled) return;
        child.stdout?.destroy();
        child.stderr?.destroy();
        finishNow();
      }, opts.watchdogs?.turnEndGraceMs ?? 2000);
      drainTimer.unref?.();
    }
  });

  child.on("close", (code, sig) => {
    exitCode = code;
    exitSignal = sig;
    finishNow();
  });

  child.on("error", (err) => {
    spawnError = err;
    finishNow();
  });

  return resultPromise;
}
