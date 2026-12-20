import { Database } from "bun:sqlite";
import { chmodSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export function reservationPath(ledger: string): string {
  // Resolve aliases even before the ledger or its state directory exists.
  let existing = resolve(ledger);
  const missing: string[] = [];
  while (!lstatSync(existing, { throwIfNoEntry: false })) {
    missing.unshift(basename(existing));
    existing = dirname(existing);
  }
  return join(realpathSync(existing), ...missing) + ".reservations.sqlite";
}

export interface Hold {
  id: string;
  usd: number;
  ttlMs: number;
}

/** BEGIN IMMEDIATE serializes the ledger snapshot, cap check and insert across processes.
 * SQLite releases the writer lock on process death. Previews never create files. */
export function withReservations<T>(
  path: string, adapter: string, preview: boolean,
  check: (reserved: number, now: number) => { result: T; hold?: Hold },
): T {
  if (preview && !lstatSync(path, { throwIfNoEntry: false })) return check(0, Date.now()).result;
  if (!preview) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    chmodSync(dirname(path), 0o700);
  }
  const db = new Database(path, preview ? { readonly: true } : { create: true });
  try {
    if (!preview) chmodSync(path, 0o600);
    db.run("PRAGMA busy_timeout = 3000");
    const transaction = db.transaction(() => {
      const now = Date.now();
      if (!preview) {
        db.run(`CREATE TABLE IF NOT EXISTS holds (
          id TEXT PRIMARY KEY, adapter TEXT NOT NULL, usd REAL NOT NULL CHECK(usd >= 0), expires INTEGER NOT NULL
        ) STRICT`);
        db.run("DELETE FROM holds WHERE expires <= ?", [now]);
      }
      const row = db.query<{ usd: number }, [string, number]>(
        "SELECT total(usd) AS usd FROM holds WHERE adapter = ? AND expires > ?",
      ).get(adapter, now);
      if (!row || !Number.isFinite(row.usd) || row.usd < 0) throw new Error("Invalid spend reservations");
      const { result, hold } = check(row.usd, now);
      if (!preview && hold) {
        db.run("INSERT INTO holds VALUES (?, ?, ?, ?)", [hold.id, adapter, hold.usd, now + hold.ttlMs]);
      }
      return result;
    });
    return preview ? transaction.deferred() : transaction.immediate();
  } finally {
    db.close();
  }
}

export function releaseReservation(path: string, id: string): void {
  const db = new Database(path, { readwrite: true });
  try {
    db.run("PRAGMA busy_timeout = 3000");
    db.run("DELETE FROM holds WHERE id = ?", [id]);
  } finally {
    db.close();
  }
}

/** A single read-only snapshot, including providers with no settled jobs yet. */
export function readActiveReservations(path: string, now = Date.now()): Map<string, number> {
  if (!lstatSync(path, { throwIfNoEntry: false })) return new Map();
  const db = new Database(path, { readonly: true });
  try {
    const rows = db.query<{ adapter: string; usd: number }, [number]>(
      "SELECT adapter, total(usd) AS usd FROM holds WHERE expires > ? GROUP BY adapter",
    ).all(now);
    return new Map(rows.map(({ adapter, usd }) => {
      if (!Number.isFinite(usd) || usd < 0) throw new Error("Invalid spend reservations");
      return [adapter, usd];
    }));
  } finally {
    db.close();
  }
}
