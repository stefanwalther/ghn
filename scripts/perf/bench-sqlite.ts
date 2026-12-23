/**
 * SQLite and API micro-benchmark for the performance harness.
 *
 * Usage: bun run scripts/perf/bench-sqlite.ts [--sizes 500,2500,10000] [--json]
 *
 * Measures, at each size, against an isolated database under the system
 * temp directory:
 *
 *   upsert insert   a first sync writing every thread into an empty inbox
 *   upsert update   a second sync touching every thread again
 *   insert lock     how long the first sync holds the write lock: the
 *   update lock     time inside its write transactions, which is all the
 *                   time other writers wait (readers never wait in WAL)
 *   inbox GET       the median time of `GET /api/notifications`, and its
 *                   JSON payload size
 *   drain           draining a queue of "done" intents against a remote
 *                   that answers instantly
 *   muted rows      rows left after muting the same subject twice (1 is
 *                   correct, 2 means the duplicate slipped through)
 *   busy errors     writes that fail with SQLITE_BUSY while another
 *                   connection holds the write lock for 300 ms
 *
 * Nothing contacts GitHub: subject lookups and remote writes are answered
 * in-process. The real inbox database is never opened.
 */
import { count, eq, sql } from "drizzle-orm";
import {
  mutedSubjects,
  notifications,
  repositories,
  syncState,
  writebackQueue,
  type NewNotification,
  type NewRepository,
} from "@/db/schema";
import type { Db } from "@/db/client";
import { writeTransaction } from "@/db/tx";
import { formatDueDate, isDue } from "@/lib/digest";
import { TYPE_FILTERS } from "@/lib/filters";
import type { GhThread, SubjectSnapshot } from "@/lib/github";
import {
  actionableIdsQuery,
  encodeCursor,
  inboxFacetQuery,
  inboxOpenPageQuery,
  inboxPageQuery,
  inboxQuietOrderQuery,
  readInboxPage,
  type InboxDigestGroup,
  type InboxFacets,
  type InboxPage,
  type InboxPageItem,
  type InboxQuery,
  type NotificationCursor,
} from "@/lib/notifications-query";
import { formatSnoozeUntil, isSnoozed, isWoke, wokeAtOf } from "@/lib/snooze";
import {
  drainQueue,
  drainWritebacks,
  enqueueWritebacks,
  failedWritebackDepth,
  queueHealthSummary,
} from "@/lib/queue";
import { upsertThreads, writeSyncState } from "@/lib/sync";
import {
  assertScratchPath,
  buildSyntheticDataset,
  perfScratchDir,
  PERF_NOW,
  seedSynthetic,
  syntheticSubjectPath,
  type ScaleSpec,
  type SyntheticItem,
} from "./seed-synthetic";

export interface BenchResult {
  size: number;
  upserted: number;
  updated: number;
  upsertInsertMs: number;
  upsertUpdateMs: number;
  /** Time inside write transactions, which is what blocks other writers. */
  upsertInsertLockMs: number;
  upsertUpdateLockMs: number;
  inboxItems: number;
  inboxMs: number;
  inboxBytes: number;
  drained: number;
  drainMs: number;
  mutedRows: number;
  /** Only measured by the command-line run, which owns a second process. */
  busyErrors: number | null;
  busyMaxWaitMs: number | null;
}

export interface SkewedBenchResult {
  totalRows: number;
  scopedBulkReadCount: number;
  scopedBulkReadMs: number;
  queueHealthSummaryMs: number;
  failedDepthMs: number;
  quietOrderMs: number;
  /** Join-free open-inbox page query on the 70%-quiet open skewed dataset. */
  openPageMs: number;
  /** Legacy LEFT JOIN open-inbox page query on the same dataset for baseline comparison. */
  legacyOpenPageMs: number;
  age7dFacetMs: number;
  sevenRepoInboxMs: number;
  /** Legacy non-transactional LEFT JOIN 7-repo read on the identical fixture. */
  legacySevenRepoInboxMs: number;
  drain400Ms: number;
  /** Peak `-wal` size sampled after committed drain flushes, before final checkpoint. */
  drain400WalBytes: number | null;
  /** Settled `-wal` size after `drainWritebacks` finishes its non-blocking checkpoint. */
  drain400SettledWalBytes: number | null;
  rateLimitStopped: boolean;
  rateLimitUntouched: number;
}

