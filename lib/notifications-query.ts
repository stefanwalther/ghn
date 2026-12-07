import { and, count, desc, eq, gte, inArray, lt, ne, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@/db/client";
import { notifications, repositories } from "@/db/schema";
import { formatDueDate } from "@/lib/digest";
import { ageBounds, TYPE_FILTERS, type AgeFilter } from "@/lib/filters";
import { formatSnoozeUntil, isSnoozed } from "@/lib/snooze";
import type { InboxFilters } from "@/lib/view-state";

/**
 * The inbox read, answered in SQL.
 *
 * The main flow comes back one page at a time, newest first, behind a keyset
 * cursor. The facets, the quiet digest groups and the total describe every
 * stored row that matches the filters, so they are the same on every page.
 *
 * Each predicate here mirrors a pure helper the client uses:
 * `matchesTypeFilter` and `ageBounds` in `lib/filters.ts`, `isDue` in
 * `lib/digest.ts` and `isSnoozed` in `lib/snooze.ts`. The unit tests check
 * the two against each other.
 */

/** Rows per page when the caller names no limit. */
export const DEFAULT_PAGE_SIZE = 200;
/** The largest page a caller can ask for. The command palette asks for this. */
export const MAX_PAGE_SIZE = 400;

const DAY = 24 * 60 * 60 * 1000;

/** Where the next page starts: the last row the previous page returned. */
export interface NotificationCursor {
  createdAt: number;
  id: string;
}

/** Encodes a cursor as `base64url` JSON, `{"c":<createdAt>,"i":"<id>"}`. */
export function encodeCursor(cursor: NotificationCursor): string {
  return Buffer.from(JSON.stringify({ c: cursor.createdAt, i: cursor.id }), "utf8").toString(
    "base64url"
  );
}

/**
 * Reads a cursor the previous page returned. Anything else, including a
 * cursor that does not round-trip exactly, is malformed and reads as null.
 */
export function decodeCursor(raw: string): NotificationCursor | null {
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const { c, i } = parsed as { c?: unknown; i?: unknown };
  if (typeof c !== "number" || !Number.isSafeInteger(c)) return null;
  if (typeof i !== "string" || i.length === 0) return null;
  const cursor = { createdAt: c, id: i };
  return encodeCursor(cursor) === raw ? cursor : null;
}

/** The page size: `limit` clamped to 1..400, 200 when absent or not a number. */
export function parsePageLimit(raw: string | null): number {
  if (raw === null) return DEFAULT_PAGE_SIZE;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return DEFAULT_PAGE_SIZE;
  return Math.min(MAX_PAGE_SIZE, Math.max(1, parsed));
}

const n = notifications;
const r = repositories;

/** Unread-only shows the open rows, done-only the done rows, both shows all. */
export function stateCondition(states: InboxFilters["states"]): SQL | undefined {
  const unread = states.includes("unread");
  const done = states.includes("done");
  if (unread && done) return undefined;
  return eq(n.isDone, done ? 1 : 0);
}

export function repoCondition(repos: string[]): SQL | undefined {
  return repos.length === 0 ? undefined : inArray(n.repositoryId, repos);
}

/** One type filter, as `matchesTypeFilter` reads it. */
export function typePredicate(filter: string): SQL {
  if (filter === "all") return sql`1`;
  if (filter === "pull_request") return eq(n.subjectType, "PullRequest");
  if (filter === "merged") return or(eq(n.reason, "merged"), eq(n.prMerged, 1))!;
  if (filter === "closed") {
    return and(eq(n.subjectState, "closed"), ne(n.reason, "merged"), ne(n.prMerged, 1))!;
  }
  return eq(n.reason, filter);
}

/** Any of the type filters. None means every type. */
export function typeCondition(types: string[]): SQL | undefined {
  return types.length === 0 ? undefined : or(...types.map(typePredicate));
}

/** Any of the age buckets. None means all time. */
export function ageCondition(ages: AgeFilter[], now: number): SQL | undefined {
  if (ages.length === 0) return undefined;
  return or(
    ...ages.map((age) => {
      const { since, before } = ageBounds(age, now);
      return (
        and(
          since === undefined ? undefined : gte(n.createdAt, since),
          before === undefined ? undefined : lt(n.createdAt, before)
        ) ?? sql`1`
      );
    })
  );
}

/**
 * True for a row that belongs in the main flow, false for a quiet one.
 *
 * Done rows and rows without a repository always show. An open row is quiet
 * while its repository is snoozed or its digest is not due yet.
 */
export function placementMain(now: number): SQL {
  return sql`(${n.isDone} = 1 OR ${r.id} IS NULL OR ((${r.snoozedUntil} IS NULL OR ${r.snoozedUntil} <= ${now}) AND (${r.rhythm} = 'immediate' OR ${r.nextDueAt} IS NULL OR ${r.nextDueAt} <= ${now})))`;
}

/**
 * Rows after `cursor` in the main flow order: older, or as old with a lower
 * id. The row-value comparison means the same as
 * `created_at < c OR (created_at = c AND id < i)`, but SQLite seeks the
 * index on it with bound parameters, where the OR form scans from the top.
 */
export function cursorCondition(cursor: NotificationCursor): SQL {
  return sql`(${n.createdAt}, ${n.id}) < (${cursor.createdAt}, ${cursor.id})`;
}

export interface InboxQuery {
  filters: InboxFilters;
  now: number;
}

function filterConditions(
  { filters, now }: InboxQuery,
  ignore: "type" | "repo" | "none"
): SQL | undefined {
  return and(
    stateCondition(filters.states),
    ignore === "repo" ? undefined : repoCondition(filters.repos),
    ignore === "type" ? undefined : typeCondition(filters.types),
    ageCondition(filters.ages, now)
  );
}

/**
 * One page of the main flow, newest first, plus one extra row that tells
 * whether another page follows. Exported so the tests can read its plan.
 */
export function inboxPageQuery(
  db: Db,
  query: InboxQuery,
  page: { limit: number; cursor: NotificationCursor | null }
) {
  return db
    .select({
      id: n.id,
      repositoryId: n.repositoryId,
      subject: n.subject,
      subjectType: n.subjectType,
      subjectState: n.subjectState,
      reason: n.reason,
      prMerged: n.prMerged,
      createdAt: n.createdAt,
      isRead: n.isRead,
      isDone: n.isDone,
      localUnread: n.localUnread,
      sourceUrl: n.sourceUrl,
      knownRepository: r.id,
      repositoryName: r.fullName,
      rhythm: r.rhythm,
      lastPromotedAt: r.lastPromotedAt,
    })
    .from(n)
    .leftJoin(r, eq(r.id, n.repositoryId))
    .where(
      and(
        filterConditions(query, "none"),
        placementMain(query.now),
        page.cursor ? cursorCondition(page.cursor) : undefined
      )
    )
    .orderBy(desc(n.createdAt), desc(n.id))
    .limit(page.limit + 1);
}

/** Sums the rows a condition holds for, counting a NULL outcome as false. */
function countWhere(condition: SQL | undefined): SQL<number> {
  return sql<number>`sum(case when ${condition ?? sql`1`} then 1 else 0 end)`.mapWith(Number);
}

export interface InboxPageItem {
  id: string;
  repositoryId: string;
  repositoryName: string;
  subject: string;
  subjectType: string | null;
  subjectState: string | null;
  reason: string;
  prMerged: boolean;
  createdAt: number;
  isRead: number;
  isDone: number;
  localUnread: boolean;
  sourceUrl: string;
  due: boolean;
  dueLabel: string | null;
}

export interface InboxDigestGroup {
  repositoryId: string;
  repositoryName: string;
  rhythm: string;
  nextDueAt: number | null;
  nextDueLabel: string;
  pendingCount: number;
  unreadCount: number;
  items: InboxPageItem[];
  isSnoozed: boolean;
  snoozeLabel: string;
}

export interface InboxFacets {
  types: { value: string; label: string; count: number }[];
  repos: {
    id: string;
    fullName: string;
    main: number;
    quiet: number;
    pending: number;
    unread: number;
    isSnoozed: boolean;
    rhythm: string;
  }[];
}

export interface InboxPage {
  /** Main flow rows matching the filters across every page. */
  totalCount: number;
  hasMore: boolean;
  nextCursor: string | null;
  mainFlow: InboxPageItem[];
  collapsedSection: InboxDigestGroup[];
  facets: InboxFacets;
}

/** Reads one page of the inbox with its full-backlog facets and digest groups. */
export async function readInboxPage(
  db: Db,
  query: InboxQuery,
  page: { limit: number; cursor: NotificationCursor | null }
): Promise<InboxPage> {
  const { filters, now } = query;
  const main = placementMain(now);
  const quiet = sql`NOT ${main}`;
  const matching = filterConditions(query, "repo");

  const repos = await db.select().from(r);
  const reposById = new Map(repos.map((repo) => [repo.id, repo]));

  // One pass over every row, grouped by repository. The repository facets
  // ignore the repository filter. The pending and unread counts follow the
  // other filters, as the repo done and read actions do, so a menu count
  // always matches what its action changes.
  const perRepo = await db
    .select({
      repositoryId: n.repositoryId,
      main: countWhere(and(matching, main)),
      quiet: countWhere(and(matching, quiet)),
      pending: countWhere(and(matching, eq(n.isDone, 0))),
      unread: countWhere(and(matching, eq(n.isRead, 0))),
      quietUnread: countWhere(and(matching, quiet, eq(n.isRead, 0))),
      // The repository's first quiet row in main flow order, as a sortable
      // key: the zero-padded creation time, then the id.
      firstQuiet: sql<
        string | null
      >`max(case when ${and(matching, quiet) ?? sql`1`} then printf('%020d', ${n.createdAt}) || ${n.id} end)`,
    })
    .from(n)
    .leftJoin(r, eq(r.id, n.repositoryId))
    .groupBy(n.repositoryId);
  const repoStats = new Map(perRepo.map((row) => [row.repositoryId, row]));

  // The type facets ignore the type filter and count main flow rows only.
  const byReason = await db
    .select({
      reason: n.reason,
      total: count(),
      pullRequests: countWhere(typePredicate("pull_request")),
      merged: countWhere(typePredicate("merged")),
      closed: countWhere(typePredicate("closed")),
    })
    .from(n)
    .leftJoin(r, eq(r.id, n.repositoryId))
    .where(and(filterConditions(query, "type"), main))
    .groupBy(n.reason);
  const reasonCounts = new Map(byReason.map((row) => [row.reason, row.total]));
  const sum = (pick: (row: (typeof byReason)[number]) => number) =>
    byReason.reduce((total, row) => total + pick(row), 0);
  const typeCount: Record<string, number> = {
    all: sum((row) => row.total),
    pull_request: sum((row) => row.pullRequests),
    merged: sum((row) => row.merged),
    closed: sum((row) => row.closed),
  };

  const facets: InboxFacets = {
    types: TYPE_FILTERS.map((t) => ({
      value: t.value,
      label: t.label,
      count: typeCount[t.value] ?? reasonCounts.get(t.value) ?? 0,
    })),
    repos: repos.map((repo) => {
      const stats = repoStats.get(repo.id);
      return {
        id: repo.id,
        fullName: repo.fullName,
        main: stats?.main ?? 0,
        quiet: stats?.quiet ?? 0,
        pending: stats?.pending ?? 0,
        unread: stats?.unread ?? 0,
        isSnoozed: isSnoozed(repo.snoozedUntil, now),
        rhythm: repo.rhythm,
      };
    }),
  };

  // The repository filter applies per group, so the groups that pass it give
  // the main flow total and the quiet digest groups.
  const repoFilter = filters.repos.length === 0 ? null : new Set(filters.repos);
  const inView = perRepo.filter((row) => repoFilter === null || repoFilter.has(row.repositoryId));
  const totalCount = inView.reduce((total, row) => total + row.main, 0);

  const collapsedSection: InboxDigestGroup[] = inView
    .filter((row) => row.quiet > 0)
    .sort((a, b) => ((a.firstQuiet ?? "") < (b.firstQuiet ?? "") ? 1 : -1))
    .map((row) => {
      const repo = reposById.get(row.repositoryId);
      return {
        repositoryId: row.repositoryId,
        repositoryName: repo?.fullName ?? row.repositoryId,
        rhythm: repo?.rhythm ?? "weekly",
        nextDueAt: repo?.nextDueAt ?? null,
        nextDueLabel: formatDueDate(repo?.nextDueAt ?? null),
        pendingCount: row.quiet,
        unreadCount: row.quietUnread,
        items: [],
        isSnoozed: repo ? isSnoozed(repo.snoozedUntil, now) : false,
        snoozeLabel: formatSnoozeUntil(repo?.snoozedUntil ?? null, now),
      };
    });

  const rows = await inboxPageQuery(db, query, page);
  const hasMore = rows.length > page.limit;
  const pageRows = hasMore ? rows.slice(0, page.limit) : rows;
  const last = pageRows[pageRows.length - 1];
  const mainFlow = pageRows.map((row): InboxPageItem => {
    const justPromoted =
      row.rhythm === "immediate" && row.lastPromotedAt != null && now - row.lastPromotedAt < DAY;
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
    };
  });

  return {
    totalCount,
    hasMore,
    nextCursor: hasMore && last ? encodeCursor({ createdAt: last.createdAt, id: last.id }) : null,
    mainFlow,
    collapsedSection,
    facets,
  };
}
