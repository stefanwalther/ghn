import { and, eq, inArray, isNull, ne, sql, type SQL } from "drizzle-orm";
import {
  notifications,
  repositories,
  syncState,
  writebackQueue,
  type NewNotification,
  type NewRepository,
  type Notification,
} from "@/db/schema";
import type { Db } from "@/db/client";
import { writeTransaction } from "@/db/tx";
import { computeNextDueAt } from "@/lib/digest";
import type { GhThread, SubjectSnapshot } from "@/lib/github";
import { chunkIds, mapWithLimit } from "@/lib/batch";
import { readSubjectRetries, recordSubjectResolutionInTx } from "@/lib/subject-retries";
import { isSyncStale } from "@/lib/sync-settings";

export function repoIdForFullName(fullName: string): string {
  return fullName.toLowerCase().replace(/\//g, "--");
}

export async function readSyncState(db: Db, key: string): Promise<string | null> {
  const rows = await db.select().from(syncState).where(eq(syncState.key, key));
  return rows[0]?.value ?? null;
}

export async function readSyncStates(db: Db, keys: string[]): Promise<Map<string, string>> {
  if (keys.length === 0) return new Map();
  const rows = await db.select().from(syncState).where(inArray(syncState.key, keys));
  return new Map(rows.map((row) => [row.key, row.value]));
}

export async function writeSyncState(db: Db, key: string, value: string): Promise<void> {
  await db
    .insert(syncState)
    .values({ key, value })
    .onConflictDoUpdate({ target: syncState.key, set: { value } });
}

export async function writeSyncStates(
  db: Db,
  entries: ReadonlyArray<readonly [string, string]>
): Promise<void> {
  if (entries.length === 0) return;
  const deduped = [...new Map(entries).entries()].map(([key, value]) => ({ key, value }));
  writeTransaction(db, (tx) => {
    tx.insert(syncState)
      .values(deduped)
      .onConflictDoUpdate({ target: syncState.key, set: { value: sql`excluded.value` } })
      .run();
  });
}

export interface SyncStatus {
  lastSyncAt: number | null;
  pollIntervalSecs: number;
  stale: boolean;
}

/** Single source for last-sync bookkeeping shared by the API routes. */
export async function readSyncStatus(db: Db, nowMs = Date.now()): Promise<SyncStatus> {
  const states = await readSyncStates(db, ["lastSyncAt", "pollIntervalSecs"]);
  const lastSyncRaw = states.get("lastSyncAt") ?? null;
  const pollRaw = states.get("pollIntervalSecs") ?? null;
  const lastSyncAt = lastSyncRaw ? Number.parseInt(lastSyncRaw, 10) : null;
  const pollIntervalSecs = Number.parseInt(pollRaw ?? "60", 10) || 60;
  const stale = isSyncStale(lastSyncAt, pollIntervalSecs, nowMs);
  return { lastSyncAt, pollIntervalSecs, stale };
}

interface RepositoryPlan {
  /** Repositories seen for the first time, written by the transaction. */
  inserts: Map<string, NewRepository>;
  /** Known repositories marked unreachable that are listed again. */
  revived: Set<string>;
}

/**
 * The repository a thread belongs to. A known repository is reused, and
 * one marked unreachable is revived; a new one is planned with the rhythm
 * its ownership implies. Nothing is written here.
 */
function planRepository(
  thread: GhThread,
  viewerLogin: string | null,
  now: number,
  knownRepos: Map<string, { unreachable: number }>,
  plan: RepositoryPlan
): string {
  const id = repoIdForFullName(thread.repoFullName);
  const existing = knownRepos.get(id);
  if (existing) {
    if (existing.unreachable === 1) {
      plan.revived.add(id);
      existing.unreachable = 0;
    }
    return id;
  }
  const owned =
    !!viewerLogin &&
    !!thread.repoOwnerLogin &&
    thread.repoOwnerLogin.toLowerCase() === viewerLogin.toLowerCase();
  const ownership = owned ? "owned" : "watched";
  const rhythm = owned ? "immediate" : "weekly";
  plan.inserts.set(id, {
    id,
    fullName: thread.repoFullName,
    ownership,
    rhythm,
    lastPromotedAt: null,
    nextDueAt: computeNextDueAt(rhythm, now),
    snoozedUntil: null,
    pinned: 0,
    unreachable: 0,
    createdAt: now,
  });
  knownRepos.set(id, { unreachable: 0 });
  return id;
}

export async function backfillDueDates(db: Db, now: number): Promise<{ backfilled: number }> {
  const rows = await db
    .select({ id: repositories.id, rhythm: repositories.rhythm })
    .from(repositories)
    .where(and(ne(repositories.rhythm, "immediate"), isNull(repositories.nextDueAt)));
  if (rows.length === 0) return { backfilled: 0 };
  writeTransaction(db, (tx) => {
    for (const repo of rows) {
      tx.update(repositories)
        .set({ nextDueAt: computeNextDueAt(repo.rhythm, now) })
        .where(eq(repositories.id, repo.id))
        .run();
    }
  });
  return { backfilled: rows.length };
}

export async function migrateSeedToLive(db: Db): Promise<{ deletedSeed: number }> {
  const deleted = await db
    .delete(notifications)
    .where(sql`${notifications.id} GLOB 'n_*'`)
    .returning({ id: notifications.id });
  return { deletedSeed: deleted.length };
}

export async function pruneEmptyRepositories(db: Db): Promise<{ pruned: number }> {
  const deleted = await db
    .delete(repositories)
    .where(
      and(
        eq(repositories.pinned, 0),
        sql`NOT EXISTS (SELECT 1 FROM ${notifications} WHERE ${notifications.repositoryId} = ${repositories.id})`
      )
    )
    .returning({ id: repositories.id });
  return { pruned: deleted.length };
}

export interface UpsertSummary {
  upserted: number;
  discoveredRepos: number;
  seenRepoIds: string[];
  resolvedIds: string[];
}

function hasSubjectApiUrl(thread: GhThread): boolean {
  return thread.subjectApiUrl.trim().length > 0;
}

function fallbackRepoUrl(thread: GhThread): string {
  return thread.repoHtmlUrl || (thread.repoFullName ? `https://github.com/${thread.repoFullName}` : "");
}

/** The stored rows of these ids, read by primary key in chunks. */
async function readRowsById(db: Db, ids: string[]): Promise<Map<string, Notification>> {
  const byId = new Map<string, Notification>();
  for (const chunk of chunkIds(ids)) {
    const rows = await db.select().from(notifications).where(inArray(notifications.id, chunk));
    for (const row of rows) byId.set(row.id, row);
  }
  return byId;
}

/** A statement parameter filled in per row of a prepared statement. */
const param = (name: string) => sql`${sql.placeholder(name)}`;

/** A placeholder for every column `row` sets, for a prepared insert. */
function placeholdersFor(row: object): Record<string, SQL> {
  return Object.fromEntries(Object.keys(row).map((key) => [key, param(key)]));
}

/** What every update of a listed row sets. */
type RowUpdate = {
  id: string;
  repositoryId: string;
  subject: string;
  subjectType: string;
  reason: string;
  createdAt: number;
  /** 1 when GitHub lists the thread as read; a local unread still wins. */
  remoteRead: number;
};

/**
 * Writes the listed threads: new repositories and rows are inserted,
 * listed rows that are not done are refreshed, and the subject lookups are
 * recorded.
 *
 * Every read and every GitHub call happens first, and all writes commit in
 * one transaction, so another writer waits for one short commit instead of
 * interleaving with hundreds of small ones, and a failure leaves the inbox
 * as it was. Only the rows the listing names are read.
 *
 * The updates guard against changes made while GitHub was answering: a row
 * marked done meanwhile is left alone, a local unread keeps the row unread,
 * and a failed lookup leaves the subject fields as they are.
 */
export async function upsertThreads(
  db: Db,
  threads: GhThread[],
  viewerLogin: string | null,
  now: number,
  resolve: (thread: GhThread) => Promise<SubjectSnapshot>,
  opts?: { forceRetry?: boolean }
): Promise<UpsertSummary> {
  // Paginated GitHub responses can repeat the same thread id on large first
  // syncs. Dedupe by id up front (freshest updatedAt wins) so the insert
  // below never sees the same new id twice.
  const deduped = new Map<string, GhThread>();
  for (const thread of threads) {
    const prev = deduped.get(thread.id);
    if (!prev || thread.updatedAt >= prev.updatedAt) {
      deduped.set(thread.id, thread);
    }
  }
  const uniqueThreads = [...deduped.values()];
  const seenRepos = new Set<string>();
  const pending: { thread: GhThread; repoId: string }[] = [];
  const existingRepos = await db
    .select({ id: repositories.id, unreachable: repositories.unreachable })
    .from(repositories);
  const knownRepos = new Map(existingRepos.map((r) => [r.id, { unreachable: r.unreachable }]));
  const repoPlan: RepositoryPlan = { inserts: new Map(), revived: new Set() };
  for (const thread of uniqueThreads) {
    if (!thread.repoFullName) continue;
    const repoId = planRepository(thread, viewerLogin, now, knownRepos, repoPlan);
    seenRepos.add(repoId);
    pending.push({ thread, repoId });
  }
  const existingById = await readRowsById(
    db,
    pending.map(({ thread }) => thread.id)
  );
  const retries = await readSubjectRetries(db);
  const toResolve = pending.filter(({ thread }) => {
    if (!hasSubjectApiUrl(thread)) return false;
    const row = existingById.get(thread.id);
    if (!row || row.isDone === 1) return row === undefined;
    const retry = retries.get(thread.id);
    if (!opts?.forceRetry && retry && retry.retry.thread.updatedAt >= thread.updatedAt) return false;
    return (row.githubUpdatedAt ?? 0) < thread.updatedAt;
  });
  const resolved = await mapWithLimit(toResolve, 12, async ({ thread }) => ({
    id: thread.id,
    snapshot: await resolve(thread),
  }));
  const snapshotById = new Map(resolved.map((r) => [r.id, r.snapshot]));

  const inserts: NewNotification[] = [];
  const resolvedUpdates: Array<RowUpdate & {
    githubUpdatedAt: number;
    subjectState: string | null;
    prMerged: number;
    sourceUrl: string;
  }> = [];
  const settledUpdates: Array<RowUpdate & { githubUpdatedAt: number }> = [];
  const plainUpdates: RowUpdate[] = [];
  const resolutions: Array<{ thread: GhThread; ok: boolean }> = [];
  const resolvedIds: string[] = [];
  let upserted = 0;
  for (const { thread, repoId } of pending) {
    const row = existingById.get(thread.id);
    const snapshot = snapshotById.get(thread.id);
    const noSubjectUrl = !hasSubjectApiUrl(thread);
    const subject = thread.subjectTitle.slice(0, 200) || "Untitled";
    if (!row) {
      inserts.push({
        id: thread.id,
        repositoryId: repoId,
        subject,
        subjectType: thread.subjectType,
        subjectState: snapshot?.ok ? snapshot.state : null,
        reason: thread.reason,
        createdAt: thread.updatedAt,
        githubUpdatedAt: noSubjectUrl || snapshot?.ok ? thread.updatedAt : null,
        isRead: thread.unread ? 0 : 1,
        isDone: 0,
        localUnread: 0,
        prMerged:
          thread.subjectType === "PullRequest" && snapshot?.ok && snapshot.merged === true ? 1 : 0,
        sourceUrl: noSubjectUrl ? fallbackRepoUrl(thread) : (snapshot?.url ?? ""),
      });
    } else if (row.isDone === 1) {
      continue;
    } else {
      const update: RowUpdate = {
        id: thread.id,
        repositoryId: repoId,
        subject,
        subjectType: thread.subjectType,
        reason: thread.reason,
        createdAt: thread.updatedAt,
        remoteRead: thread.unread ? 0 : 1,
      };
      if (snapshot?.ok) {
        resolvedUpdates.push({
          ...update,
          githubUpdatedAt: thread.updatedAt,
          subjectState: snapshot.state ?? null,
          prMerged: thread.subjectType === "PullRequest" && snapshot.merged === true ? 1 : 0,
          sourceUrl: snapshot.url,
        });
      } else if (noSubjectUrl) {
        if (changed(row, update) || row.githubUpdatedAt !== thread.updatedAt) {
          settledUpdates.push({ ...update, githubUpdatedAt: thread.updatedAt });
        }
      } else if (changed(row, update)) {
        plainUpdates.push(update);
      }
    }
    if (snapshot) {
      if (snapshot.ok) resolvedIds.push(thread.id);
      // A lookup that worked only needs bookkeeping when a retry is stored.
      if (!snapshot.ok || retries.has(thread.id)) {
        resolutions.push({ thread, ok: snapshot.ok });
      }
    }
    upserted += 1;
  }

  writeTransaction(db, (tx) => {
    // One prepared statement per table, run once per row. Drizzle builds the
    // SQL of a multi-row insert again on every call, and on a first sync of
    // 10,000 threads that costs three times the inserts themselves.
    const newRepos = [...repoPlan.inserts.values()];
    if (newRepos.length > 0) {
      const statement = tx
        .insert(repositories)
        .values(placeholdersFor(newRepos[0]!) as unknown as NewRepository)
        .onConflictDoNothing()
        .prepare();
      for (const repo of newRepos) statement.run(repo);
    }
    for (const chunk of chunkIds([...repoPlan.revived])) {
      tx.update(repositories).set({ unreachable: 0 }).where(inArray(repositories.id, chunk)).run();
    }
    // A row another sync inserted meanwhile is left to that sync.
    if (inserts.length > 0) {
      const statement = tx
        .insert(notifications)
        .values(placeholdersFor(inserts[0]!) as unknown as NewNotification)
        .onConflictDoNothing()
        .prepare();
      for (const row of inserts) statement.run(row);
    }

    const listed = {
      repositoryId: param("repositoryId"),
      subject: param("subject"),
      subjectType: param("subjectType"),
      reason: param("reason"),
      createdAt: param("createdAt"),
      isRead: sql`case when ${notifications.localUnread} = 1 then 0 else ${sql.placeholder("remoteRead")} end`,
    };
    const notDone = and(eq(notifications.id, param("id")), eq(notifications.isDone, 0));
    if (resolvedUpdates.length > 0) {
      const statement = tx
        .update(notifications)
        .set({
          ...listed,
          githubUpdatedAt: param("githubUpdatedAt"),
          subjectState: sql`coalesce(${sql.placeholder("subjectState")}, ${notifications.subjectState})`,
          prMerged: param("prMerged"),
          sourceUrl: param("sourceUrl"),
        })
        .where(notDone)
        .prepare();
      for (const values of resolvedUpdates) statement.run(values);
    }
    if (settledUpdates.length > 0) {
      const statement = tx
        .update(notifications)
        .set({ ...listed, githubUpdatedAt: param("githubUpdatedAt") })
        .where(notDone)
        .prepare();
      for (const values of settledUpdates) statement.run(values);
    }
    if (plainUpdates.length > 0) {
      const statement = tx.update(notifications).set(listed).where(notDone).prepare();
      for (const values of plainUpdates) statement.run(values);
    }

    for (const { thread, ok } of resolutions) {
      recordSubjectResolutionInTx(tx, thread, ok, now);
    }
  });

  const discoveredRepos = seenRepos.size;
  return { upserted, discoveredRepos, seenRepoIds: [...seenRepos], resolvedIds };
}

/** Whether refreshing `row` from the listing would change what is stored. */
function changed(row: Notification, update: RowUpdate): boolean {
  const isRead = row.localUnread === 1 ? 0 : update.remoteRead;
  return (
    row.repositoryId !== update.repositoryId ||
    row.subject !== update.subject ||
    row.subjectType !== update.subjectType ||
    row.reason !== update.reason ||
    row.createdAt !== update.createdAt ||
    row.isRead !== isRead
  );
}

export async function applyRemoteDone(
  db: Db,
  seenIds: Set<string>,
  queuedThreadIds: Set<string>,
  opts?: { repositoryId?: string }
): Promise<{ markedDone: number }> {
  const where = opts?.repositoryId
    ? and(
        eq(notifications.isDone, 0),
        eq(notifications.localUnread, 0),
        eq(notifications.repositoryId, opts.repositoryId)
      )
    : and(eq(notifications.isDone, 0), eq(notifications.localUnread, 0));
  const rows = await db
    .select({ id: notifications.id })
    .from(notifications)
    .where(where);
  const missing = rows
    .map((r) => r.id)
    .filter((id) => !id.startsWith("n_") && !seenIds.has(id) && !queuedThreadIds.has(id));
  if (missing.length > 0) {
    writeTransaction(db, (tx) => {
      for (const chunk of chunkIds(missing)) {
        tx.update(notifications)
          .set({ isDone: 1 })
          .where(inArray(notifications.id, chunk))
          .run();
      }
    });
  }
  return { markedDone: missing.length };
}

export async function markRepoUnreachable(db: Db, repoId: string): Promise<void> {
  await db.update(repositories).set({ unreachable: 1 }).where(eq(repositories.id, repoId));
}

export async function clearRepoUnreachable(db: Db, repoId: string): Promise<void> {
  await db.update(repositories).set({ unreachable: 0 }).where(eq(repositories.id, repoId));
}

/**
 * Heals rows queued before local-first write-back (where `isDone` or `isRead`
 * might still be 0). New bulk calls already update locally, so this is a
 * no-op for them.
 */
export async function healDrainedWritebacks(
  db: Db,
  succeededItems: ReadonlyArray<{ threadId: string; action: "done" | "read" | "unsubscribe" }>
): Promise<void> {
  const doneIds = succeededItems
    .filter((i) => i.action === "done" || i.action === "unsubscribe")
    .map((i) => i.threadId);
  const readIds = succeededItems
    .filter((i) => i.action === "read")
    .map((i) => i.threadId);
  if (doneIds.length === 0 && readIds.length === 0) return;
  writeTransaction(db, (tx) => {
    for (const chunk of chunkIds(doneIds)) {
      tx.update(notifications)
        .set({ isDone: 1, localUnread: 0 })
        .where(inArray(notifications.id, chunk))
        .run();
    }
    for (const chunk of chunkIds(readIds)) {
      tx.update(notifications)
        .set({ isRead: 1, localUnread: 0 })
        .where(inArray(notifications.id, chunk))
        .run();
    }
  });
}

export async function reapplyPendingReads(db: Db): Promise<{ restored: number }> {
  const queued = await db
    .select({ threadId: writebackQueue.threadId })
    .from(writebackQueue)
    .where(eq(writebackQueue.action, "read"));
  const readIds = queued.map((r) => r.threadId);
  if (readIds.length === 0) return { restored: 0 };
  writeTransaction(db, (tx) => {
    for (const chunk of chunkIds(readIds)) {
      tx.update(notifications)
        .set({ isRead: 1 })
        .where(and(inArray(notifications.id, chunk), eq(notifications.localUnread, 0)))
        .run();
    }
  });
  return { restored: readIds.length };
}
