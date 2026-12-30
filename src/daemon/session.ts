import {
  containsReadOnlyKey,
  READ_ONLY_REMOVED_CODE,
  READ_ONLY_REMOVED_MESSAGE,
  READ_ONLY_REMOVED_SESSION_MESSAGE,
} from "../lib/read-only-removed.ts";
import { applyReviewInstruction, isReviewInstructionProfile } from "../lib/review-contract.ts";
import { remainingBudgetUsd, settledHarnessCostUsd, turnBudgetError } from "../lib/spend-guard.ts";
import { buildHandoffPrompt, DaemonExecutorError, parseQuotaWaitMs, targetFromDecision, type DaemonExecutor } from "./executor.ts";
import {
  resolveDaemonConfig, type DaemonConfig, type ForkSeed, type HarnessDispatchInput,
  type RouteDecision, type RouteRequest, type RouteTarget, type SessionState, type SessionTurn,
  type SessionTurnRequest, type SessionTurnResult,
} from "./types.ts";

export class SessionError extends Error {
  readonly code: number;
  readonly reasonCode?: string;
  constructor(message: string, options?: { errorCode?: number; reasonCode?: string }) {
    super(message);
    this.code = options?.errorCode ?? 400;
    this.reasonCode = options?.reasonCode;
  }
}

// Only the durable operations used by the session, so handlers can run in memory too.
interface Reader {
  get(key: "state"): PromiseLike<SessionState | null>;
}

interface Writer extends Reader {
  key: string;
  set(key: "state", value: SessionState): void;
  date: { now(): PromiseLike<number> };
  rand: { uuidv4(): string };
  run<T>(name: string, action: () => Promise<T>): PromiseLike<T>;
  sleep(ms: number): PromiseLike<void>;
}

function targetKey({ adapter, account }: RouteTarget) {
  return account === undefined ? adapter : adapter + "@" + account;
}

function step<T>(ctx: Writer, name: string, action: () => Promise<T>) {
  return ctx.run(name, async () => {
    try {
      return await action();
    } catch (error) {
      if (error instanceof DaemonExecutorError) {
        throw new SessionError(error.message, error.code === "budget_refused" ? { errorCode: 402 } : undefined);
      }
      throw error;
    }
  });
}

async function initialState(ctx: Writer, cwd?: string): Promise<SessionState> {
  const now = await ctx.date.now();
  return { sessionId: ctx.key, cwd, turns: [], createdAtMs: now, updatedAtMs: now, status: "active" };
}

