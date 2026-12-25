import { and, eq, inArray, sql } from "drizzle-orm";
import { notifications, syncState } from "@/db/schema";
import type { Db } from "@/db/client";
import { writeTransaction, type Tx } from "@/db/tx";
import { chunkIds } from "@/lib/batch";
import type { GhThread, SubjectSnapshot } from "@/lib/github";

const PREFIX = "subjectRetry:";
const RETRIES_PER_POLL = 12;
const MIN_DELAY_MS = 60_000;
const MAX_DELAY_MS = 3_600_000;

interface SubjectRetry {
  thread: GhThread;
  attempts: number;
  nextAttemptAt: number;
}

function retryDelay(attempts: number): number {
  return Math.min(MAX_DELAY_MS, MIN_DELAY_MS * 2 ** Math.min(attempts - 1, 6));
}

function parseRetry(value: string): SubjectRetry | null {
  try {
    const retry = JSON.parse(value) as SubjectRetry;
    const thread = retry?.thread;
    if (!thread || !Number.isFinite(thread.updatedAt) || typeof thread.unread !== "boolean") return null;
    const strings = [thread.id, thread.reason, thread.subjectTitle, thread.subjectType,
      thread.subjectApiUrl, thread.repoFullName, thread.repoOwnerLogin, thread.repoHtmlUrl, thread.threadUrl];
    if (!strings.every((item) => typeof item === "string")) return null;
    return Number.isInteger(retry.attempts) && retry.attempts > 0 && Number.isFinite(retry.nextAttemptAt)
      ? retry : null;
  } catch {
    return null;
  }
}

export async function readSubjectRetries(db: Db) {
  const rows = await db
    .select()
    .from(syncState)
    .where(sql`${syncState.key} GLOB ${`${PREFIX}*`}`);
  const retries = new Map<string, { key: string; value: string; retry: SubjectRetry }>();
  const corrupt: Array<{ key: string; value: string }> = [];
  for (const row of rows) {
    const retry = parseRetry(row.value);
    if (retry && row.key === `${PREFIX}${retry.thread.id}`) {
      retries.set(retry.thread.id, { ...row, retry });
    } else {
      corrupt.push({ key: row.key, value: row.value });
    }
  }
  if (corrupt.length > 0) {
    writeTransaction(db, (tx) => {
      for (const row of corrupt) {
        tx.delete(syncState)
          .where(and(eq(syncState.key, row.key), eq(syncState.value, row.value)))
          .run();
      }
    });
  }
  return retries;
}

/**
 * Records how one subject lookup went, inside the caller's write
 * transaction: a lookup that failed for the newest version of a thread
 * leaves a retry record, and anything that settles the thread removes it.
 * One record per notification; a record for a newer version wins.
 */
export function recordSubjectResolutionInTx(tx: Tx, thread: GhThread, ok: boolean, now: number): void {
  const key = `${PREFIX}${thread.id}`;
  const stored = tx.select().from(syncState).where(eq(syncState.key, key)).get();
  const previous = stored ? parseRetry(stored.value) : null;
  if (previous && previous.thread.updatedAt > thread.updatedAt) return;
  const row = tx
    .select({ isDone: notifications.isDone, githubUpdatedAt: notifications.githubUpdatedAt })
    .from(notifications)
    .where(eq(notifications.id, thread.id))
    .get();
  const nonResolvable = !thread.subjectApiUrl.trim();
  if (ok || nonResolvable || !row || row.isDone === 1 || (row.githubUpdatedAt ?? -1) >= thread.updatedAt) {
    if (stored) tx.delete(syncState).where(eq(syncState.key, key)).run();
    return;
  }
  const attempts = previous?.thread.updatedAt === thread.updatedAt ? previous.attempts + 1 : 1;
  const value = JSON.stringify({ thread, attempts, nextAttemptAt: now + retryDelay(attempts) });
  if (stored) {
    tx.update(syncState).set({ value }).where(eq(syncState.key, key)).run();
  } else {
    tx.insert(syncState).values({ key, value }).run();
  }
}

/** `recordSubjectResolutionInTx` in a write transaction of its own. */
export async function recordSubjectResolution(db: Db, thread: GhThread, ok: boolean, now: number) {
  writeTransaction(db, (tx) => recordSubjectResolutionInTx(tx, thread, ok, now));
}

