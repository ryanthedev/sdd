import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reservationPath, withReservations } from "../src/lib/spend-reservations.ts";

test("concurrent processes cannot both claim the last dollar", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sdd-holds-"));
  const path = join(dir, "holds.sqlite");
  try {
    const workers = ["first", "second"].map(id => Bun.spawn([process.execPath, "-e", `
      import { reservationPath, withReservations } from ${JSON.stringify(join(import.meta.dir, "../src/lib/spend-reservations.ts"))};
      const result = withReservations(${JSON.stringify(path)}, "paid", false, reserved => {
        Bun.sleepSync(50);
        return reserved >= 1 ? { result: "refused" } :
          { result: "allowed", hold: { id: ${JSON.stringify(id)}, usd: 1, ttlMs: 60000 } };
      });
      console.log(result);
    `], { stdout: "pipe", stderr: "inherit" }));
    const results = await Promise.all(workers.map(async worker => {
      const result = await new Response(worker.stdout).text();
      expect(await worker.exited).toBe(0);
      return result.trim();
    }));
    expect(results.sort()).toEqual(["allowed", "refused"]);
    withReservations(path, "paid", false, () => ({
      result: null, hold: { id: "expired", usd: 3, ttlMs: 0 },
    }));
    expect(withReservations(path, "paid", true, reserved => ({ result: reserved }))).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the reservation path stays canonical through a symlink before and after ledger creation", () => {
  const dir = mkdtempSync(join(tmpdir(), "sdd-link-"));
  try {
    const alias = join(dir, "alias");
    symlinkSync(dir, alias, "dir");
    const ledger = join(alias, "new", "state", "ledger.jsonl");
    const before = reservationPath(ledger);
    withReservations(before, "paid", false, () => ({ result: null }));
    writeFileSync(ledger, "");
    expect(before).toBe(realpathSync(ledger) + ".reservations.sqlite");
    expect(reservationPath(ledger)).toBe(before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reservation writes tighten existing directory and database permissions", () => {
  const dir = mkdtempSync(join(tmpdir(), "sdd-mode-"));
  const path = join(dir, "holds.sqlite");
  try {
    withReservations(path, "paid", false, () => ({ result: null }));
    chmodSync(dir, 0o755);
    chmodSync(path, 0o644);
    withReservations(path, "paid", false, () => ({ result: null }));
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