export function createSessionHandlers(exec: DaemonExecutor, options: Partial<DaemonConfig> = {}) {
  const config = resolveDaemonConfig(options);

  async function getState(ctx: Reader) {
    return await ctx.get("state");
  }

  async function fork(ctx: Reader, req: { targetSessionId?: string } = {}): Promise<ForkSeed> {
    const state = await getState(ctx);
    if (!state) throw new SessionError("Cannot fork an unknown session");
    return {
      targetSessionId: req.targetSessionId, turns: state.turns, cwd: state.cwd,
      profile: state.profile, adapter: state.currentAdapter, account: state.currentAccount, vendorSessionId: state.vendorSessionId,
    };
  }

  async function close(ctx: Writer) {
    const state = await getState(ctx) ?? await initialState(ctx);
    if (state.status === "closed") return;
    ctx.set("state", { ...state, status: "closed", updatedAtMs: await ctx.date.now() });
  }

  async function turn(ctx: Writer, req: SessionTurnRequest): Promise<SessionTurnResult> {
    if (containsReadOnlyKey(req)) {
      throw new SessionError(READ_ONLY_REMOVED_MESSAGE, { errorCode: 400, reasonCode: READ_ONLY_REMOVED_CODE });
    }
    const existing = await getState(ctx);
    if (existing?.target && Object.hasOwn(existing.target, "readOnly")) {
      throw new SessionError(READ_ONLY_REMOVED_SESSION_MESSAGE, { errorCode: 400, reasonCode: READ_ONLY_REMOVED_CODE });
    }
    const state = existing ?? await initialState(ctx, req.cwd);
    if (state.status === "closed") throw new SessionError("Session is closed");
    if (req.cwd !== undefined && req.cwd !== state.cwd) throw new SessionError("Session cwd mismatch");

    const index = state.turns.length + 1;
    let profile = state.profile ?? req.profile;
    let billingTier: RouteDecision["tier"];
    async function route(request: RouteRequest): Promise<RouteTarget> {
      const decision = await step(ctx, request.exclude ? "route-fallback" : "route", () => exec.route(request));
      const target = targetFromDecision(decision);
      if (!target || request.exclude?.includes(targetKey(target))) {
        throw new SessionError("No healthy session target: " + decision.reason);
      }
      profile = decision.profile;
      billingTier = decision.tier;
      return target;
    }

    const pinned = req.adapter && req.adapter !== "auto" ? req.adapter : undefined;
    const current = state.currentAdapter;
    let target: RouteTarget;
    if (current && (!pinned || pinned === current)) {
      target = { ...state.target, adapter: current, account: req.account ?? state.currentAccount };
    } else if (!pinned || (!current && profile !== undefined)) {
      target = await route({ adapter: req.adapter, account: req.account, profile, model: req.model, kind: req.kind });
    } else {
      target = { adapter: pinned, account: req.account };
    }
    target = {
      ...target, model: req.model ?? target.model, effort: req.effort ?? target.effort,
      kind: req.kind ?? target.kind,
    };

    // A legacy ambient session may predate a newly configured active account.
    if (current === target.adapter && target.account === undefined && exec.activeAccount) {
      const account = await step(ctx, "active-account", async () => exec.activeAccount?.(target.adapter) ?? null);
      if (account !== null) target.account = account;
    }
    function sameDestination(destination: RouteTarget) {
      return destination.adapter === current && (destination.account ?? undefined) === (state.currentAccount ?? undefined);
    }
    let handedOffFrom = sameDestination(target) ? undefined : current;
    function dispatchInput(destination: RouteTarget): HarnessDispatchInput {
      const resuming = !handedOffFrom && sameDestination(destination);
      const resume = resuming ? state.vendorSessionId : undefined;
      if (resuming && !resume) throw new SessionError("Cannot resume session without a vendor session id");
      const rawPrompt = handedOffFrom ? buildHandoffPrompt(state.turns, req.prompt) : req.prompt;
      const prompt = isReviewInstructionProfile(profile) ? applyReviewInstruction(rawPrompt) : rawPrompt;
      return {
        ...(req.callerDepth !== undefined && { callerDepth: req.callerDepth }),
        ...destination, cwd: state.cwd, timeoutMs: req.timeoutMs, stateful: true,
        prompt,
        ...(resume ? { resumeSessionId: resume } : destination.adapter === "claude" ? { sessionId: ctx.rand.uuidv4() } : {}),
      };
    }

    let input = dispatchInput(target);
    let costUsd = 0;
    const dispatch = async (name: string) => {
      const result = await step(ctx, name, async () => {
        const tier = req.turnBudget ? billingTier ?? exec.sessionBillingTier?.(input.adapter) : undefined;
        const limit = req.turnBudget?.remainingUsd;
        let attempt = input;
        if (limit !== undefined) {
          const remaining = remainingBudgetUsd(limit, costUsd);
          const error = turnBudgetError(remaining, exec.estimateHarnessCost?.(input));
          if (error) throw new SessionError(error, { errorCode: 402 });
          attempt = { ...input, maxCostUsd: remaining };
        }
        return { ...await exec.executeHarness(attempt), billingTier: tier };
      });
      if (req.turnBudget) costUsd += settledHarnessCostUsd(result);
      return result;
    };
    let output = await dispatch(`turn-${index}`);
    let quotaWaitedMs = 0;
    const quotaShifts: string[] = [];
    const policy = req.onQuota ?? req.quotaPolicy ?? "fail";
    const limited = () => output.status === "failed" && (output.errorCode === "quota" || output.errorCode === "rate_limit");

    const primaryInput = input;
    const primaryHandoff = handedOffFrom;
    try {
      if (limited() && policy === "wait") {
        const pool = await step(ctx, "quota", () => exec.probeLimits(output.poolKey ?? targetKey(target), { refresh: true }));
        const now = await ctx.date.now();
        const reset = Math.max(pool.cooldownUntilMs ?? 0, ...pool.windows
          .filter(window => window.usedPercent >= 100).map(window => window.resetsAtMs ?? 0));
        quotaWaitedMs = parseQuotaWaitMs(output.summary, reset, now) ?? Math.min(config.pollIntervalMs, config.maxQuotaWaitMs);
        if (quotaWaitedMs > config.maxQuotaWaitMs) throw new SessionError("Quota reset exceeds maxQuotaWaitMs");
        ctx.set("state", { ...state, profile, status: "waiting_quota", updatedAtMs: now });
        try {
          await ctx.sleep(quotaWaitedMs);
          output = await dispatch(`turn-${index}-retry`);
        } finally {
          ctx.set("state", { ...state, profile, status: "active", updatedAtMs: await ctx.date.now() });
        }
      }

      if (limited() && !output.explicitOnly && (policy === "fallback" || req.allowHandoff)) {
        handedOffFrom = target.adapter;
        quotaShifts.push(output.poolKey ?? targetKey({ ...target, account: output.account ?? target.account }));
        const alternate = await route({ profile, exclude: quotaShifts, excludePoolsOnly: true, candidates: req.fallback, kind: req.kind });
        target = { ...alternate, kind: req.kind ?? alternate.kind };
        input = dispatchInput(target);
        output = await dispatch(`turn-${index}-handoff`);
      }
    } catch (error) {
      // A rejected retry must still return the earlier attempt's settled spend.
      if (!(error instanceof SessionError) || error.code !== 402 || !req.turnBudget || !costUsd) throw error;
      input = primaryInput;
      handedOffFrom = primaryHandoff;
      output = { ...output, summary: error.message, errorCode: "unknown" };
    }

    const { adapter, status, summary, jobId, errorCode, startedAtMs, finishedAtMs } = output;
    const account = output.account ?? input.account;
    const vendorSessionId = output.vendorSessionId ?? input.resumeSessionId ?? input.sessionId;
    const turn: SessionTurn = {
      index, adapter, account, model: input.model, prompt: req.prompt, status, summary, jobId, errorCode,
      vendorSessionId, startedAtMs, finishedAtMs, handedOffFrom,
    };
    ctx.set("state", {
      ...state, profile, status: "active", turns: [...state.turns, turn], updatedAtMs: await ctx.date.now(),
      ...(status === "done" ? { currentAdapter: adapter, currentAccount: account, target: { ...target, account }, vendorSessionId } : {}),
    });
    return {
      sessionId: ctx.key, turn, handoff: !!handedOffFrom, quotaShifts, quotaWaitedMs,
      ...(req.turnBudget ? { costUsd } : {}),
    };
  }

  return { getState, fork, close, turn };
}