const INBOX_RUNS = 5;
const STAND_IN_API = "http://127.0.0.1:9";

/** The shape every size shares: 85% in the main flow, up to 200 repositories. */
export function benchSpec(size: number): ScaleSpec {
  return { notifications: size, mainFlow: Math.round(size * 0.85), repos: Math.min(200, size) };
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

function toThread(item: SyntheticItem, updatedAt: number): GhThread {
  const path = syntheticSubjectPath(item);
  return {
    id: item.id,
    unread: !item.isRead,
    reason: item.reason,
    updatedAt,
    subjectTitle: item.subject,
    subjectType: item.subjectType,
    subjectApiUrl: path ? `${STAND_IN_API}${path}` : "",
    repoFullName: item.repoFullName,
    repoOwnerLogin: item.repoFullName.split("/")[0] ?? "",
    repoHtmlUrl: `https://github.com/${item.repoFullName}`,
    threadUrl: `${STAND_IN_API}/notifications/threads/${item.id}`,
  };
}

async function clearTables(db: Db): Promise<void> {
  await db.delete(writebackQueue);
  await db.delete(mutedSubjects);
  await db.delete(notifications);
  await db.delete(repositories);
  await db.delete(syncState);
}

async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const start = performance.now();
  const value = await fn();
  return { ms: performance.now() - start, value };
}

/**
 * Runs `fn` and adds up the time spent inside `db.transaction`, which is
 * how long `fn` held the write lock.
 */
async function lockHeld<T>(db: Db, fn: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const original = db.transaction;
  let held = 0;
  const timedTransaction = function (this: Db, ...args: Parameters<Db["transaction"]>) {
    const start = performance.now();
    try {
      return original.apply(this, args);
    } finally {
      held += performance.now() - start;
    }
  };
  Object.defineProperty(db, "transaction", { value: timedTransaction, configurable: true });
  try {
    const value = await fn();
    return { ms: held, value };
  } finally {
    delete (db as { transaction?: unknown }).transaction;
  }
}

/** Runs every in-process phase at one size. */
export async function benchSize(db: Db, size: number): Promise<BenchResult> {
  const dataset = buildSyntheticDataset(benchSpec(size), PERF_NOW);
  const byId = new Map(dataset.items.map((item) => [item.id, item]));
  const resolve = async (thread: GhThread): Promise<SubjectSnapshot> => {
    const item = byId.get(thread.id);
    return {
      ok: true,
      url: item?.sourceUrl ?? "",
      state: item?.subjectState ?? null,
      merged: item?.prMerged ?? null,
    };
  };

  // A first sync into an empty inbox, then a second one that touches every
  // thread again.
  await clearTables(db);
  const first = dataset.items.map((item) => toThread(item, item.createdAt));
  const insertLock = await lockHeld(db, () =>
    timed(() => upsertThreads(db, first, "acme", PERF_NOW, resolve))
  );
  const insert = insertLock.value;
  const second = dataset.items.map((item) => toThread(item, item.createdAt + 60_000));
  const updateLock = await lockHeld(db, () =>
    timed(() => upsertThreads(db, second, "acme", PERF_NOW, resolve))
  );
  const update = updateLock.value;

  // The inbox read, against the seeded shape the browser profile uses.
  await clearTables(db);
  await seedSynthetic(db, dataset);
  const { GET } = await import("@/app/api/notifications/route");
  const readInbox = async () => {
    const res = await GET(new Request("http://localhost/api/notifications"));
    return res.text();
  };
  await readInbox();
  const inboxTimes: number[] = [];
  let body = "";
  for (let run = 0; run < INBOX_RUNS; run += 1) {
    const { ms, value } = await timed(readInbox);
    inboxTimes.push(ms);
    body = value;
  }
  const inbox = JSON.parse(body) as { mainFlow: unknown[] };

  // Draining queued intents, with the remote answering instantly so the
  // measurement is the local bookkeeping alone.
  const ids = dataset.items.map((item) => item.id);
  await enqueueWritebacks(db, ids, "done", null, PERF_NOW);
  const drain = await timed(() => drainQueue(db, async () => ({ ok: true }), 8));

  // The bulk route's mute, twice for the same subject.
  const sample = dataset.items[0]!;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await db
      .insert(mutedSubjects)
      .values({ repositoryId: sample.repositoryId, subject: sample.subject })
      .onConflictDoNothing();
  }
  const [muted] = await db.select({ n: count() }).from(mutedSubjects);

  return {
    size,
    upserted: insert.value.upserted,
    updated: update.value.upserted,
    upsertInsertMs: insert.ms,
    upsertUpdateMs: update.ms,
    upsertInsertLockMs: insertLock.ms,
    upsertUpdateLockMs: updateLock.ms,
    inboxItems: inbox.mainFlow.length,
    inboxMs: median(inboxTimes),
    inboxBytes: Buffer.byteLength(body),
    drained: drain.value.processed,
    drainMs: drain.ms,
    mutedRows: muted?.n ?? 0,
    busyErrors: null,
    busyMaxWaitMs: null,
  };
}

