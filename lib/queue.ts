import { and, asc, count, eq, gt, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import { writebackQueue } from "@/db/schema";
import { writeTransaction } from "@/db/tx";
import type { Db } from "@/db/client";
import {
  markThreadDone,
  markThreadRead,
  setSubscriptionIgnored,
  type GhResult,
} from "@/lib/github";
import { chunkIds, mapWithLimit } from "@/lib/batch";
import { notifyQueueChanged } from "@/lib/queue-events";

export type WritebackAction = "done" | "read" | "unsubscribe";

/** Retryable rows stop being retried once attempts reach this cap. */
export const MAX_WRITEBACK_ATTEMPTS = 10;

/** Capped snapshot limit: the queue is a retry buffer, not an archive. */
export const QUEUE_LIST_LIMIT = 500;

/** Remote statuses that never succeed on retry: the thread is gone. */
export function isTerminalStatus(status: number | undefined): boolean {
  return status === 404 || status === 410;
}

/**
 * Serializes drains within this process. The second drain waits for the
 * first to finish, then re-reads the queue, so an overlapping background
 * drain and sync drain never send the same row twice. No schema change:
 * a single local process needs no cross-process lock.
 */
let drainTail: Promise<void> = Promise.resolve();

async function withDrainLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = drainTail;
  let release!: () => void;
  drainTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}


export async function enqueueWriteback(
  db: Db,
  threadId: string,
  action: WritebackAction,
  lastError: string | null,
  now: number
): Promise<void> {
  // One row per thread and action: a retried small bulk replaces the
  // superseded retry instead of stacking duplicates, matching the bulk
  // replacement path below.
  await db
    .delete(writebackQueue)
    .where(
      and(eq(writebackQueue.threadId, threadId), eq(writebackQueue.action, action))
    );
  await db.insert(writebackQueue).values({
    threadId,
    action,
    attempts: 0,
    lastError,
    createdAt: now,
  });
  notifyQueueChanged();
}

/**
 * Bulk replacement enqueue: drops superseded retries for these threads so a
 * retried bulk cannot duplicate queue rows, then inserts in chunks. Fast
 * enough to stay on the request path for 1000+ ids.
 */
export async function enqueueWritebacks(
  db: Db,
  ids: string[],
  action: WritebackAction,
  lastError: string | null,
  now: number
): Promise<void> {
  if (ids.length === 0) return;
  for (const chunk of chunkIds(ids)) {
    await db
      .delete(writebackQueue)
      .where(inArray(writebackQueue.threadId, chunk));
  }
  for (const chunk of chunkIds(ids)) {
    await db.insert(writebackQueue).values(
      chunk.map((threadId) => ({
        threadId,
        action,
        attempts: 0,
        lastError,
        createdAt: now,
      }))
    );
  }
  notifyQueueChanged();
}

/**
 * Synchronous bulk replacement enqueue for use inside `db.transaction`.
 * Drizzle Bun SQLite transactions take a sync callback; awaiting inside
 * one is the footgun, so this variant uses `.run()` throughout.
 * Callers must invoke `notifyQueueChanged()` after the transaction commits.
 */
export function enqueueWritebacksSync(
  tx: Pick<Db, "delete" | "insert">,
  ids: string[],
  action: WritebackAction,
  lastError: string | null,
  now: number
): void {
  if (ids.length === 0) return;
  for (const chunk of chunkIds(ids)) {
    tx
      .delete(writebackQueue)
      .where(inArray(writebackQueue.threadId, chunk))
      .run();
  }
  for (const chunk of chunkIds(ids)) {
    tx
      .insert(writebackQueue)
      .values(
        chunk.map((threadId) => ({
          threadId,
          action,
          attempts: 0,
          lastError,
          createdAt: now,
        }))
      )
      .run();
  }
}

/**
 * Synchronous bulk withdrawal for use inside `db.transaction` (such as
 * marking items unread). Returns the count of deleted queue rows so callers
 * can invoke `notifyQueueChanged()` post-commit only when rows were removed.
 */
export function clearQueuedWritebacksSync(
  tx: Pick<Db, "delete">,
  ids: string[]
): number {
  if (ids.length === 0) return 0;
  let removed = 0;
  for (const chunk of chunkIds(ids)) {
    const rows = tx
      .delete(writebackQueue)
      .where(inArray(writebackQueue.threadId, chunk))
      .returning({ id: writebackQueue.id })
      .all();
    removed += rows.length;
  }
  return removed;
}

export async function getQueuedThreadIds(db: Db): Promise<Set<string>> {
  const rows = await db.select({ threadId: writebackQueue.threadId }).from(writebackQueue);
  return new Set(rows.map((r) => r.threadId));
}

export async function queueDepth(db: Db): Promise<number> {
  const rows = await db.select({ value: count() }).from(writebackQueue);
  return rows[0]?.value ?? 0;
}

