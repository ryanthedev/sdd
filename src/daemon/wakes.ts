import { WakeError } from "../lib/wake.ts";
import type { Database } from "bun:sqlite";
import type { Job } from "../types.ts";
import type { JobStore } from "../lib/jobs.ts";
import { log } from "../lib/log.ts";
import * as omni from "./omni.ts";

export type WakeCause = omni.OmniCause | "deadline_elapsed";

export interface Wake {
  jobId: string;
  origin: string;
  notificationId: string;
  state: "pending" | "sent" | "confirmed" | "failed" | "expired";
  outcome: "done" | "failed" | "cancelled" | "timeout" | "interrupted" | null;
  attempts: number;
  lastError: string | null;
  lastOperation: omni.OmniOperation | null;
  lastCause: WakeCause | null;
  turnId: string | null;
  expiresAt: number | null;
}
interface Row extends Wake {
  boot: string | null;
  baseline: number | null;
  checks: number;
}

const lifetime = 24 * 60 * 60 * 1000;
const columns = "jobId,origin,notificationId,state,outcome,attempts,lastError,lastOperation,lastCause,turnId,expiresAt";

function outcome(job: Job): Wake["outcome"] {
  if (job.state === "running") return null;
  return job.termination ?? job.state;
}

export async function verifyOrigin(token: string | null) {
  if (!token) throw new WakeError("missing_token");
  try {
    return await omni.identify(token);
  } catch (error) {
    throw new WakeError(error instanceof omni.OmniError && error.reason !== "unreachable" ? "invalid_token" : "omni_unreachable");
  }
}

export class WakeOutbox {
  private unsubscribe?: () => void;
  private timer?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;
  private readonly deferred = new Map<string, Wake["outcome"]>();
  private writeError: string | null = null;

  constructor(private readonly db: Database, private readonly jobs: JobStore) {}

  // Reconcile only after acquiring the listening port. A failed second startup
  // must never mark the first worker's active jobs interrupted.
  start() {
    const { db, jobs } = this;
    for (const { jobId } of db.query<{ jobId: string }, []>("SELECT jobId FROM wakes WHERE outcome IS NULL").all()) {
      const job = this.lookup(jobId);
      this.finish(jobId, job ? outcome(job) : "interrupted");
    }
    this.unsubscribe = jobs.subscribe(event => {
      if (event.event !== "job.completed") return;
      const job = jobs.get(event.jobId);
      if (job) this.finish(job.id, outcome(job));
    });
    this.timer = setInterval(() => {
      this.active ??= this.tick().catch(() => this.fault()).finally(() => { this.active = undefined; });
    }, 500);
  }

  private lookup(jobId: string): Job | undefined {
    return this.jobs.get(jobId) ?? this.jobs.historicalJob(jobId);
  }

  async stop() {
    clearInterval(this.timer);
    this.unsubscribe?.();
    await this.active;
  }

  private fault() {
    if (!this.writeError) {
      this.writeError = "wake outbox storage failure";
      log(this.writeError);
    }
  }

  private finish(id: string, result: Wake["outcome"]) {
    if (!result) return;
    try {
      this.db.run("UPDATE wakes SET outcome=?, nextAt=?, expiresAt=? WHERE jobId=? AND outcome IS NULL",
        [result, Date.now(), Date.now() + lifetime, id]);
      this.deferred.delete(id);
    } catch {
      this.fault();
      this.deferred.set(id, result);
    }
  }

  list() {
    return { notifications: this.db.query<Wake, []>(`SELECT ${columns} FROM wakes ORDER BY rowid DESC`).all(), error: this.writeError };
  }

  private find(jobId: string) {
    return this.db.query<Wake, [string]>(`SELECT ${columns} FROM wakes WHERE jobId=?`).get(jobId);
  }

  binding(origin: string) {
    const notificationId = crypto.randomUUID();
    let created: string | undefined;
    return {
      origin,
      bind: (id: string) => {
        try {
          this.db.run("INSERT INTO wakes(jobId,origin,notificationId) VALUES (?,?,?)", [id, origin, notificationId]);
          created = id;
        } catch {
          this.fault();
          throw new WakeError("storage_failure");
        }
      },
      rollback: (id: string) => {
        try { this.db.run("DELETE FROM wakes WHERE jobId=?", [id]); } catch { this.fault(); }
      },
      receipt: (id: string) => {
        if (id === created) return { origin, notificationId };
        const wake = this.find(id);
        if (!wake || wake.origin !== origin) throw new WakeError("origin_conflict");
        return { origin, notificationId: wake.notificationId };
      },
    };
  }

