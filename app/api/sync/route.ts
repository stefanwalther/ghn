import { NextResponse } from "next/server";
import { nowMs } from "@/lib/clock";
import { and, eq, inArray, sql } from "drizzle-orm";
import { notifications, repositories } from "@/db/schema";
import { writeTransaction } from "@/db/tx";
import {
  checkRepoExists,
  clearConnectionCache,
  clearTokenCache,
  getStoredToken,
  listNotifications,
  markThreadDone,
  markThreadRead,
  probeConnection,
  resolveSubject,
  setSubscriptionIgnored,
} from "@/lib/github";
import { chunkIds, mapWithLimit } from "@/lib/batch";
import {
  applyRemoteDone,
  backfillDueDates,
  markRepoUnreachable,
  migrateSeedToLive,
  pruneEmptyRepositories,
  readSyncState,
  readSyncStates,
  reapplyPendingReads,
  upsertThreads,
  writeSyncState,
  writeSyncStates,
} from "@/lib/sync";
import { drainQueue, getQueuedThreadIds, queueHealth } from "@/lib/queue";
import { retryPendingSubjects } from "@/lib/subject-retries";
import { invalidateThreadCache } from "@/lib/thread-preview-cache";
import {
  applyActiveSubjectUpdates,
  prefetchActiveSubjects,
  refreshActiveSubjects,
} from "@/lib/subject-states";

export const dynamic = "force-dynamic";

/** Queue fields shared by every sync response shape. */
async function queueJson(db: Parameters<typeof queueHealth>[0], now: number) {
  const health = await queueHealth(db, now);
  return {
    queueDepth: health.depth,
    queueOldestAgeMs: health.oldestAgeMs,
    queueReasonBreakdown: health.reasonBreakdown,
  };
}

async function refreshUnreachableFlags(
  token: string,
  seenRepoIds: Set<string>
): Promise<void> {
  const { db } = await import("@/db/client");
  const rows = await db
    .selectDistinct({ repositoryId: notifications.repositoryId })
    .from(notifications)
    .where(and(eq(notifications.isDone, 0), sql`${notifications.id} NOT GLOB 'n_*'`));
  const repoIds = rows
    .map((row) => row.repositoryId)
    .filter((repositoryId) => !seenRepoIds.has(repositoryId));
  if (repoIds.length === 0) return;
  const fullNames = new Map<string, string>();
  for (const chunk of chunkIds(repoIds)) {
    const repoRows = await db
      .select({ id: repositories.id, fullName: repositories.fullName })
      .from(repositories)
      .where(inArray(repositories.id, chunk));
    for (const repo of repoRows) {
      if (repo.fullName) fullNames.set(repo.id, repo.fullName);
    }
  }
  await mapWithLimit([...fullNames.entries()], 8, async ([repoId, fullName]) => {
    const exists = await checkRepoExists(token, fullName);
    if (exists === false) {
      await markRepoUnreachable(db, repoId);
    }
  });
}