const SKEWED_RUNS = 5;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Mirrors the pre-optimization merge-base `readInboxPage` path (separate
 * queries outside `readTransaction`, legacy `LEFT JOIN` `inboxPageQuery`, and
 * full facet, collapsed-digest, and page-item response building) so `benchSkewed`
 * compares complete inbox reads apples-to-apples on the identical dataset.
 */
async function readLegacyInboxPage(
  db: Db,
  query: InboxQuery,
  page: { limit: number; cursor: NotificationCursor | null }
): Promise<InboxPage> {
  const { filters, now } = query;
  const repos = await db.select().from(repositories);
  const reposById = new Map(repos.map((repo) => [repo.id, repo]));
  const groups = await inboxFacetQuery(db, query);

  const repoFilter = filters.repos.length === 0 ? null : new Set(filters.repos);
  const perRepo = new Map<
    string,
    {
      main: number;
      quiet: number;
      resolved: number;
      pending: number;
      unread: number;
      quietUnread: number;
    }
  >();
  const resolvedSummary = { release: 0, merged: 0, closed: 0, total: 0 };
  const reasonCounts = new Map<string, number>();
  const typeCount: Record<string, number> = { all: 0, pull_request: 0, merged: 0, closed: 0 };
  for (const group of groups) {
    const repo = reposById.get(group.repositoryId);
    const showsOpen = !repo || (!isSnoozed(repo.snoozedUntil, now) && isDue(repo, now));
    const inMain = group.isDone === 1 || showsOpen;
    const stats = perRepo.get(group.repositoryId) ?? {
      main: 0,
      quiet: 0,
      resolved: 0,
      pending: 0,
      unread: 0,
      quietUnread: 0,
    };
    const groupResolved =
      group.resolvedRelease + group.resolvedMerged + group.resolvedClosed;
    if (inMain) {
      stats.main += group.typed;
      if (group.isDone === 0) {
        stats.resolved += groupResolved;
      }
    } else {
      stats.quiet += group.typed;
      stats.quietUnread += group.typedUnread;
    }
    if (group.isDone === 0) stats.pending += group.typed;
    stats.unread += group.typedUnread;
    perRepo.set(group.repositoryId, stats);

    if (inMain && (repoFilter === null || repoFilter.has(group.repositoryId))) {
      typeCount.all! += group.total;
      typeCount.pull_request! += group.pullRequests;
      typeCount.merged! += group.merged;
      typeCount.closed! += group.closed;
      reasonCounts.set(group.reason, (reasonCounts.get(group.reason) ?? 0) + group.total);
      if (group.isDone === 0) {
        resolvedSummary.release += group.resolvedRelease;
        resolvedSummary.merged += group.resolvedMerged;
        resolvedSummary.closed += group.resolvedClosed;
        resolvedSummary.total += groupResolved;
      }
    }
  }

  const facets: InboxFacets = {
    types: TYPE_FILTERS.map((t) => ({
      value: t.value,
      label: t.label,
      count: typeCount[t.value] ?? reasonCounts.get(t.value) ?? 0,
    })),
    repos: repos.map((repo) => {
      const stats = perRepo.get(repo.id);
      return {
        id: repo.id,
        fullName: repo.fullName,
        main: stats?.main ?? 0,
        quiet: stats?.quiet ?? 0,
        resolved: stats?.resolved ?? 0,
        pending: stats?.pending ?? 0,
        unread: stats?.unread ?? 0,
        snoozedUntil: repo.snoozedUntil,
        isSnoozed: isSnoozed(repo.snoozedUntil, now),
        isWoke: isWoke(repo.snoozedUntil, now),
        wokeAt: wokeAtOf(repo.snoozedUntil, now),
        rhythm: repo.rhythm,
      };
    }),
  };

  const inView = [...perRepo].filter(([id]) => repoFilter === null || repoFilter.has(id));
  const totalCount = inView.reduce((total, [, stats]) => total + stats.main, 0);
  const quietInView = inView.filter(([, stats]) => stats.quiet > 0);
  const newestQuiet = new Map(
    quietInView.length === 0
      ? []
      : (await inboxQuietOrderQuery(db, query, quietInView.map(([id]) => id))).map((row) => [
          row.repositoryId,
          row.newest ?? "",
        ])
  );

  const collapsedSection: InboxDigestGroup[] = quietInView
    .sort(([a], [b]) => ((newestQuiet.get(a) ?? "") < (newestQuiet.get(b) ?? "") ? 1 : -1))
    .map(([repositoryId, stats]) => {
      const repo = reposById.get(repositoryId);
      return {
        repositoryId,
        repositoryName: repo?.fullName ?? repositoryId,
        rhythm: repo?.rhythm ?? "weekly",
        nextDueAt: repo?.nextDueAt ?? null,
        nextDueLabel: formatDueDate(repo?.nextDueAt ?? null),
        pendingCount: stats.quiet,
        unreadCount: stats.quietUnread,
        items: [],
        isSnoozed: repo ? isSnoozed(repo.snoozedUntil, now) : false,
        snoozeLabel: formatSnoozeUntil(repo?.snoozedUntil ?? null, now),
        isWoke: repo ? isWoke(repo.snoozedUntil, now) : false,
        wokeAt: repo ? wokeAtOf(repo.snoozedUntil, now) : null,
      };
    });

  const rows = await inboxPageQuery(db, query, page);
  const hasMore = rows.length > page.limit;
  const pageRows = hasMore ? rows.slice(0, page.limit) : rows;
  const last = pageRows[pageRows.length - 1];
  const mainFlow = pageRows.map((row): InboxPageItem => {
    const justPromoted =
      row.rhythm === "immediate" && row.lastPromotedAt != null && now - row.lastPromotedAt < DAY_MS;
    const wokeAt =
      row.isDone === 0 && row.knownRepository !== null
        ? wokeAtOf(row.snoozedUntil ?? null, now)
        : null;
    return {
      id: row.id,
      repositoryId: row.repositoryId,
      repositoryName: row.repositoryName ?? row.repositoryId,
      subject: row.subject,
      subjectType: row.subjectType ?? null,
      subjectState: row.subjectState ?? null,
      reason: row.reason,
      prMerged: row.prMerged === 1,
      createdAt: row.createdAt,
      isRead: row.isRead,
      isDone: row.isDone,
      localUnread: row.localUnread === 1,
      sourceUrl: row.sourceUrl,
      due: true,
      dueLabel:
        row.isDone === 0 &&
        row.knownRepository !== null &&
        (row.rhythm !== "immediate" || justPromoted)
          ? "Digest due"
          : null,
      isWoke: wokeAt !== null,
      wokeAt,
    };
  });

  return {
    totalCount,
    hasMore,
    nextCursor: hasMore && last ? encodeCursor({ createdAt: last.createdAt, id: last.id }) : null,
    mainFlow,
    collapsedSection,
    facets,
    resolvedSummary,
  };
}

