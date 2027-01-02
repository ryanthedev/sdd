import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// Keep overrides in their own state directory. Source keys distinguish two
// different ledgers or sample logs in the same directory.
export function stateDbPath(source: string): string {
  return join(dirname(resolve(source)), "sdd.db");
}

export function openStateDb(path: string): Database {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new Database(path, { create: true });
  try {
    chmodSync(path, 0o600);
    db.run("PRAGMA busy_timeout=3000");
    try {
      db.run("PRAGMA journal_mode=WAL");
    } catch (error) {
      // Concurrent first opens can race the journal transition. Wait for
      // the initializing writer using SQLite's busy handler, then retry.
      if (!(error instanceof Error && "code" in error && error.code === "SQLITE_BUSY")) throw error;
      db.transaction(() => {}).immediate();
      db.run("PRAGMA journal_mode=WAL");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, vendorSessionId TEXT, updatedAtMs INTEGER, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS quota_probes(adapter TEXT PRIMARY KEY, intervalMs INTEGER, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS imports(source TEXT, store TEXT, PRIMARY KEY(source,store));
      CREATE TABLE IF NOT EXISTS ledger_cursor(source TEXT PRIMARY KEY, offset INTEGER, lines INTEGER, error TEXT);
      CREATE TABLE IF NOT EXISTS ledger(source TEXT, ts INTEGER, adapter TEXT, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ledger_time ON ledger(source,ts);
      CREATE INDEX IF NOT EXISTS ledger_lookup ON ledger(source,adapter,ts);
      CREATE TABLE IF NOT EXISTS sample_exports(source TEXT PRIMARY KEY, stamp TEXT);
      CREATE TABLE IF NOT EXISTS quota_samples(source TEXT, adapter TEXT, t INTEGER, windows TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS sample_lookup ON quota_samples(source,adapter,t);
      CREATE INDEX IF NOT EXISTS sample_time ON quota_samples(source,t);
      CREATE TABLE IF NOT EXISTS route_history(source TEXT, t INTEGER, target TEXT, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS route_time ON route_history(source,t,target);
      CREATE TABLE IF NOT EXISTS jobs(source TEXT, id TEXT, data TEXT NOT NULL, PRIMARY KEY(source,id));
      CREATE TABLE IF NOT EXISTS wakes(
        jobId TEXT PRIMARY KEY, origin TEXT NOT NULL, notificationId TEXT UNIQUE NOT NULL,
        outcome TEXT, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        checks INTEGER NOT NULL DEFAULT 0, nextAt INTEGER, expiresAt INTEGER, lastError TEXT,
        lastOperation TEXT, lastCause TEXT, turnId TEXT, boot TEXT, baseline INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS wakes_due ON wakes(nextAt);
      CREATE TABLE IF NOT EXISTS cooldowns(source TEXT, adapter TEXT, untilMs INTEGER, reason TEXT, PRIMARY KEY(source,adapter));
      CREATE TABLE IF NOT EXISTS spend_holds(
        id TEXT PRIMARY KEY, adapter TEXT NOT NULL, usd REAL NOT NULL CHECK(usd >= 0), expires INTEGER NOT NULL
      ) STRICT;
    `);
    const wakeCols = new Set(db.query<{ name: string }, []>("PRAGMA table_info(wakes)").all().map((c) => c.name));
    if (!wakeCols.has("lastOperation")) db.run("ALTER TABLE wakes ADD COLUMN lastOperation TEXT");
    if (!wakeCols.has("lastCause")) db.run("ALTER TABLE wakes ADD COLUMN lastCause TEXT");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Import legacy state exactly once, including across racing workers. */
export function withStore<T>(
  path: string, store: string, migrate: (db: Database, source: string) => void,
  use: (db: Database, source: string) => T,
): T {
  const source = resolve(path);
  const db = openStateDb(stateDbPath(source));
  try {
    if (!db.query("SELECT 1 FROM imports WHERE source=? AND store=?").get(source, store)) {
      db.transaction(() => {
        if (db.run("INSERT OR IGNORE INTO imports VALUES (?,?)", [source, store]).changes && existsSync(source)) {
          migrate(db, source);
        }
      }).immediate();
    }
    return use(db, source);
  } finally {
    db.close();
  }
}
