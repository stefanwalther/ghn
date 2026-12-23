import {
  and,
  count,
  desc,
  eq,
  gte,
  inArray,
  lt,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { Db } from "@/db/client";
import { RELEASE_ITEM_SQL } from "@/db/resolved-sql";
import { notifications, repositories, type Repository } from "@/db/schema";
import { readTransaction, type Tx } from "@/db/tx";
import { chunkIds } from "@/lib/batch";
import { formatDueDate, isDue } from "@/lib/digest";
import { ageBounds, TYPE_FILTERS, type AgeFilter, type ResolvedCategory } from "@/lib/filters";
import { formatSnoozeUntil, isSnoozed, isWoke, wokeAtOf } from "@/lib/snooze";
import type { InboxFilters } from "@/lib/view-state";

type DbOrTx = Db | Tx;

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
 * the two against each other. The facets call `isDue` and `isSnoozed`
 * themselves, once per repository.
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

/** Which slice of the main flow a page returns. */
export type InboxBucket = "all" | "actionable" | "resolved";

/** Reads `?bucket=`. Defaults to `"all"` for backward compatibility. */
export function parseBucket(raw: string | null): InboxBucket {
  if (raw === "actionable" || raw === "resolved") return raw;
  return "all";
}

const n = notifications;
const r = repositories;
const releaseExpr = sql.raw(RELEASE_ITEM_SQL);

/**
 * Mutually-exclusive resolved receipt predicates mirroring `resolvedCategoryOf`
 * in `lib/filters.ts` (`release -> merged -> closed`). Every column and
 * expression is covered by `notifications_facets_idx`.
 */
export function resolvedCategoryPredicate(category: ResolvedCategory): SQL {
  if (category === "release") return sql`${releaseExpr} = 1`;
  if (category === "merged") {
    return sql`(${releaseExpr} = 0 AND (${n.reason} = 'merged' OR ${n.prMerged} = 1))`;
  }
  return sql`(${releaseExpr} = 0 AND ${n.reason} != 'merged' AND ${n.prMerged} != 1 AND ${n.subjectState} = 'closed')`;
}

export function resolvedPredicate(): SQL {
  return sql`(${releaseExpr} = 1 OR ${n.reason} = 'merged' OR ${n.prMerged} = 1 OR ${n.subjectState} = 'closed')`;
}

export function actionablePredicate(): SQL {
  return sql`(${releaseExpr} = 0 AND ${n.reason} != 'merged' AND ${n.prMerged} != 1 AND (${n.subjectState} IS NULL OR ${n.subjectState} != 'closed'))`;
}

export function resolvedCategoriesCondition(categories: readonly ResolvedCategory[]): SQL {
  const unique = [...new Set(categories)];
  if (unique.length === 0) return sql`0`;
  if (unique.length === 3) return resolvedPredicate();
  return unique.length === 1
    ? resolvedCategoryPredicate(unique[0]!)
    : or(...unique.map(resolvedCategoryPredicate))!;
}

function bucketCondition(bucket: InboxBucket | undefined): SQL | undefined {
  if (bucket === "actionable") return actionablePredicate();
  if (bucket === "resolved") return resolvedPredicate();
  return undefined;
}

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

const SPECIAL_TYPE_FILTERS = new Set(["all", "pull_request", "merged", "closed"]);

/**
 * Any of the type filters. None means every type.
 *
 * Ordinary reason strings are deduplicated and grouped into chunked `IN`
 * predicates so large type lists stay well inside SQLite's expression-depth
 * and bind-parameter limits, while special composite filters stay separate.
 */
export function typeCondition(types: string[]): SQL | undefined {
  if (types.length === 0) return undefined;
  if (types.includes("all")) return sql`1`;

  const predicates: SQL[] = [];
  const seenSpecial = new Set<string>();
  const reasons: string[] = [];
  const seenReasons = new Set<string>();

  for (const filter of types) {
    if (SPECIAL_TYPE_FILTERS.has(filter)) {
      if (!seenSpecial.has(filter)) {
        seenSpecial.add(filter);
        predicates.push(typePredicate(filter));
      }
    } else if (!seenReasons.has(filter)) {
      seenReasons.add(filter);
      reasons.push(filter);
    }
  }

  for (const chunk of chunkIds(reasons)) {
    predicates.push(chunk.length === 1 ? eq(n.reason, chunk[0]!) : inArray(n.reason, chunk));
  }

  return predicates.length === 1 ? predicates[0] : or(...predicates);
}

/** Any of the age buckets. None means all time. */
export function ageCondition(
  ages: AgeFilter[],
  now: number,
  opts?: { suppressIndex?: boolean }
): SQL | undefined {
  if (ages.length === 0) return undefined;
  const suppress = opts?.suppressIndex === true;
  return or(
    ...ages.map((age) => {
      const { since, before } = ageBounds(age, now);
      return (
        and(
          since === undefined
            ? undefined
            : suppress
              ? sql`+${n.createdAt} >= ${since}`
              : gte(n.createdAt, since),
          before === undefined
            ? undefined
            : suppress
              ? sql`+${n.createdAt} < ${before}`
              : lt(n.createdAt, before)
        ) ?? sql`1`
      );
    })
  );
}

/**
 * Every actionable notification ID of `repositoryIds` matching `action` and
 * the optional bulk scope (`states`, `types`, `ages`) in one SQL query.
 *
 * When `is_done` is constrained (either via `action === "done"` or a
 * single-state `states` filter), every column read is in
 * `notifications_facets_idx`, so scoped lookups never touch the table rows.
 */
export function actionableIdsQuery(
  db: Db,
  repositoryIds: string[],
  action: "done" | "read",
  scope: { states?: InboxFilters["states"]; types?: string[]; ages?: AgeFilter[] },
  now: number
) {
  const stateCond = scope.states ? stateCondition(scope.states) : undefined;
  const actionCond = action === "read" ? eq(n.isRead, 0) : eq(n.isDone, 0);
  const doneConstrained = action === "done" || stateCond !== undefined;
  return db
    .select({ id: n.id })
    .from(n)
    .where(
      and(
        inArray(n.repositoryId, repositoryIds),
        actionCond,
        stateCond,
        scope.types ? typeCondition(scope.types) : undefined,
        scope.ages ? ageCondition(scope.ages, now, { suppressIndex: doneConstrained }) : undefined
      )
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

export interface SweepIdsInput {
  categories: readonly ResolvedCategory[];
  repos?: string[];
  types?: string[];
  ages?: AgeFilter[];
  excludeIds?: string[];
  now: number;
}

/**
 * Resolves every open main-flow notification matching the resolved tray's
 * active filters and selected receipt categories, excluding any unchecked IDs.
 * Quiet and snoozed repositories are never touched because they are not part
 * of the tray.
 */
export function sweepIdsQuery(db: DbOrTx, input: SweepIdsInput) {
  const repos = input.repos ?? [];
  const types = input.types ?? [];
  const ages = input.ages ?? [];
  const excludeIds = input.excludeIds ?? [];
  const excludeConds: SQL[] = [];
  for (const chunk of chunkIds(excludeIds)) {
    excludeConds.push(notInArray(n.id, chunk));
  }
  return db
    .select({ id: n.id, repositoryId: n.repositoryId })
    .from(n)
    .leftJoin(r, eq(r.id, n.repositoryId))
    .where(
      and(
        eq(n.isDone, 0),
        placementMain(input.now),
        repoCondition(repos),
        typeCondition(types),
        ageCondition(ages, input.now),
        resolvedCategoriesCondition(input.categories),
        ...excludeConds
      )
    );
}

export interface InboxQuery {
  filters: InboxFilters;
  now: number;
  bucket?: InboxBucket;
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
  db: DbOrTx,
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
      snoozedUntil: r.snoozedUntil,
    })
    .from(n)
    .leftJoin(r, eq(r.id, n.repositoryId))
    .where(
      and(
        filterConditions(query, "none"),
        placementMain(query.now),
        bucketCondition(query.bucket),
        page.cursor ? cursorCondition(page.cursor) : undefined
      )
    )
    .orderBy(desc(n.createdAt), desc(n.id))
    .limit(page.limit + 1);
}

/**
 * Open-only page fast path. Because `readInboxPage` already loaded the small
 * `repositories` table inside the same deferred read snapshot and computed
 * which repositories are quiet, this query omits the `LEFT JOIN repositories`
 * and `placementMain` expression completely. Exported so tests can verify
 * both parity and its join-free plan.
 */
export function inboxOpenPageQuery(
  db: DbOrTx,
  query: InboxQuery,
  page: { limit: number; cursor: NotificationCursor | null },
  quietRepositoryIds: string[]
) {
  const { filters, now } = query;
  let repoPredicate: SQL | undefined;
  if (filters.repos.length > 0) {
    const quietSet = new Set(quietRepositoryIds);
    const effectiveRepos = filters.repos.filter((id) => !quietSet.has(id));
    repoPredicate = effectiveRepos.length > 0 ? inArray(n.repositoryId, effectiveRepos) : sql`0`;
  } else if (quietRepositoryIds.length > 0) {
    repoPredicate = notInArray(n.repositoryId, quietRepositoryIds);
  }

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
    })
    .from(n)
    .where(
      and(
        eq(n.isDone, 0),
        repoPredicate,
        typeCondition(filters.types),
        ageCondition(filters.ages, now),
        bucketCondition(query.bucket),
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

/**
 * Every stored row matching the state and age filters, counted per
 * repository, reason and done state in one pass. The repository and type
 * filters are applied afterwards, because the repository facets ignore the
 * one and the type facets the other.
 *
 * Every column it reads is in `notifications_facets_idx`, and it never joins
 * the repositories: a row's placement depends only on its done state and its
 * repository, so `readInboxPage` places each group itself. Unary-plus age
 * bounds keep SQLite on the covering facet index instead of falling back to
 * a non-covering time index plus a `TEMP B-TREE FOR GROUP BY`. Exported so
 * the tests can read its plan.
 */
export function inboxFacetQuery(db: DbOrTx, { filters, now }: InboxQuery) {
  const typed = typeCondition(filters.types);
  return db
    .select({
      repositoryId: n.repositoryId,
      reason: n.reason,
      isDone: n.isDone,
      total: count(),
      pullRequests: countWhere(typePredicate("pull_request")),
      merged: countWhere(typePredicate("merged")),
      closed: countWhere(typePredicate("closed")),
      typed: countWhere(typed),
      typedUnread: countWhere(and(typed, eq(n.isRead, 0))),
      resolvedRelease: countWhere(and(typed, resolvedCategoryPredicate("release"))),
      resolvedMerged: countWhere(and(typed, resolvedCategoryPredicate("merged"))),
      resolvedClosed: countWhere(and(typed, resolvedCategoryPredicate("closed"))),
    })
    .from(n)
    .where(
      and(stateCondition(filters.states), ageCondition(filters.ages, now, { suppressIndex: true }))
    )
    .groupBy(n.repositoryId, n.reason, n.isDone);
}

interface AgeRange {
  since?: number;
  before?: number;
}

/**
 * Collapses `ages` into minimal disjoint `[since, before)` intervals ordered
 * newest-first so each interval can be sought independently on `created_at`.
 */
function mergedAgeRanges(ages: AgeFilter[], now: number): AgeRange[] {
  if (ages.length === 0) return [{}];
  const raw = ages.map((age) => {
    const { since, before } = ageBounds(age, now);
    return { since: since ?? -Infinity, before: before ?? Infinity };
  });
  raw.sort((a, b) => a.since - b.since || a.before - b.before);

  const merged: { since: number; before: number }[] = [];
  for (const cur of raw) {
    const prev = merged[merged.length - 1];
    if (prev && cur.since <= prev.before) {
      if (cur.before > prev.before) prev.before = cur.before;
    } else {
      merged.push({ ...cur });
    }
  }

  return merged
    .reverse()
    .map((range) => ({
      since: Number.isFinite(range.since) ? range.since : undefined,
      before: Number.isFinite(range.before) ? range.before : undefined,
    }));
}

/**
 * The newest matching quiet row of each quiet repository, as a sortable
 * key: the zero-padded creation time, then the id. The digest groups come
 * in this order, which is where their first row would sit in the main
 * flow. Only open rows can be quiet.
 *
 * Without a type filter, correlated scalar `LIMIT 1` subqueries seek one
 * covering entry per merged disjoint age interval in
 * `notifications_repo_done_created_idx` (combined newest-first via
 * `COALESCE`) instead of scanning across gaps or aggregating every open row.
 * With a type filter, it falls back to `GROUP BY` on covering
 * `notifications_facets_idx`. Exported so the tests can read its plan.
 */
export function inboxQuietOrderQuery(db: DbOrTx, query: InboxQuery, quietRepositoryIds: string[]) {
  const doneOnly = !query.filters.states.includes("unread") && query.filters.states.includes("done");
  const hasTypeFilter = query.filters.types.some((t) => t !== "all");

  if (!hasTypeFilter) {
    const ranges = mergedAgeRanges(query.filters.ages, query.now);
    const seeks = ranges.map((range) => {
      const innerWhere = and(
        sql`${n.repositoryId} = ${r.id}`,
        eq(n.isDone, 0),
        doneOnly ? sql`0` : undefined,
        range.since !== undefined ? gte(n.createdAt, range.since) : undefined,
        range.before !== undefined ? lt(n.createdAt, range.before) : undefined
      );
      return sql`(SELECT printf('%020d', ${n.createdAt}) || ${n.id} FROM ${n} WHERE ${innerWhere} ORDER BY ${n.createdAt} DESC, ${n.id} DESC LIMIT 1)`;
    });
    const newestExpr =
      seeks.length === 1
        ? sql<string | null>`${seeks[0]!}`
        : sql<string | null>`COALESCE(${sql.join(seeks, sql`, `)})`;
    return db
      .select({
        repositoryId: r.id,
        newest: newestExpr,
      })
      .from(r)
      .where(inArray(r.id, quietRepositoryIds));
  }

  return db
    .select({
      repositoryId: n.repositoryId,
      newest: sql<string | null>`max(printf('%020d', ${n.createdAt}) || ${n.id})`,
    })
    .from(n)
    .where(
      and(
        eq(n.isDone, 0),
        doneOnly ? sql`0` : undefined,
        inArray(n.repositoryId, quietRepositoryIds),
        typeCondition(query.filters.types),
        ageCondition(query.filters.ages, query.now, { suppressIndex: true })
      )
    )
    .groupBy(n.repositoryId);
}

/**
 * Whether a repository's open rows show in the main flow: not snoozed, and
 * its digest is due. The same rule as `placementMain`, per repository.
 */
function showsOpenRows(repo: Repository | undefined, now: number): boolean {
  if (!repo) return true;
  return !isSnoozed(repo.snoozedUntil, now) && isDue(repo, now);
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
  isWoke: boolean;
  wokeAt: number | null;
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
  isWoke: boolean;
  wokeAt: number | null;
}

export interface ResolvedSummary {
  total: number;
  release: number;
  merged: number;
  closed: number;
}

export interface InboxFacets {
  types: { value: string; label: string; count: number }[];
  repos: {
    id: string;
    fullName: string;
    main: number;
    quiet: number;
    resolved: number;
    pending: number;
    unread: number;
    snoozedUntil: number | null;
    isSnoozed: boolean;
    isWoke: boolean;
    wokeAt: number | null;
    rhythm: string;
  }[];
}

export interface InboxPage {
  /** Main flow rows matching the filters (and active bucket) across every page. */
  totalCount: number;
  hasMore: boolean;
  nextCursor: string | null;
  mainFlow: InboxPageItem[];
  collapsedSection: InboxDigestGroup[];
  facets: InboxFacets;
  resolvedSummary: ResolvedSummary;
}

/** Reads one page of the inbox with its full-backlog facets and digest groups. */
export async function readInboxPage(
  db: Db,
  query: InboxQuery,
  page: { limit: number; cursor: NotificationCursor | null }
): Promise<InboxPage> {
  return readTransaction(db, (tx) => {
    const { filters, now } = query;

    const repos = tx.select().from(r).all();
    const reposById = new Map(repos.map((repo) => [repo.id, repo]));
    const groups = inboxFacetQuery(tx, query).all();

    // The repository facets ignore the repository filter and follow the
    // others. Their pending and unread counts follow the filters too, as the
    // repo done and read actions do, so a menu count always matches what its
    // action changes. The type facets ignore the type filter, follow the
    // repository filter and count main flow rows only.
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
    const reasonCounts = new Map<string, number>();
    const typeCount: Record<string, number> = { all: 0, pull_request: 0, merged: 0, closed: 0 };
    const resolvedSummary: ResolvedSummary = { total: 0, release: 0, merged: 0, closed: 0 };
    for (const group of groups) {
      const inMain = group.isDone === 1 || showsOpenRows(reposById.get(group.repositoryId), now);
      const stats = perRepo.get(group.repositoryId) ?? {
        main: 0,
        quiet: 0,
        resolved: 0,
        pending: 0,
        unread: 0,
        quietUnread: 0,
      };
      const groupResolved = group.resolvedRelease + group.resolvedMerged + group.resolvedClosed;
      if (inMain) {
        stats.main += group.typed;
        stats.resolved += groupResolved;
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
        resolvedSummary.release += group.resolvedRelease;
        resolvedSummary.merged += group.resolvedMerged;
        resolvedSummary.closed += group.resolvedClosed;
        resolvedSummary.total += groupResolved;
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

    // The repository filter applies per repository, so the repositories that
    // pass it give the main flow total and the quiet digest groups. The
    // groups come in the order of their newest quiet row.
    const inView = [...perRepo].filter(([id]) => repoFilter === null || repoFilter.has(id));
    const mainTotal = inView.reduce((total, [, stats]) => total + stats.main, 0);
    const totalCount =
      query.bucket === "actionable"
        ? Math.max(0, mainTotal - resolvedSummary.total)
        : query.bucket === "resolved"
          ? resolvedSummary.total
          : mainTotal;
    const quietInView = inView.filter(([, stats]) => stats.quiet > 0);
    const newestQuiet = new Map(
      quietInView.length === 0
        ? []
        : inboxQuietOrderQuery(
            tx,
            query,
            quietInView.map(([id]) => id)
          )
            .all()
            .map((row) => [row.repositoryId, row.newest ?? ""])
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

    if (totalCount === 0) {
      return {
        totalCount: 0,
        hasMore: false,
        nextCursor: null,
        mainFlow: [],
        collapsedSection,
        facets,
        resolvedSummary,
      };
    }

    const openOnly = !filters.states.includes("done");
    const rows = openOnly
      ? inboxOpenPageQuery(
          tx,
          query,
          page,
          repos.filter((repo) => !showsOpenRows(repo, now)).map((repo) => repo.id)
        ).all()
      : inboxPageQuery(tx, query, page).all();

    const hasMore = rows.length > page.limit;
    const pageRows = hasMore ? rows.slice(0, page.limit) : rows;
    const last = pageRows[pageRows.length - 1];
    const mainFlow = pageRows.map((row): InboxPageItem => {
      const repo = reposById.get(row.repositoryId);
      const rhythm = repo?.rhythm ?? null;
      const lastPromotedAt = repo?.lastPromotedAt ?? null;
      const justPromoted =
        rhythm === "immediate" && lastPromotedAt != null && now - lastPromotedAt < DAY;
      const wokeAt =
        row.isDone === 0 && repo !== undefined ? wokeAtOf(repo.snoozedUntil ?? null, now) : null;
      return {
        id: row.id,
        repositoryId: row.repositoryId,
        repositoryName: repo?.fullName ?? row.repositoryId,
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
          row.isDone === 0 && repo !== undefined && (rhythm !== "immediate" || justPromoted)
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
  });
}
