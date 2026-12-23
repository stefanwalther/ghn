import { NextResponse } from "next/server";
import { nowMs } from "@/lib/clock";
import { and, eq, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { mutedSubjects, notifications, repositories, writebackQueue } from "@/db/schema";
import {
  validateBulkInput,
  validateBulkRepoInput,
  validateBulkReposInput,
  validateSweepInput,
  type BulkRepoScope,
} from "@/lib/bulk";
import {
  cancelDelayedDrainsForIds,
  scheduleBackgroundDrain,
} from "@/lib/background-drain";
import { chunkIds } from "@/lib/batch";
import { actionableIdsQuery, sweepIdsQuery } from "@/lib/notifications-query";
import {
  clearQueuedWritebacksSync,
  enqueueWritebacksSync,
  type WritebackAction,
} from "@/lib/queue";
import { notifyQueueChanged } from "@/lib/queue-events";
import type { Db } from "@/db/client";
import { writeTransaction, type Tx } from "@/db/tx";

export const dynamic = "force-dynamic";

/** What each remote-backed action changes locally. */
const LOCAL_CHANGE: Record<WritebackAction, Partial<typeof notifications.$inferInsert>> = {
  done: { isDone: 1, localUnread: 0 },
  read: { isRead: 1, localUnread: 0 },
  unsubscribe: { isDone: 1 },
};

/**
 * Chunked update inside a transaction so 1000+ id lists stay under SQLite
 * variable caps. Transactions are synchronous, so this uses `.run()` and
 * never awaits.
 */
function updateChunked(
  tx: Pick<Db, "update">,
  ids: string[],
  set: Partial<typeof notifications.$inferInsert>
): void {
  for (const chunk of chunkIds(ids)) {
    tx.update(notifications).set(set).where(inArray(notifications.id, chunk)).run();
  }
}

function readExistingSync(
  tx: Tx,
  ids: string[]
): Array<{ id: string; repositoryId: string; subject: string }> {
  const existing: Array<{ id: string; repositoryId: string; subject: string }> = [];
  for (const chunk of chunkIds(ids)) {
    const rows = tx
      .select({
        id: notifications.id,
        repositoryId: notifications.repositoryId,
        subject: notifications.subject,
      })
      .from(notifications)
      .where(inArray(notifications.id, chunk))
      .all();
    existing.push(...rows);
  }
  return existing;
}

function commitRemoteBackedSync(
  tx: Tx,
  ids: string[],
  action: WritebackAction,
  now: number,
  mutes: Array<{ repositoryId: string; subject: string }> = [],
  affectedRepoIds: string[] = []
): void {
  updateChunked(tx, ids, LOCAL_CHANGE[action]);
  for (const mute of mutes) {
    tx.insert(mutedSubjects).values(mute).onConflictDoNothing().run();
  }
  // Once a repository's last open notification is finished, clear any
  // expired snooze so future activity days later does not revive a stale
  // Woke indicator. Active future snoozes stay untouched.
  if ((action === "done" || action === "unsubscribe") && affectedRepoIds.length > 0) {
    for (const chunk of chunkIds(affectedRepoIds)) {
      tx.update(repositories)
        .set({ snoozedUntil: null })
        .where(
          and(
            inArray(repositories.id, chunk),
            isNotNull(repositories.snoozedUntil),
            lte(repositories.snoozedUntil, now),
            sql`NOT EXISTS (SELECT 1 FROM ${notifications} WHERE ${notifications.repositoryId} = ${repositories.id} AND ${notifications.isDone} = 0)`
          )
        )
        .run();
    }
  }
  enqueueWritebacksSync(tx, ids, action, null, now);
}

/**
 * Commits a remote-backed action locally and hands the GitHub push to the
 * background, for every batch size.
 *
 * The local change, the unsubscribe mutes and the queued write-backs commit
 * in one transaction, so a failure can never leave rows hidden without the
 * work that pushes them. The response does not wait for GitHub: a push that
 * fails stays queued and is retried by the next sync.
 */
async function commitAndPushLater(
  db: Db,
  ids: string[],
  action: WritebackAction,
  extra: Record<string, unknown>,
  mutes: Array<{ repositoryId: string; subject: string }> = [],
  affectedRepoIds: string[] = []
) {
  const now = nowMs();
  writeTransaction(db, (tx) => {
    commitRemoteBackedSync(tx, ids, action, now, mutes, affectedRepoIds);
  });
  notifyQueueChanged();
  scheduleBackgroundDrain(ids, action);
  return NextResponse.json({
    updated: ids.length,
    action,
    ...extra,
    remote: "background",
    queued: ids.length,
  });
}

/**
 * Every actionable notification of the given repositories in one query:
 * not-done rows for done, unread rows for read, narrowed by the state,
 * type and age scope the client sent (the same filters as
 * GET /api/notifications, so the menu counts and the change agree). Quiet
 * digests matching the scope are included, since the client never has
 * their ids. An omitted scope covers the whole repository.
 */
async function actionableIds(
  db: Db,
  repositoryIds: string[],
  action: "done" | "read",
  scope: BulkRepoScope
): Promise<string[]> {
  const rows = await actionableIdsQuery(db, repositoryIds, action, scope, nowMs());
  return rows.map((row) => row.id);
}

async function repoWide(
  db: Db,
  repositoryIds: string[],
  action: "done" | "read",
  scope: BulkRepoScope,
  extra: Record<string, unknown>
) {
  const ids = await actionableIds(db, repositoryIds, action, scope);
  if (ids.length === 0) return NextResponse.json({ updated: 0, action, ...extra });
  return commitAndPushLater(db, ids, action, extra, [], repositoryIds);
}

function hasKey(body: unknown, key: string): body is Record<string, unknown> {
  return body != null && typeof body === "object" && key in body;
}

/**
 * Bulk triage: id-list actions, repo-wide done and read for one
 * repository, and the same for several repositories in one request.
 */
export async function POST(request: Request) {
  const { db } = await import("@/db/client");
  const body: unknown = await request.json().catch(() => null);

  // Resolved & FYI tray sweep: clears open main-flow receipts matching the
  // chosen categories and active filters in one atomic commit, delaying the
  // GitHub write-back for the undo window so Undo can cancel it cleanly.
  if (hasKey(body, "sweep")) {
    const checked = validateSweepInput(body);
    if (!checked.ok) {
      return NextResponse.json(
        { error: "sweep requires non-empty categories of release, merged, closed" },
        { status: checked.status }
      );
    }
    const now = nowMs();
    const matched = writeTransaction(db, (tx) => {
      const rows = sweepIdsQuery(tx, {
        categories: checked.categories,
        repos: checked.repos,
        types: checked.types,
        ages: checked.ages,
        excludeIds: checked.excludeIds,
        now,
      }).all();
      if (rows.length === 0) return [];
      const ids = rows.map((row) => row.id);
      const affectedRepoIds = [...new Set(rows.map((row) => row.repositoryId))];
      commitRemoteBackedSync(tx, ids, "done", now, [], affectedRepoIds);
      return ids;
    });
    if (matched.length === 0) {
      return NextResponse.json({ updated: 0, ids: [], action: "done" });
    }
    notifyQueueChanged();
    scheduleBackgroundDrain(matched, "done", { delayMs: checked.delayMs });
    return NextResponse.json({
      updated: matched.length,
      ids: matched,
      action: "done",
      remote: "background",
      queued: matched.length,
      undoWindowMs: checked.delayMs,
    });
  }

  // Repo-scoped bulk for one or several repositories:
  // { repositoryId | repositoryIds, action: "done" | "read", states?, types?, ages? }.
  // The optional filter fields mirror GET /api/notifications so the menu
  // counts and the change agree; omitting them keeps whole-repo scope for
  // direct callers.
  if (hasKey(body, "repositoryIds")) {
    const checked = validateBulkReposInput(body.repositoryIds, body.action, body);
    if (!checked.ok) {
      return NextResponse.json(
        { error: "repositoryIds must be a non-empty list and action one of done, read" },
        { status: checked.status }
      );
    }
    const { repositoryIds, action, states, types, ages } = checked;
    return repoWide(db, repositoryIds, action, { states, types, ages }, { repositoryIds });
  }

  if (hasKey(body, "repositoryId")) {
    const checked = validateBulkRepoInput(body.repositoryId, body.action, body);
    if (!checked.ok) {
      return NextResponse.json(
        { error: "repositoryId must be non-empty and action one of done, read" },
        { status: checked.status }
      );
    }
    const { repositoryId, action, states, types, ages } = checked;
    return repoWide(db, [repositoryId], action, { states, types, ages }, { repositoryId });
  }

  const checked = validateBulkInput(
    hasKey(body, "ids") ? body.ids : undefined,
    hasKey(body, "action") ? body.action : undefined
  );
  if (!checked.ok) {
    return NextResponse.json(
      { error: "ids must be non-empty and action one of done, unsubscribe, unread, read" },
      { status: checked.status }
    );
  }
  const { ids, action } = checked;

  if (action === "undo") {
    const result = writeTransaction(db, (tx) => {
      const existing = readExistingSync(tx, ids);
      if (existing.length !== ids.length) return { missing: true as const };
      // Intercept any threads still sitting in an unfired undo delay window
      // before inspecting writeback_queue. Because this transaction is
      // synchronous and sync skips delayed ids, only threads withdrawn here
      // (and still un-attempted in writeback_queue) are guaranteed never to
      // have been sent to GitHub. Any thread whose drain already fired or is
      // mid-flight falls back to localUnread=1 so future syncs keep it open.
      const withdrawnFromDelay = cancelDelayedDrainsForIds(ids);
      const unattempted = new Set<string>();
      if (withdrawnFromDelay.size > 0) {
        for (const chunk of chunkIds([...withdrawnFromDelay])) {
          const queued = tx
            .select({ threadId: writebackQueue.threadId })
            .from(writebackQueue)
            .where(
              and(
                inArray(writebackQueue.threadId, chunk),
                eq(writebackQueue.action, "done"),
                eq(writebackQueue.attempts, 0),
                isNull(writebackQueue.lastError)
              )
            )
            .all();
          for (const row of queued) unattempted.add(row.threadId);
        }
      }
      const cleared = clearQueuedWritebacksSync(tx, ids);
      const withdrawnIds = ids.filter((id) => unattempted.has(id));
      const pushedIds = ids.filter((id) => !unattempted.has(id));
      if (withdrawnIds.length > 0) {
        updateChunked(tx, withdrawnIds, { isDone: 0, localUnread: 0 });
      }
      if (pushedIds.length > 0) {
        updateChunked(tx, pushedIds, { isDone: 0, isRead: 0, localUnread: 1 });
      }
      return {
        missing: false as const,
        cleared,
        lossless: withdrawnIds.length === ids.length,
      };
    });
    if (result.missing) {
      return NextResponse.json({ error: "unknown notification id" }, { status: 422 });
    }
    if (result.cleared > 0) notifyQueueChanged();
    return NextResponse.json({
      updated: ids.length,
      action: "undo",
      lossless: result.lossless,
    });
  }

  if (action === "unread") {
    // Validate all ID chunks and apply the local mutation in one transaction so
    // a concurrent table reset cannot split validation across snapshots.
    const result = writeTransaction(db, (tx) => {
      const existing = readExistingSync(tx, ids);
      if (existing.length !== ids.length) return { missing: true as const };
      updateChunked(tx, ids, { isDone: 0, isRead: 0, localUnread: 1 });
      return { missing: false as const, cleared: clearQueuedWritebacksSync(tx, ids) };
    });
    if (result.missing) {
      return NextResponse.json({ error: "unknown notification id" }, { status: 422 });
    }
    cancelDelayedDrainsForIds(ids);
    if (result.cleared > 0) notifyQueueChanged();
    return NextResponse.json({ updated: ids.length, action });
  }

  const now = nowMs();
  const foundAll = writeTransaction(db, (tx) => {
    const existing = readExistingSync(tx, ids);
    if (existing.length !== ids.length) return false;
    const affectedRepoIds = [...new Set(existing.map((n) => n.repositoryId))];
    const mutes =
      action === "unsubscribe"
        ? [
            ...new Map(
              existing.map((n) => [
                `${n.repositoryId}::${n.subject}`,
                { repositoryId: n.repositoryId, subject: n.subject },
              ])
            ).values(),
          ]
        : [];
    commitRemoteBackedSync(tx, ids, action as WritebackAction, now, mutes, affectedRepoIds);
    return true;
  });
  if (!foundAll) {
    return NextResponse.json({ error: "unknown notification id" }, { status: 422 });
  }
  notifyQueueChanged();
  scheduleBackgroundDrain(ids, action as WritebackAction);
  return NextResponse.json({
    updated: ids.length,
    action,
    remote: "background",
    queued: ids.length,
  });
}