/**
 * Write-backs that already failed at least once. A freshly queued row is
 * still on its way to GitHub in the background and is not waiting on
 * anything, so only these count as pushes the user should hear about.
 */
export async function failedWritebackDepth(db: Db): Promise<number> {
  const rows = await db
    .select({ value: count() })
    .from(writebackQueue)
    .where(or(gt(writebackQueue.attempts, 0), isNotNull(writebackQueue.lastError)));
  return rows[0]?.value ?? 0;
}

/**
 * Records a failed delivery attempt for rows that could not be sent at all,
 * such as when no credential is available. They stay queued for the next
 * sync and now count as waiting.
 */
export async function markWritebacksFailed(
  db: Db,
  ids: string[],
  action: WritebackAction,
  reason: string
): Promise<void> {
  if (ids.length === 0) return;
  for (const chunk of chunkIds(ids)) {
    await db
      .update(writebackQueue)
      .set({ attempts: sql`${writebackQueue.attempts} + 1`, lastError: reason })
      .where(and(inArray(writebackQueue.threadId, chunk), eq(writebackQueue.action, action)));
  }
  notifyQueueChanged();
}

export interface QueueHealth {
  depth: number;
  oldestAgeMs: number;
  reasonBreakdown: Record<string, number>;
}

export interface QueueSnapshotItem {
  id: number;
  threadId: string;
  action: string;
  attempts: number;
  lastError: string | null;
  createdAt: number;
}

export interface QueueSnapshot {
  items: QueueSnapshotItem[];
  health: QueueHealth;
  fetchedAt: number;
}

/** Health snapshot for diagnosis: depth plus oldest age and failure mix. */
export async function queueHealth(db: Db, now: number): Promise<QueueHealth> {
  const depth = await queueDepth(db);
  if (depth === 0) return { depth: 0, oldestAgeMs: 0, reasonBreakdown: {} };
  const oldest = await db
    .select({ createdAt: writebackQueue.createdAt })
    .from(writebackQueue)
    .orderBy(asc(writebackQueue.createdAt))
    .limit(1);
  const groups = await db
    .select({ lastError: writebackQueue.lastError, value: count() })
    .from(writebackQueue)
    .groupBy(writebackQueue.lastError);
  const reasonBreakdown: Record<string, number> = {};
  for (const g of groups) reasonBreakdown[g.lastError ?? "unknown"] = g.value;
  const oldestAgeMs = oldest[0] ? Math.max(0, now - oldest[0].createdAt) : 0;
  return { depth, oldestAgeMs, reasonBreakdown };
}

/** Queue fields shared by sync API response shapes. */
export async function queueHealthJson(db: Db, now: number) {
  const health = await queueHealth(db, now);
  return {
    queueDepth: health.depth,
    queueOldestAgeMs: health.oldestAgeMs,
    queueReasonBreakdown: health.reasonBreakdown,
  };
}

/**
 * Canonical queue snapshot shared by `GET /api/queue` and `GET /api/queue/stream`.
 * Ordered oldest-first (`createdAt`, then `id`) and capped at `QUEUE_LIST_LIMIT`.
 */
export async function readQueueSnapshot(db: Db, now: number): Promise<QueueSnapshot> {
  const [items, health] = await Promise.all([
    db
      .select({
        id: writebackQueue.id,
        threadId: writebackQueue.threadId,
        action: writebackQueue.action,
        attempts: writebackQueue.attempts,
        lastError: writebackQueue.lastError,
        createdAt: writebackQueue.createdAt,
      })
      .from(writebackQueue)
      .orderBy(asc(writebackQueue.createdAt), asc(writebackQueue.id))
      .limit(QUEUE_LIST_LIMIT),
    queueHealth(db, now),
  ]);
  return { items, health, fetchedAt: now };
}

/**
 * Background drain for one bulk's id list. Unlike `drainQueue` (which owns
 * whatever rows exist), this re-checks the queue row before each GitHub
 * call: a mark-unread withdraws the row, and a withdrawn intent must not
 * still fire its DELETE/PATCH afterwards.
 */