/** Run only after the global poll gate, including on empty and 304 listings. */
export async function retryPendingSubjects(
  db: Db,
  now: number,
  resolve: (thread: GhThread) => Promise<SubjectSnapshot>
) {
  const pending = [...(await readSubjectRetries(db)).values()];
  if (pending.length === 0) return { attempted: 0, updated: 0, resolvedIds: [] };

  const rowById = new Map<
    string,
    { id: string; isDone: number; githubUpdatedAt: number | null; createdAt: number }
  >();
  for (const chunk of chunkIds(pending.map((entry) => entry.retry.thread.id))) {
    const rows = await db
      .select({
        id: notifications.id,
        isDone: notifications.isDone,
        githubUpdatedAt: notifications.githubUpdatedAt,
        createdAt: notifications.createdAt,
      })
      .from(notifications)
      .where(inArray(notifications.id, chunk));
    for (const row of rows) rowById.set(row.id, row);
  }

  const backfills: Array<{ id: string; updatedAt: number }> = [];
  const staleDeletes: Array<{ key: string; value: string }> = [];
  const due: typeof pending = [];
  for (const entry of pending) {
    const row = rowById.get(entry.retry.thread.id);
    if (!entry.retry.thread.subjectApiUrl.trim()) {
      if (row && row.isDone === 0 && row.githubUpdatedAt === null) {
        backfills.push({ id: row.id, updatedAt: entry.retry.thread.updatedAt });
      }
      staleDeletes.push({ key: entry.key, value: entry.value });
    } else if (!row || row.isDone === 1 || (row.githubUpdatedAt ?? -1) >= entry.retry.thread.updatedAt) {
      staleDeletes.push({ key: entry.key, value: entry.value });
    } else if (entry.retry.nextAttemptAt <= now) {
      due.push(entry);
    }
  }
  if (backfills.length > 0 || staleDeletes.length > 0) {
    writeTransaction(db, (tx) => {
      for (const item of backfills) {
        tx.update(notifications)
          .set({ githubUpdatedAt: item.updatedAt })
          .where(and(eq(notifications.id, item.id), sql`${notifications.githubUpdatedAt} IS NULL`))
          .run();
      }
      for (const item of staleDeletes) {
        tx.delete(syncState)
          .where(and(eq(syncState.key, item.key), eq(syncState.value, item.value)))
          .run();
      }
    });
  }
  due.sort((a, b) => a.retry.nextAttemptAt - b.retry.nextAttemptAt || a.key.localeCompare(b.key));
  let attempted = 0;
  let updated = 0;
  const resolvedIds: string[] = [];
  await Promise.all(due.slice(0, RETRIES_PER_POLL).map(async (entry) => {
    // Claim and schedule the next attempt before fetching. A concurrent poll
    // cannot claim the same record, and a crash leaves a retryable lease.
    const next = { ...entry.retry, attempts: entry.retry.attempts + 1 };
    next.nextAttemptAt = now + retryDelay(next.attempts);
    const value = JSON.stringify(next);
    const claimed = await db.update(syncState).set({ value })
      .where(and(eq(syncState.key, entry.key), eq(syncState.value, entry.value))).returning({ key: syncState.key });
    if (!claimed.length) return;
    const thread = next.thread;
    const [row] = await db.select().from(notifications).where(eq(notifications.id, thread.id));
    if (row && row.isDone === 0 && (row.githubUpdatedAt ?? -1) < thread.updatedAt) {
      attempted += 1;
      const snapshot = await resolve(thread);
      if (!snapshot.ok) return;
      const changed = await db.update(notifications).set({
        subjectState: snapshot.state ?? sql`${notifications.subjectState}`,
        prMerged: thread.subjectType === "PullRequest" && snapshot.merged === true ? 1 : 0,
        sourceUrl: snapshot.url,
        githubUpdatedAt: thread.updatedAt,
      }).where(and(
        eq(notifications.id, thread.id), eq(notifications.isDone, 0),
        sql`${notifications.githubUpdatedAt} IS ${row.githubUpdatedAt}`,
        eq(notifications.createdAt, row.createdAt),
      )).returning({ id: notifications.id });
      if (changed.length > 0) {
        updated += changed.length;
        resolvedIds.push(thread.id);
      }
    }
    await db.delete(syncState).where(and(eq(syncState.key, entry.key), eq(syncState.value, value)));
  }));
  return { attempted, updated, resolvedIds };
}
