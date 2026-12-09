import { sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { BUSY_TIMEOUT_MS } from "@/db/ensure-schema";

/** The handle a write transaction hands its callback. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

function isThenable(value: unknown): boolean {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * Runs `work` in one write transaction and returns what it returns.
 *
 * The SQLite drivers are synchronous: `work` runs between BEGIN and COMMIT
 * before this function returns, so it must not await. Build each statement
 * on `tx` and run it with `.run()`, `.all()` or `.get()`. A thrown error
 * rolls every statement back. A callback that returns a promise is refused,
 * because the driver would commit before the promise settled.
 *
 * The transaction is IMMEDIATE: it takes the write lock when it starts, so
 * a writer waits up to the connection's busy timeout for another process
 * instead of failing when it upgrades a read to a write.
 *
 * Do the network calls and the reads a decision needs before the
 * transaction, or read inside it with `.all()` / `.get()`; keep the
 * transaction itself short, since it blocks every other writer.
 */
export function writeTransaction<T>(db: Db, work: (tx: Tx) => T): T {
  return db.transaction(
    (tx) => {
      const result = work(tx);
      if (isThenable(result)) {
        throw new TypeError("writeTransaction callbacks must be synchronous");
      }
      return result;
    },
    { behavior: "immediate" }
  );
}

/**
 * Runs `work` in one deferred read transaction so multiple SELECT statements
 * observe a single consistent WAL snapshot without blocking writers or other
 * readers. Like `writeTransaction`, callbacks must be synchronous.
 */
export function readTransaction<T>(db: Db, work: (tx: Tx) => T): T {
  return db.transaction(
    (tx) => {
      const result = work(tx);
      if (isThenable(result)) {
        throw new TypeError("readTransaction callbacks must be synchronous");
      }
      return result;
    },
    { behavior: "deferred" }
  );
}

interface WalCheckpointRow {
  busy: number;
  log: number;
  checkpointed: number;
}

/**
 * Drizzle's `bun:sqlite` driver returns `db.get(sql`PRAGMA ...`)` as a raw
 * `[busy, log, checkpointed]` tuple while the `node:sqlite` test driver
 * returns a keyed object. Normalize both shapes.
 */
function parseWalCheckpointRow(row: unknown): WalCheckpointRow | null {
  if (Array.isArray(row) && row.length >= 3) {
    const busy = Number(row[0]);
    const log = Number(row[1]);
    const checkpointed = Number(row[2]);
    if (Number.isFinite(busy) && Number.isFinite(log) && Number.isFinite(checkpointed)) {
      return { busy, log, checkpointed };
    }
    return null;
  }
  if (row && typeof row === "object") {
    const r = row as Partial<WalCheckpointRow>;
    if (
      typeof r.busy === "number" &&
      typeof r.log === "number" &&
      typeof r.checkpointed === "number"
    ) {
      return { busy: r.busy, log: r.log, checkpointed: r.checkpointed };
    }
  }
  return null;
}

/**
 * Flushes completed WAL frames into the main database file and truncates
 * the `-wal` file when no reader holds an older snapshot, without blocking
 * concurrent readers or writers.
 *
 * Returns `true` when the WAL was truncated (or already empty), and `false`
 * if an active reader prevented full truncation or WAL mode is inactive
 * (for example on an in-memory database).
 */
export function checkpointWalNonBlocking(db: Db): boolean {
  const passive = parseWalCheckpointRow(db.get(sql`PRAGMA wal_checkpoint(PASSIVE)`));
  if (!passive || passive.log < 0) {
    return false;
  }
  if (passive.log === 0) {
    return true;
  }
  if (passive.busy !== 0 || passive.checkpointed < passive.log) {
    return false;
  }
  db.run(sql`PRAGMA busy_timeout = 0`);
  try {
    const truncated = parseWalCheckpointRow(db.get(sql`PRAGMA wal_checkpoint(TRUNCATE)`));
    return truncated?.busy === 0;
  } finally {
    db.run(sql.raw(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`));
  }
}