/**
 * Benchmarks skewed-history workloads (90% done rows, mostly quiet open rows
 * across weekly repos): scoped bulk `read`, queue health summary, partial
 * failed-depth count, type-unfiltered quiet-digest ordering, `age=7d` facets,
 * 7-repo multi-select inbox reads, and 400-item `drainWritebacks` WAL growth
 * plus rate-limit early cutoff.
 */
export async function benchSkewed(
  db: Db,
  opts?: {
    totalRows?: number;
    drainCount?: number;
    dbPath?: string;
  }
): Promise<SkewedBenchResult> {
  const totalRows = opts?.totalRows ?? 25_000;
  const drainCount = opts?.drainCount ?? 400;
  await clearTables(db);

  // 40 repositories: 15 immediate, 25 quiet weekly.
  const repoRows: NewRepository[] = Array.from({ length: 40 }, (_, i) => {
    const immediate = i < 15;
    return {
      id: `skew--repo-${String(i).padStart(2, "0")}`,
      fullName: `skew/repo-${String(i).padStart(2, "0")}`,
      ownership: immediate ? "owned" : "watched",
      rhythm: immediate ? "immediate" : "weekly",
      lastPromotedAt: null,
      nextDueAt: immediate ? null : PERF_NOW + 5 * DAY_MS,
      snoozedUntil: null,
      pinned: 0,
      unreachable: 0,
      createdAt: PERF_NOW - 90 * DAY_MS,
    };
  });
  const quietRepoIds = repoRows.filter((r) => r.rhythm !== "immediate").map((r) => r.id);
  const immediateRepoIds = repoRows.filter((r) => r.rhythm === "immediate").map((r) => r.id);
  const fiveRepos = repoRows.slice(0, 5).map((r) => r.id);
  const sevenRepos = immediateRepoIds.slice(0, 7);

  const openCount = Math.max(10, Math.round(totalRows * 0.1));
  const reasons = ["review_requested", "mention", "subscribed", "author", "comment"];
  const notifRows: NewNotification[] = Array.from({ length: totalRows }, (_, i) => {
    const isDone = i >= openCount ? 1 : 0;
    // Place 70% of open rows in quiet weekly repos to exercise quiet-digest ordering.
    const repoIdx =
      isDone === 0 && i % 10 < 7
        ? 15 + (i % 25)
        : isDone === 0
          ? i % 15
          : i % 40;
    const isPr = i % 2 === 0;
    const ageOffset = Math.floor((i / totalRows) * 60 * DAY_MS);
    return {
      id: `sk_${String(i).padStart(6, "0")}`,
      repositoryId: repoRows[repoIdx]!.id,
      subject: `Skewed thread ${i}`,
      subjectType: isPr ? "PullRequest" : "Issue",
      subjectState: isDone ? "closed" : "open",
      reason: reasons[i % reasons.length]!,
      createdAt: PERF_NOW - ageOffset,
      githubUpdatedAt: PERF_NOW - ageOffset,
      // Keep 2/3 of done rows unread (60% of total rows) to match the >= 50%
      // completed-but-unread skew specified in SC-003.
      isRead: i % 3 === 0 ? 1 : 0,
      isDone,
      localUnread: 0,
      prMerged: isPr && isDone ? 1 : 0,
      sourceUrl: `https://github.com/${repoRows[repoIdx]!.fullName}/${isPr ? "pull" : "issues"}/${i + 1}`,
    };
  });

  writeTransaction(db, (tx) => {
    for (const repo of repoRows) tx.insert(repositories).values(repo).run();
    for (let offset = 0; offset < notifRows.length; offset += 250) {
      tx.insert(notifications).values(notifRows.slice(offset, offset + 250)).run();
    }
  });

  const measureMedian = async <T>(fn: () => Promise<T>): Promise<{ ms: number; value: T }> => {
    let last: T = await fn();
    const samples: number[] = [];
    for (let i = 0; i < SKEWED_RUNS; i += 1) {
      const res = await timed(fn);
      samples.push(res.ms);
      last = res.value;
    }
    return { ms: median(samples), value: last };
  };

  // 1. 90%-done scoped bulk `read` across 5 repos.
  const bulkRead = await measureMedian(async () =>
    actionableIdsQuery(db, fiveRepos, "read", { states: ["unread"] }, PERF_NOW)
  );

  // 2. Type-unfiltered quiet-digest ordering across 25 quiet repos.
  const openAllFilters = { repos: [], states: ["unread" as const], types: [], ages: [] };
  const quietOrder = await measureMedian(async () =>
    inboxQuietOrderQuery(db, { filters: openAllFilters, now: PERF_NOW }, quietRepoIds)
  );

  // 2b. 25k open-page timing: join-free path vs legacy LEFT JOIN path (70% quiet open rows).
  const openPage = await measureMedian(async () =>
    inboxOpenPageQuery(
      db,
      { filters: openAllFilters, now: PERF_NOW },
      { limit: 200, cursor: null },
      quietRepoIds
    )
  );
  const legacyOpenPage = await measureMedian(async () =>
    inboxPageQuery(db, { filters: openAllFilters, now: PERF_NOW }, { limit: 200, cursor: null })
  );

  // 3. `age=7d` covering facet counts.
  const age7dFacets = await measureMedian(async () =>
    inboxFacetQuery(db, {
      filters: { repos: [], states: ["unread"], types: [], ages: ["7d"] },
      now: PERF_NOW,
    })
  );

  // 4. 7-repo multi-select inbox read: complete readInboxPage (snapshot + join-free)
  // vs complete legacy non-transactional LEFT JOIN inbox read on the exact same fixture.
  const sevenRepoFilters = {
    repos: sevenRepos,
    states: ["unread" as const],
    types: [],
    ages: [],
  };
  const sevenRepoInbox = await measureMedian(async () =>
    readInboxPage(db, { filters: sevenRepoFilters, now: PERF_NOW }, { limit: 200, cursor: null })
  );
  const legacySevenRepoInbox = await measureMedian(async () =>
    readLegacyInboxPage(
      db,
      { filters: sevenRepoFilters, now: PERF_NOW },
      { limit: 200, cursor: null }
    )
  );

  // 5. Queue health summary + partial failed depth on 400 queued rows.
  const drainIds = Array.from({ length: drainCount }, (_, i) => `wb_${String(i).padStart(4, "0")}`);
  await enqueueWritebacks(db, drainIds, "done", null, PERF_NOW - 10_000);
  const healthSummary = await measureMedian(() => queueHealthSummary(db, PERF_NOW));
  const failedDepth = await measureMedian(() => failedWritebackDepth(db));

  // 6. 400-item `drainWritebacks` latency, pre-checkpoint peak WAL delta, & settled WAL.
  const origFetch = globalThis.fetch;
  let drain400Ms = 0;
  let drain400WalBytes: number | null = null;
  let drain400SettledWalBytes: number | null = null;
  let rateLimitStopped = false;
  let rateLimitUntouched = 0;

  try {
    if (opts?.dbPath) {
      const { statSync } = await import("node:fs");
      const walPath = `${opts.dbPath}-wal`;
      const readWalSize = (): number => {
        try {
          return statSync(walPath).size;
        } catch {
          return 0;
        }
      };
      db.run(sql`PRAGMA wal_checkpoint(TRUNCATE)`);
      let preCheckpointWal = 0;
      globalThis.fetch = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
      const drainRes = await timed(() =>
        drainWritebacks(db, "bench-token", drainIds, "done", 4, {
          onBeforeCheckpoint: () => {
            preCheckpointWal = readWalSize();
          },
        })
      );
      drain400Ms = drainRes.ms;
      drain400WalBytes = preCheckpointWal;
      drain400SettledWalBytes = readWalSize();
    } else {
      globalThis.fetch = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
      const drainRes = await timed(() => drainWritebacks(db, "bench-token", drainIds, "done", 4));
      drain400Ms = drainRes.ms;
    }

    // 7. Rate-limit early cutoff check.
    const rlCount = Math.min(drainCount, 60);
    const rlIds = Array.from({ length: rlCount }, (_, i) => `rl_${String(i).padStart(3, "0")}`);
    await enqueueWritebacks(db, rlIds, "done", null, PERF_NOW);
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls >= 3) {
        return new Response("rate limited", {
          status: 403,
          headers: { "x-ratelimit-remaining": "0" },
        });
      }
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    await drainWritebacks(db, "bench-token", rlIds, "done", 4);
    const untouchedRows = await db
      .select({ id: writebackQueue.id })
      .from(writebackQueue)
      .where(eq(writebackQueue.attempts, 0));
    rateLimitUntouched = untouchedRows.length;
    rateLimitStopped = calls < rlCount && rateLimitUntouched > 0;
  } finally {
    globalThis.fetch = origFetch;
  }

  return {
    totalRows,
    scopedBulkReadCount: bulkRead.value.length,
    scopedBulkReadMs: bulkRead.ms,
    queueHealthSummaryMs: healthSummary.ms,
    failedDepthMs: failedDepth.ms,
    quietOrderMs: quietOrder.ms,
    openPageMs: openPage.ms,
    legacyOpenPageMs: legacyOpenPage.ms,
    age7dFacetMs: age7dFacets.ms,
    sevenRepoInboxMs: sevenRepoInbox.ms,
    legacySevenRepoInboxMs: legacySevenRepoInbox.ms,
    drain400Ms,
    drain400WalBytes,
    drain400SettledWalBytes,
    rateLimitStopped,
    rateLimitUntouched,
  };
}