  private mutate<T>(operation: () => T): T {
    try {
      return this.db.transaction(operation).immediate();
    } catch (error) {
      if (error instanceof WakeError) throw error;
      this.fault();
      throw new WakeError("storage_failure");
    }
  }

  add(ids: string[], origin: string) {
    return this.mutate(() => [...new Set(ids)].map(id => {
      const existing = this.find(id);
      if (existing) {
        if (existing.origin !== origin) throw new WakeError("origin_conflict");
        return existing;
      }
      const job = this.lookup(id);
      if (!job) throw new WakeError("unknown_job");
      this.binding(origin).bind(id);
      this.finish(id, outcome(job));
      return this.find(id)!;
    }));
  }

  retry(id: string, origin: string) {
    return this.mutate(() => {
      const row = this.db.query<Wake, [string]>(`SELECT ${columns} FROM wakes WHERE notificationId=?`).get(id);
      if (!row) throw new WakeError("unknown_notification");
      if (row.origin !== origin) throw new WakeError("origin_conflict");
      if (row.state === "confirmed" || !row.outcome) return row;
      this.db.run(
        "UPDATE wakes SET state=?,checks=0,lastError=NULL,lastOperation=NULL,lastCause=NULL,nextAt=?,expiresAt=? WHERE notificationId=?",
        [row.state === "sent" ? "sent" : "pending", Date.now(), Date.now() + lifetime, id],
      );
      return this.find(row.jobId)!;
    });
  }

  private async tick() {
    for (const [id, result] of this.deferred) this.finish(id, result);
    const due = this.db.query<Row, [number]>("SELECT * FROM wakes WHERE nextAt<=? ORDER BY nextAt LIMIT 8").all(Date.now());
    await Promise.all(due.map(row => this.deliver(row).catch(() => this.fault())));
  }

  private async deliver(row: Row) {
    const { origin, jobId, outcome, notificationId } = row;
    const body = `SDD notification ${notificationId} job ${jobId} ${outcome}${outcome === "interrupted" ? " (result unknown)" : ""}`;
    const update = (
      state: Wake["state"],
      error: string | null,
      turn: string | null = null,
      operation: omni.OmniOperation | null = null,
      cause: WakeCause | null = null,
    ) => {
      const retry = state === "pending" || state === "sent";
      const delay = Math.min(60_000, 1000 * 2 ** Math.min(6, row.checks));
      this.db.run(
        "UPDATE wakes SET checks=checks+1, state=?, lastError=?, lastOperation=?, lastCause=?, turnId=?, nextAt=? WHERE jobId=?",
        [state, error, operation, cause, turn, retry ? Date.now() + delay : null, jobId],
      );
    };
    if (row.expiresAt && row.expiresAt <= Date.now()) {
      return update("expired", "delivery deadline elapsed", null, null, "deadline_elapsed");
    }
    let queued = row.state === "sent";
    try {
      if (row.boot) {
        const turn = await omni.startedTurn(origin, body);
        if (turn) return update("confirmed", null, turn);
      }
      const boot = await omni.generation();
      if (row.state === "sent" && boot === row.boot) {
        await omni.checkOpen(origin);
        return update("sent", null);
      }
      const { held, newest } = await omni.inbox(origin, body, boot === row.boot ? row.baseline : null);
      if (held) {
        await omni.checkOpen(origin);
        return update("sent", null);
      }
      // Write intent first. Even SIGKILL between send and acknowledgement is recoverable.
      this.db.run("UPDATE wakes SET state='pending',attempts=attempts+1,boot=?,baseline=? WHERE jobId=?", [boot, newest, jobId]);
      queued = false;
      await omni.send(origin, body);
      update("sent", null);
    } catch (error) {
      if (!(error instanceof omni.OmniError)) throw error;
      const transient = queued ? "sent" : "pending";
      update(
        error.reason === "unreachable" ? transient : "failed",
        error.reason,
        null,
        error.operation ?? null,
        error.causeCode ?? null,
      );
    }
  }
}
