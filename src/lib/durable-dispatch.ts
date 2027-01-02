import { constants, Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { Job } from "../types.ts";

const tables = {
  identity: "CREATE TABLE identity (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), id TEXT NOT NULL) STRICT",
  dispatches: `CREATE TABLE dispatches (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE NOT NULL, digest TEXT, adapter TEXT, jobId TEXT UNIQUE,
    stopped INTEGER NOT NULL DEFAULT 0, result TEXT
  ) STRICT`,
};

type Row = {
  key: string; digest: string | null; adapter: string | null; jobId: string | null;
  stopped: number; result: string | null;
};

// Rows are never removed from this ledger. A lost key must not appear available again.
function checkHistory(db: Database) {
  const valid = db.query(`SELECT 1 FROM (SELECT count(*) AS n FROM dispatches)
    WHERE n=coalesce((SELECT seq FROM sqlite_sequence WHERE name='dispatches'),0)`).get();
  if (!valid) throw Error("Incomplete dispatch history");
}

// An explicit database per service. An absent job, a reserved key and a process
// whose owner died are all insufficient evidence to start a second child.
export class DurableDispatches {
  readonly serviceId: string;
  private readonly path: string;
  constructor(location: string) {
    if (!isAbsolute(location)) throw Error("Durable dispatch needs an absolute database path");
    // SQLite refuses a link anywhere in the path, and on a Mac /tmp and /var are links. Links on the way to the
    // folder are followed once, so the check and every open name the same file. The file itself may not be a link.
    const path = this.path = join(realpathSync(dirname(location)), basename(location));
    let fresh = false;
    try { closeSync(openSync(path, "wx", 0o600)); fresh = true; }
    catch (e) {
      if (!(e instanceof Error && "code" in e && e.code === "EEXIST")) throw e;
    }
    const file = lstatSync(path);
    if (!file.isFile() || file.uid !== process.getuid?.() || file.nlink !== 1 || file.mode & 0o077) {
      throw Error("Durable dispatch needs a private database without links");
    }
    this.serviceId = this.use(db => {
      for (const [name, sql] of Object.entries(tables)) {
        if (fresh) db.run(sql);
        else if (db.query<{sql:string}, [string]>("SELECT sql FROM sqlite_schema WHERE name=?").get(name)?.sql !== sql) {
          throw Error("Invalid dispatch database schema");
        }
      }
      if (fresh) db.run("INSERT INTO identity VALUES(1, ?)", [randomUUID()]);
      checkHistory(db);
      const id = db.query<{id:string}, []>("SELECT id FROM identity").get()?.id;
      if (!id) throw Error("Missing dispatch service identity");
      return id;
    });
  }

  private use<T>(action: (db: Database) => T): T {
    const db = new Database(this.path, constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_NOFOLLOW);
    try {
      db.run("PRAGMA busy_timeout=3000");
      db.run("PRAGMA synchronous=FULL");
      return db.transaction(() => {
        if (this.serviceId && db.query<{id:string}, []>("SELECT id FROM identity").get()?.id !== this.serviceId) {
          throw Error("Durable dispatch database changed");
        }
        return action(db);
      }).immediate();
    } finally { db.close(); }
  }

  claim(key: string, input: { adapter: string }): "claimed" | "existing" | "conflict" {
    const digest = createHash("sha256").update(JSON.stringify(input, (_, v) =>
      v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v
    )).digest("hex");
    return this.use(db => {
      const prior = db.query<Row, [string]>("SELECT * FROM dispatches WHERE key=?").get(key);
      if (prior) return prior.stopped || prior.digest === digest ? "existing" : "conflict";
      checkHistory(db);
      if (db.run("INSERT INTO dispatches (key,digest,adapter) VALUES (?,?,?)", [key, digest, input.adapter]).changes !== 1) {
        throw Error("Dispatch key not reserved");
      }
      return "claimed";
    });
  }

  // This write precedes spawn. Cancellation before this point prevents admission.
  attach(key: string, jobId: string, adapter: string) {
    this.use(db => {
      const written = db.run(`UPDATE dispatches SET jobId=? WHERE key=? AND adapter=? AND
        jobId IS NULL AND digest IS NOT NULL AND result IS NULL AND stopped=0`, [jobId, key, adapter]);
      if (written.changes !== 1) throw Error("Dispatch cancelled or already assigned");
    });
  }

  refuse(key: string, reason: string) {
    // Once attached we cannot tell from a tool exception whether the process started.
    this.use(db => db.run("UPDATE dispatches SET result=? WHERE key=? AND jobId IS NULL AND stopped=0 AND result IS NULL",
      [JSON.stringify({ status: "failed", reason }), key]));
  }

  finish(key: string, job: Job) {
    const result = job.state === "done" && job.result?.structuredOutput !== undefined
      ? { status: "done", output: job.result.structuredOutput }
      : { status: "failed", reason: job.result?.summary || "No structured output" };
    this.use(db => {
      if (db.run("UPDATE dispatches SET result=? WHERE key=? AND jobId=? AND result IS NULL",
          [JSON.stringify(result), key, job.id]).changes !== 1) throw Error("Dispatch result was not recorded");
    });
  }

  stop(key: string) {
    this.use(db => {
      if (db.run("UPDATE dispatches SET stopped=1 WHERE key=?", [key]).changes === 1) return;
      checkHistory(db);
      const written = db.run("INSERT INTO dispatches(key,stopped) VALUES(?,1)", [key]);
      if (written.changes !== 1) throw Error("Cancellation was not recorded");
    });
  }

  read(key: string) {
    return this.use(db => db.query<Row, [string]>("SELECT * FROM dispatches WHERE key=?").get(key));
  }
}
