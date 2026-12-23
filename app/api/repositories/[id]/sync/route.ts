import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { notifications, repositories } from "@/db/schema";
import { nowMs } from "@/lib/clock";
import {
  checkRepoExists,
  clearConnectionCache,
  clearTokenCache,
  getStoredToken,
  listRepoNotifications,
  markThreadDone,
  markThreadRead,
  probeConnection,
  resolveSubject,
  setSubscriptionIgnored,
} from "@/lib/github";
import { delayedDrainIds } from "@/lib/background-drain";
import { drainQueue, getQueuedThreadIds, queueHealthJson } from "@/lib/queue";
import { refreshActiveSubjects } from "@/lib/subject-states";
import {
  applyRemoteDone,
  clearRepoUnreachable,
  healDrainedWritebacks,
  markRepoUnreachable,
  readSyncState,
  reapplyPendingReads,
  upsertThreads,
} from "@/lib/sync";
import { invalidateThreadCache } from "@/lib/thread-preview-cache";

export const dynamic = "force-dynamic";

/**
 * Forces a full sync of a single repository directly against GitHub's
 * repository notifications endpoint, bypassing the global poll window and
 * leaving global `lastSyncAt` / `lastModified` untouched.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { db } = await import("@/db/client");
  const { id } = await params;
  const now = nowMs();

  const [repo] = await db.select().from(repositories).where(eq(repositories.id, id));
  if (!repo) {
    return NextResponse.json({ error: "unknown repository" }, { status: 404 });
  }

  const token = await getStoredToken();
  // Verify the token and connectivity up front (matching global sync) so an
  // expired credential or offline network fails fast without burning retry
  // attempts on queued write-backs, and refreshes the cached connection state.
  const probe = await probeConnection(token, { fresh: true });
  if (!probe.connected || !token) {
    return NextResponse.json({
      now,
      repositoryId: repo.id,
      fullName: repo.fullName,
      fresh: false,
      reason: probe.reason ?? "auth",
      retryable: true,
      ...(await queueHealthJson(db, now)),
    });
  }

  const repoRows = await db
    .select({ id: notifications.id })
    .from(notifications)
    .where(eq(notifications.repositoryId, repo.id));
  const repoThreadIds = new Set(repoRows.map((row) => row.id));

  // Drain pending write-backs for this repository first so GitHub reflects
  // local triage before we reconcile from GitHub's listing, skipping any
  // swept rows still inside their undo grace window.
  const pending = await getQueuedThreadIds(db);
  const delayed = delayedDrainIds();
  const repoPending = new Set(
    [...pending].filter((tid) => repoThreadIds.has(tid) && !delayed.has(tid))
  );
  if (repoPending.size > 0) {
    const drained = await drainQueue(
      db,
      (threadId, action) =>
        action === "done"
          ? markThreadDone(token, threadId)
          : action === "read"
            ? markThreadRead(token, threadId)
            : setSubscriptionIgnored(token, threadId, true),
      8,
      repoPending
    );
    await healDrainedWritebacks(db, drained.succeededItems);
  }

  const listed = await listRepoNotifications(token, repo.fullName);
  if (!listed.ok || !listed.data) {
    if (listed.reason === "auth") {
      clearTokenCache();
      clearConnectionCache();
    }
    if (listed.status === 404) {
      const exists = await checkRepoExists(token, repo.fullName);
      if (exists === false) {
        await markRepoUnreachable(db, repo.id);
        return NextResponse.json({
          now,
          repositoryId: repo.id,
          fullName: repo.fullName,
          fresh: false,
          reason: "not_found",
          unreachable: true,
          retryable: false,
          ...(await queueHealthJson(db, now)),
        });
      }
    }
    return NextResponse.json({
      now,
      repositoryId: repo.id,
      fullName: repo.fullName,
      fresh: false,
      reason: listed.reason ?? "unknown",
      retryable: true,
      ...(await queueHealthJson(db, now)),
    });
  }

  if (repo.unreachable === 1) {
    await clearRepoUnreachable(db, repo.id);
  }

  const viewerLogin = probe.viewerLogin ?? (await readSyncState(db, "viewerLogin"));
  const { threads } = listed.data;
  const summary = await upsertThreads(
    db,
    threads,
    viewerLogin,
    now,
    (thread) => resolveSubject(token, thread),
    { forceRetry: true }
  );

  const syncedThreadIds = new Set(threads.map((thread) => thread.id));
  // Drop every cached drawer preview for this repository so the next open
  // reads GitHub again.
  for (const threadId of new Set([...repoThreadIds, ...syncedThreadIds])) {
    invalidateThreadCache(threadId);
  }

  const queued = await getQueuedThreadIds(db);
  const { markedDone } = await applyRemoteDone(db, syncedThreadIds, queued, {
    repositoryId: repo.id,
  });

  // Refresh live PR/issue states for every active subject in this repository
  // (including a renamed repository target if GitHub redirected the listing).
  const targetRepoIds = new Set([repo.id, ...summary.seenRepoIds]);
  const skipIds = new Set(summary.resolvedIds);
  let subjectStatesUpdated = 0;
  for (const targetRepoId of targetRepoIds) {
    const refreshed = await refreshActiveSubjects(db, token, {
      repositoryId: targetRepoId,
      skipIds,
      syncedThreadIds,
      forceThreadChecks: true,
      now,
    });
    subjectStatesUpdated += refreshed.updated;
  }

  await reapplyPendingReads(db);

  return NextResponse.json({
    now,
    repositoryId: repo.id,
    fullName: repo.fullName,
    fresh: true,
    upserted: summary.upserted,
    markedDone,
    subjectStatesUpdated,
    unreachable: false,
    ...(await queueHealthJson(db, now)),
  });
}
