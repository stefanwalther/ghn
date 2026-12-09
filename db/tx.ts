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

const DEFAULT_WAL_RETRY_DELAY_MS = 100;
const DEFAULT_WAL_MAX_RETRY_DELAY_MS = 5_000;
const pendingWalRetryTimers = new WeakMap<object, ReturnType<typeof setTimeout>>();

function clearWalRetryTimer(db: Db): void {
  const existing = pendingWalRetryTimers.get(db);
  if (existing !== undefined) {
    clearTimeout(existing);
    pendingWalRetryTimers.delete(db);
  }
}

export interface WalCheckpointOptions {
  /** Initial backoff in milliseconds when an active reader blocks truncation. */
  retryDelayMs?: number;
  /** Maximum backoff interval in milliseconds for ongoing retries. */
  maxRetryDelayMs?: number;
  /** Set `false` to skip scheduling background retries when blocked. */
  retry?: boolean;
}

function tryCheckpointWalOnce(db: Db): "truncated" | "blocked" | "inactive" {
  const passive = parseWalCheckpointRow(db.get(sql`PRAGMA wal_checkpoint(PASSIVE)`));
  if (!passive) {
    return "inactive";
  }
  // Check `busy` before negative counters: checkpoint-lock contention can
  // return `{ busy: 1, log: -1, checkpointed: -1 }`, which must keep retrying
  // rather than being mistaken for non-WAL mode (`{ busy: 0, log: -1, checkpointed: -1 }`).
  if (passive.busy !== 0) {
    return "blocked";
  }
  if (passive.log < 0 || passive.checkpointed < 0) {
    return "inactive";
  }
  if (passive.log === 0) {
    return "truncated";
  }
  if (passive.checkpointed < passive.log) {
    return "blocked";
  }
  db.run(sql`PRAGMA busy_timeout = 0`);
  try {
    const truncated = parseWalCheckpointRow(db.get(sql`PRAGMA wal_checkpoint(TRUNCATE)`));
    return truncated?.busy === 0 ? "truncated" : "blocked";
  } finally {
    db.run(sql.raw(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`));
  }
}

function scheduleWalRetry(db: Db, delayMs: number, maxDelayMs: number): void {
  clearWalRetryTimer(db);
  const timer = setTimeout(() => {
    pendingWalRetryTimers.delete(db);
    try {
      const outcome = tryCheckpointWalOnce(db);
      if (outcome === "blocked") {
        scheduleWalRetry(db, Math.min(delayMs * 2, maxDelayMs), maxDelayMs);
      }
    } catch {
      // Connection was closed before the retry fired; stop quietly.
    }
  }, delayMs);
  (timer as { unref?: () => void }).unref?.();
  pendingWalRetryTimers.set(db, timer);
}

/**
 * Flushes completed WAL frames into the main database file and truncates
 * the `-wal` file when no reader holds an older snapshot, without blocking
 * concurrent readers or writers.
 *
 * When an active reader prevents full truncation, schedules a deduplicated,
 * `unref()`-ed retry with capped exponential backoff (`100 ms` doubling up to
 * `5 s`) that keeps retrying while the connection stays open and stops as soon
 * as truncation succeeds or the handle closes.
 *
 * Returns `true` when the WAL was truncated immediately (or already empty),
 * and `false` if an active reader deferred truncation or WAL mode is inactive
 * (for example on an in-memory database).
 */
export function checkpointWalNonBlocking(db: Db, opts?: WalCheckpointOptions): boolean {
  const outcome = tryCheckpointWalOnce(db);
  if (outcome === "truncated") {
    clearWalRetryTimer(db);
    return true;
  }
  if (outcome === "blocked" && opts?.retry !== false) {
    const retryDelayMs = Math.max(1, opts?.retryDelayMs ?? DEFAULT_WAL_RETRY_DELAY_MS);
    const maxRetryDelayMs = Math.max(
      retryDelayMs,
      opts?.maxRetryDelayMs ?? DEFAULT_WAL_MAX_RETRY_DELAY_MS
    );
    scheduleWalRetry(db, retryDelayMs, maxRetryDelayMs);
  }
  return false;
}