const LOCK_HOLD_MS = 300;
const CONTENDED_WRITES = 20;

/**
 * Writes through the application's own connection while a second process
 * holds the write lock. With no busy timeout every write fails at once;
 * with one, the first write waits for the lock and the rest go through.
 */
async function benchContention(
  db: Db,
  path: string
): Promise<{ busyErrors: number; busyMaxWaitMs: number }> {
  const holder = Bun.spawn(
    [
      process.execPath,
      "-e",
      [
        'const { Database } = require("bun:sqlite");',
        `const db = new Database(${JSON.stringify(path)});`,
        'db.exec("BEGIN IMMEDIATE");',
        'console.log("locked");',
        `Bun.sleepSync(${LOCK_HOLD_MS});`,
        'db.exec("COMMIT");',
        "db.close();",
      ].join(" "),
    ],
    { stdout: "pipe", stderr: "inherit" }
  );
  const reader = holder.stdout.getReader();
  let output = "";
  while (!output.includes("locked")) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error("the lock holder exited before taking the lock");
    output += new TextDecoder().decode(chunk.value);
  }
  let busyErrors = 0;
  let busyMaxWaitMs = 0;
  for (let attempt = 0; attempt < CONTENDED_WRITES; attempt += 1) {
    const start = performance.now();
    try {
      await writeSyncState(db, "benchContention", String(attempt));
    } catch (error) {
      if (!/SQLITE_BUSY|database is locked/i.test(String(error))) throw error;
      busyErrors += 1;
    }
    busyMaxWaitMs = Math.max(busyMaxWaitMs, performance.now() - start);
  }
  await holder.exited;
  return { busyErrors, busyMaxWaitMs };
}