export async function POST(request: Request) {
  const { db } = await import("@/db/client");
  const body = await request.json().catch(() => null);
  const forceFull = body?.full === true;
  const now = nowMs();

  const token = await getStoredToken();
  // A sync always asks GitHub again; its answer refreshes the cached check
  // the connection route serves.
  const probe = await probeConnection(token, { fresh: true });
  if (!probe.connected || !token) {
    const lastSyncAt = Number.parseInt((await readSyncState(db, "lastSyncAt")) ?? "0", 10) || null;
    return NextResponse.json({
      now,
      lastSyncAt,
      fresh: false,
      reason: probe.reason ?? "auth",
      retryable: true,
      ...(await queueJson(db, now)),
    });
  }

  const pending = await getQueuedThreadIds(db);
  if (pending.size > 0) {
    const drained = await drainQueue(db, (threadId, action) =>
      action === "done"
        ? markThreadDone(token, threadId)
        : action === "read"
          ? markThreadRead(token, threadId)
          : setSubscriptionIgnored(token, threadId, true)
    );
    // Heal rows queued before local-first write-back (isDone/isRead still 0).
    // New bulk calls already hide locally, so this is a no-op for them.
    const doneIds = drained.succeededItems
      .filter((i) => i.action === "done" || i.action === "unsubscribe")
      .map((i) => i.threadId);
    const readIds = drained.succeededItems
      .filter((i) => i.action === "read")
      .map((i) => i.threadId);
    if (doneIds.length > 0 || readIds.length > 0) {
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
  }

  const syncStates = await readSyncStates(db, [
    "lastSyncAt",
    "lastModified",
    "pollIntervalSecs",
    "seedReposPruned",
  ]);
  const lastSyncRaw = syncStates.get("lastSyncAt") ?? null;
  const lastSyncAt = lastSyncRaw ? Number.parseInt(lastSyncRaw, 10) : null;
  const lastModified = syncStates.get("lastModified") ?? null;
  const pollIntervalSecs =
    Number.parseInt(syncStates.get("pollIntervalSecs") ?? "60", 10) || 60;
  const isFirstSync = lastSyncAt === null;

  if (!isFirstSync && !forceFull && now - lastSyncAt < pollIntervalSecs * 1000) {
    return NextResponse.json({
      now,
      lastSyncAt,
      fresh: true,
      pollIntervalSecs,
      upserted: 0,
      markedDone: 0,
      discoveredRepos: 0,
      ...(await queueJson(db, now)),
      notModified: true,
    });
  }

  if (isFirstSync) {
    await migrateSeedToLive(db);
  }
  await backfillDueDates(db, now);
  if (syncStates.get("seedReposPruned") !== "1") {
    await pruneEmptyRepositories(db);
    await writeSyncState(db, "seedReposPruned", "1");
  }

  const full = forceFull || isFirstSync;
  // On incremental syncs, overlap the read-only GraphQL subject refresh with
  // `/notifications?since=` so the two main network legs run concurrently.
  // Prefetched results are only applied after `/notifications` succeeds.
  const [listed, prefetched] = await Promise.all([
    listNotifications(token, {
      since: full || !lastSyncAt ? null : new Date(lastSyncAt).toISOString(),
      ifModifiedSince: full ? null : lastModified,
      full,
    }),
    full ? Promise.resolve(null) : prefetchActiveSubjects(db, token),
  ]);
  if (!listed.ok || !listed.data) {
    if (listed.reason === "auth") {
      // The token stopped working between the check and the listing. Drop
      // both caches so the next request reads the credential again.
      clearTokenCache();
      clearConnectionCache();
    }
    return NextResponse.json({
      now,
      lastSyncAt,
      fresh: false,
      reason: listed.reason ?? "unknown",
      retryable: true,
      ...(await queueJson(db, now)),
    });
  }

  const { threads, notModified, lastModified: nextModified, pollIntervalSecs: nextPoll } = listed.data;
  const nextStates: Array<[string, string]> = [["pollIntervalSecs", String(nextPoll)]];
  if (nextModified) {
    nextStates.push(["lastModified", nextModified]);
  }
  if (probe.viewerLogin) {
    nextStates.push(["viewerLogin", probe.viewerLogin]);
  }
  await writeSyncStates(db, nextStates);

  if (notModified) {
    const retried = await retryPendingSubjects(db, now, (thread) => resolveSubject(token, thread));
    const skipIds = new Set(retried.resolvedIds);
    if (prefetched) {
      await applyActiveSubjectUpdates(db, token, prefetched, { skipIds, now });
    } else {
      await refreshActiveSubjects(db, token, { skipIds, now });
    }
    await reapplyPendingReads(db);
    await writeSyncState(db, "lastSyncAt", String(now));
    return NextResponse.json({
      now,
      lastSyncAt: now,
      fresh: true,
      pollIntervalSecs: nextPoll,
      upserted: 0,
      markedDone: 0,
      discoveredRepos: 0,
      ...(await queueJson(db, now)),
      notModified: true,
    });
  }

  const summary = await upsertThreads(
    db,
    threads,
    probe.viewerLogin,
    now,
    (t) => resolveSubject(token, t)
  );
  const syncedThreadIds = new Set(threads.map((t) => t.id));
  // Threads that changed on GitHub get a fresh drawer preview next time.
  for (const id of syncedThreadIds) invalidateThreadCache(id);
  let markedDone = 0;
  if (full) {
    // Check unreachable repositories before applyRemoteDone marks their
    // disappeared threads done, so active repos that were deleted or lost
    // access are still detected while historical done-only repos stay skipped.
    await refreshUnreachableFlags(token, new Set(summary.seenRepoIds));
    const queued = await getQueuedThreadIds(db);
    markedDone = (await applyRemoteDone(db, syncedThreadIds, queued)).markedDone;
  }

  const retried = await retryPendingSubjects(db, now, (thread) => resolveSubject(token, thread));
  const skipIds = new Set([...summary.resolvedIds, ...retried.resolvedIds]);
  if (prefetched) {
    await applyActiveSubjectUpdates(db, token, prefetched, { skipIds, syncedThreadIds, now });
  } else {
    await refreshActiveSubjects(db, token, { skipIds, syncedThreadIds, now });
  }
  // Upsert and thread refresh recompute isRead from the remote unread flag,
  // which would revert a locally-read row whose PATCH is still queued.
  // Restore those while the retry is pending; explicit unread rows
  // (localUnread=1) are left alone.
  await reapplyPendingReads(db);
  await writeSyncState(db, "lastSyncAt", String(now));

  return NextResponse.json({
    now,
    lastSyncAt: now,
    fresh: true,
    pollIntervalSecs: nextPoll,
    upserted: summary.upserted,
    markedDone,
    discoveredRepos: summary.discoveredRepos,
    ...(await queueJson(db, now)),
  });
}