export async function drainWritebacks(
  db: Db,
  token: string,
  ids: string[],
  action: WritebackAction,
  concurrency = 4
): Promise<{ succeeded: number; failed: number; skipped: number }> {
  return withDrainLock(async () => {
    let succeeded = 0;
    let failed = 0;
    let skipped = 0;
  await mapWithLimit(ids, concurrency, async (id) => {
    const pending = await db
      .select({ id: writebackQueue.id })
      .from(writebackQueue)
      .where(
        and(
          eq(writebackQueue.threadId, id),
          eq(writebackQueue.action, action),
          lt(writebackQueue.attempts, MAX_WRITEBACK_ATTEMPTS)
        )
      );
    if (pending.length === 0) {
      skipped += 1;
      return;
    }
    const remote: GhResult<void> =
      action === "done"
        ? await markThreadDone(token, id)
        : action === "read"
          ? await markThreadRead(token, id)
          : await setSubscriptionIgnored(token, id, true);
    if (remote.ok) {
      // Delete only the rows this drain selected: a second request may
      // have replaced the row while the remote call was in flight, and
      // that replacement still needs its own retry.
      await db
        .delete(writebackQueue)
        .where(inArray(writebackQueue.id, pending.map((r) => r.id)));
      succeeded += 1;
      notifyQueueChanged();
    } else if (isTerminalStatus(remote.status)) {
      // The thread is gone and will never drain: drop the row so it
      // stops inflating every later sync.
      await db
        .delete(writebackQueue)
        .where(inArray(writebackQueue.id, pending.map((r) => r.id)));
      notifyQueueChanged();
    } else {
      for (const r of pending) {
        await db
          .update(writebackQueue)
          .set({
            attempts: sql`${writebackQueue.attempts} + 1`,
            lastError: remote.reason ?? "unknown",
          })
          .where(eq(writebackQueue.id, r.id));
      }
      failed += 1;
      notifyQueueChanged();
    }
    });
    return { succeeded, failed, skipped };
  });
}

export interface DrainResult {
  processed: number;
  succeeded: number;
  failed: number;
  succeededItems: { threadId: string; action: WritebackAction }[];
}

export async function drainQueue(
  db: Db,
  apply: (threadId: string, action: WritebackAction) => Promise<GhResult<void>>,
  concurrency = 8,
  threadIds?: Set<string>
): Promise<DrainResult> {
  if (threadIds && threadIds.size === 0) {
    return { processed: 0, succeeded: 0, failed: 0, succeededItems: [] };
  }
  return withDrainLock(async () => {
    const allRows = await db
      .select({
        id: writebackQueue.id,
        threadId: writebackQueue.threadId,
        action: writebackQueue.action,
      })
      .from(writebackQueue)
      .where(lt(writebackQueue.attempts, MAX_WRITEBACK_ATTEMPTS))
      .orderBy(asc(writebackQueue.id));
    const rows = threadIds
      ? allRows.filter((row) => threadIds.has(row.threadId))
      : allRows;
    if (rows.length === 0) {
      return { processed: 0, succeeded: 0, failed: 0, succeededItems: [] };
    }
  // Remote calls run concurrently so a large queued batch drains in
  // seconds, not minutes. DB writes stay sequential afterwards because
  // SQLite handles one writer at a time. Workers stop claiming new rows
  // after the first rate-limited result: further writes would fail too,
  // so unclaimed rows stay queued untouched for the next drain.
  const results: (GhResult<void> | undefined)[] = new Array(rows.length);
  let next = 0;
  let rateLimited = false;
  async function worker(): Promise<void> {
    while (!rateLimited && next < rows.length) {
      const idx = next++;
      const row = rows[idx]!;
      const result = await apply(row.threadId, row.action as WritebackAction);
      results[idx] = result;
      if (!result.ok && result.reason === "rate_limited") {
        rateLimited = true;
      }
    }
  }
  const workerCount = Math.max(1, Math.min(concurrency, rows.length));
  await Promise.all(Array.from({ length: workerCount }, worker));
  let processed = 0;
  let succeeded = 0;
  let failed = 0;
  const succeededItems: { threadId: string; action: WritebackAction }[] = [];
  // Every result commits together once GitHub has answered. One prepared
  // statement per kind of write, run per row: building the SQL again for
  // every row would hold the write lock several times longer.
  writeTransaction(db, (tx) => {
    const remove = tx
      .delete(writebackQueue)
      .where(eq(writebackQueue.id, sql.placeholder("id")))
      .returning({ id: writebackQueue.id })
      .prepare();
    const retry = tx
      .update(writebackQueue)
      .set({
        attempts: sql`${writebackQueue.attempts} + 1`,
        lastError: sql`${sql.placeholder("lastError")}`,
      })
      .where(eq(writebackQueue.id, sql.placeholder("id")))
      .prepare();
    for (const [idx, row] of rows.entries()) {
      const result = results[idx];
      if (result === undefined) continue;
      if (result.ok || isTerminalStatus(result.status)) {
        // A successful push is done; a thread that is gone will never
        // drain, so its row goes too. Either way the row may already be
        // gone: mark-unread deletes it and clears isDone locally, and
        // reporting that stale success would let the sync heal set isDone
        // back to 1, reversing the newer user action.
        const removed = remove.all({ id: row.id });
        if (removed.length === 0) continue;
        processed += 1;
        if (result.ok) {
          succeeded += 1;
          succeededItems.push({ threadId: row.threadId, action: row.action as WritebackAction });
        }
      } else {
        retry.run({ id: row.id, lastError: result.reason ?? "unknown" });
        processed += 1;
        failed += 1;
      }
    }
  });
  if (processed > 0) notifyQueueChanged();
  return { processed, succeeded, failed, succeededItems };
  });
}