function formatMs(ms: number | null): string {
  return ms === null ? "-" : `${ms.toFixed(1)} ms`;
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(2)} MB`
    : `${(bytes / 1024).toFixed(1)} KB`;
}

export function formatTable(results: BenchResult[]): string {
  const header = [
    "size",
    "upsert insert",
    "upsert update",
    "insert lock",
    "update lock",
    "inbox GET",
    "inbox JSON",
    "drain",
    "muted rows",
    "busy errors",
  ];
  const rows = results.map((r) => [
    String(r.size),
    formatMs(r.upsertInsertMs),
    formatMs(r.upsertUpdateMs),
    formatMs(r.upsertInsertLockMs),
    formatMs(r.upsertUpdateLockMs),
    formatMs(r.inboxMs),
    formatBytes(r.inboxBytes),
    `${formatMs(r.drainMs)} (${r.drained})`,
    String(r.mutedRows),
    r.busyErrors === null ? "-" : `${r.busyErrors}/${CONTENDED_WRITES}`,
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
  return [line(header), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n") + "\n";
}

export function formatSkewedTable(result: SkewedBenchResult): string {
  const openDeltaPct =
    result.legacyOpenPageMs > 0
      ? Math.round(((result.legacyOpenPageMs - result.openPageMs) / result.legacyOpenPageMs) * 100)
      : 0;
  const rows: Array<[string, string]> = [
    ["dataset", `${result.totalRows.toLocaleString("en-US")} rows (90% done, 40 repos / 25 quiet)`],
    ["scoped bulk read (5 repos)", `${formatMs(result.scopedBulkReadMs)} (${result.scopedBulkReadCount} ids)`],
    ["queue health summary", formatMs(result.queueHealthSummaryMs)],
    ["failed writeback depth", formatMs(result.failedDepthMs)],
    ["quiet-digest order (25 repos)", formatMs(result.quietOrderMs)],
    [
      "open-page (70% quiet)",
      `${formatMs(result.openPageMs)} (vs ${formatMs(result.legacyOpenPageMs)} join, ${openDeltaPct >= 0 ? `${openDeltaPct}% faster` : `${Math.abs(openDeltaPct)}% slower`})`,
    ],
    ["age=7d covering facets", formatMs(result.age7dFacetMs)],
    [
      "7-repo multi-select inbox",
      `${formatMs(result.sevenRepoInboxMs)} (vs ${formatMs(result.legacySevenRepoInboxMs)} legacy)`,
    ],
    [
      "400-item drainWritebacks",
      `${formatMs(result.drain400Ms)}${
        result.drain400WalBytes === null
          ? ""
          : ` (WAL peak ${formatBytes(result.drain400WalBytes)}, settled ${formatBytes(result.drain400SettledWalBytes ?? 0)})`
      }`,
    ],
    [
      "rate-limit cutoff",
      `${result.rateLimitStopped ? "stopped" : "missed"} (${result.rateLimitUntouched} untouched)`,
    ],
  ];
  const leftW = Math.max("skewed metric".length, ...rows.map(([k]) => k.length));
  const rightW = Math.max("value".length, ...rows.map(([, v]) => v.length));
  const fmt = (a: string, b: string) => `${a.padEnd(leftW)}  ${b}`.trimEnd();
  return (
    [
      fmt("skewed metric", "value"),
      `${"-".repeat(leftW)}  ${"-".repeat(rightW)}`,
      ...rows.map(([k, v]) => fmt(k, v)),
    ].join("\n") + "\n"
  );
}

export function parseBenchArgs(argv: string[]): { sizes: number[]; json: boolean } {
  let sizes = [500, 2_500, 10_000];
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--sizes" || arg.startsWith("--sizes=")) {
      const value = arg.includes("=") ? arg.slice("--sizes=".length) : argv[(i += 1)];
      sizes = (value ?? "").split(",").map((part) => Number(part.trim()));
      if (sizes.some((n) => !Number.isInteger(n) || n < 1)) {
        throw new Error(`invalid size list: ${value ?? ""}`);
      }
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return { sizes, json };
}

if (import.meta.main) {
  const { sizes, json } = parseBenchArgs(process.argv.slice(2));
  const path = assertScratchPath(`${perfScratchDir()}/bench-${process.pid}.db`);
  // The application's client reads these once, on first import.
  process.env.GHN_DB_PATH = path;
  process.env.GHN_NOW = new Date(PERF_NOW).toISOString();
  process.env.GHN_TOKEN = "";
  const { db } = await import("@/db/client");
  const results: BenchResult[] = [];
  let skewed: SkewedBenchResult;
  try {
    for (const size of sizes) {
      const result = await benchSize(db, size);
      const contention = await benchContention(db, path);
      results.push({ ...result, ...contention });
      if (!json) console.error(`measured ${size} rows`);
    }
    skewed = await benchSkewed(db, { dbPath: path });
    if (!json) console.error(`measured skewed ${skewed.totalRows} rows`);
  } finally {
    const { rmSync } = await import("node:fs");
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
  }
  process.stdout.write(
    json
      ? `${JSON.stringify({ sizes: results, skewed }, null, 2)}\n`
      : `${formatTable(results)}\n${formatSkewedTable(skewed)}`
  );
}
