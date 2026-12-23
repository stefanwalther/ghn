import type { InfiniteData, QueryKey } from "@tanstack/react-query";
import type { InboxItem } from "@/components/inbox/notification-list";
import { matchesTypeFilter, resolvedCategoryOf, type ResolvedCategory } from "./filters";
import { applyOptimisticList, applyRepoAction, type BulkAction } from "./inbox-state";
import type { InboxBucket, ResolvedSummary } from "./notifications-query";
import type { NotificationsResponse } from "./queries";
import {
  hasRepoBulkAgeScope,
  matchesRepoDoneScope,
  matchesRepoReadScope,
  sameRepoBulkScope,
  type RepoBulkFilterScope,
} from "./repo-bulk-scope";
import type { InboxFilters } from "./view-state";

/**
 * The client's copies of `GET /api/notifications`.
 *
 * The inbox keeps the pages it has loaded in one infinite entry. The command
 * palette keeps a single page of up to 400 rows. Every page carries its own
 * copy of the full-backlog facts (facets, digest groups, total), so an
 * optimistic change applies the same adjustment to every copy and the views
 * keep agreeing until the confirming refetch lands.
 */

/** The inbox's loaded pages, keyed by the cursor that fetched each one. */
export type NotificationPages = InfiniteData<NotificationsResponse, string | null>;

/** One cached notifications entry, in either shape. */
export type NotificationsCache = NotificationsResponse | NotificationPages;

export function isPaged(data: NotificationsCache): data is NotificationPages {
  return Array.isArray((data as NotificationPages).pages);
}

/** Every loaded row in main flow order, each id once. */
export function loadedItems(data: NotificationsCache): InboxItem[] {
  if (!isPaged(data)) return data.mainFlow;
  if (data.pages.length === 1) return data.pages[0]!.mainFlow;
  // A row whose activity moved it while the pages loaded can show up twice;
  // the first copy is the one in order.
  const seen = new Set<string>();
  const items: InboxItem[] = [];
  for (const page of data.pages) {
    for (const item of page.mainFlow) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
  }
  return items;
}

const NO_PAGES: NotificationsResponse = {
  mainFlow: [],
  collapsedSection: [],
  facets: { types: [], repos: [] },
  resolvedSummary: { total: 0, release: 0, merged: 0, closed: 0 },
  lastSyncAt: null,
  stale: false,
  queueDepth: 0,
  totalCount: 0,
  hasMore: false,
  nextCursor: null,
};

/**
 * The inbox as one response: every loaded row, with the full-backlog facts
 * of the page fetched last, which is the freshest copy.
 */
export function flattenPages(data: NotificationPages): NotificationsResponse {
  const last = data.pages[data.pages.length - 1];
  if (!last) return NO_PAGES;
  if (data.pages.length === 1) return last;
  return { ...last, mainFlow: loadedItems(data) };
}

/** Applies `change` to a single response, or to every loaded page. */
export function mapResponses(
  data: NotificationsCache,
  change: (page: NotificationsResponse) => NotificationsResponse
): NotificationsCache {
  if (!isPaged(data)) return change(data);
  return { ...data, pages: data.pages.map(change) };
}

/** The filters a notifications cache key was built from. */
export function filtersOfKey(key: QueryKey): InboxFilters | null {
  const [root, repos, states, types, ages] = key as unknown[];
  if (root !== "notifications") return null;
  if (![repos, states, types, ages].every(Array.isArray)) return null;
  return { repos, states, types, ages } as InboxFilters;
}

/** The inbox bucket a notifications cache key holds (`all` when omitted). */
export function bucketOfKey(key: QueryKey): InboxBucket {
  const bucket = (key as unknown[])[6];
  return bucket === "actionable" || bucket === "resolved" ? bucket : "all";
}

function stateView(filters: InboxFilters) {
  const unread = filters.states.includes("unread");
  const done = filters.states.includes("done");
  return { isUnreadOnly: unread && !done, isDoneOnly: done && !unread };
}

function sumMatching(items: InboxItem[], test: (item: InboxItem) => boolean): number {
  let n = 0;
  for (const item of items) if (test(item)) n += 1;
  return n;
}

/** The type facets with `removed` main flow rows taken out. */
function typesWithout(
  types: NotificationsResponse["facets"]["types"],
  removed: InboxItem[]
): NotificationsResponse["facets"]["types"] {
  if (removed.length === 0) return types;
  return types.map((facet) => {
    const dec =
      facet.value === "all"
        ? removed.length
        : sumMatching(removed, (item) =>
            matchesTypeFilter(item.reason, item.subjectType ?? null, facet.value, {
              prMerged: item.prMerged ?? false,
              subjectState: item.subjectState ?? null,
            })
          );
    return dec === 0 ? facet : { ...facet, count: Math.max(0, facet.count - dec) };
  });
}

function resolvedSummaryWithout(
  summary: ResolvedSummary | undefined,
  removed: InboxItem[]
): ResolvedSummary | undefined {
  if (!summary || removed.length === 0) return summary;
  let release = 0;
  let merged = 0;
  let closed = 0;
  for (const item of removed) {
    const cat = resolvedCategoryOf(item);
    if (cat === "release") release += 1;
    else if (cat === "merged") merged += 1;
    else if (cat === "closed") closed += 1;
  }
  const delta = release + merged + closed;
  if (delta === 0) return summary;
  const nextRelease = Math.max(0, summary.release - release);
  const nextMerged = Math.max(0, summary.merged - merged);
  const nextClosed = Math.max(0, summary.closed - closed);
  return {
    release: nextRelease,
    merged: nextMerged,
    closed: nextClosed,
    total: nextRelease + nextMerged + nextClosed,
  };
}

/**
 * Optimistic id-list triage. Rows leave the view when done or unsubscribed
 * in the open view, or marked unread in the done view; their counts leave
 * the facets and the total with them.
 */
export function applyBulkToCache(
  data: NotificationsCache,
  filters: InboxFilters,
  ids: string[],
  action: BulkAction
): NotificationsCache {
  if (ids.length === 0) return data;
  const { isUnreadOnly, isDoneOnly } = stateView(filters);
  const leaves =
    ((action === "done" || action === "unsubscribe") && isUnreadOnly) ||
    (action === "unread" && isDoneOnly);
  const idSet = new Set(ids);
  const removed = leaves ? loadedItems(data).filter((item) => idSet.has(item.id)) : [];
  return mapResponses(data, (page) => {
    const next = { ...page, mainFlow: applyOptimisticList(page.mainFlow, ids, action, filters.states) };
    if (removed.length === 0) return next;
    return {
      ...next,
      totalCount: Math.max(0, page.totalCount - removed.length),
      ...(page.resolvedSummary
        ? { resolvedSummary: resolvedSummaryWithout(page.resolvedSummary, removed) }
        : {}),
      facets: {
        types: typesWithout(page.facets.types, removed),
        repos: page.facets.repos.map((repo) => {
          const dec = sumMatching(removed, (item) => item.repositoryId === repo.id);
          if (dec === 0) return repo;
          const decResolved =
            repo.resolved !== undefined
              ? sumMatching(
                  removed,
                  (item) => item.repositoryId === repo.id && resolvedCategoryOf(item) !== null
                )
              : 0;
          return {
            ...repo,
            main: Math.max(0, repo.main - dec),
            ...(repo.resolved !== undefined
              ? { resolved: Math.max(0, repo.resolved - decResolved) }
              : {}),
          };
        }),
      },
    };
  });
}

export interface SweepCacheScope {
  categories: readonly ResolvedCategory[];
  repos: string[];
  types: string[];
  ages: InboxFilters["ages"];
  excludeIds: string[];
  /** Per-category excluded counts for caches (like `actionable`) that do not hold resolved rows. */
  excludedByCategory?: Partial<Record<ResolvedCategory, number>>;
}

/**
 * Optimistic resolved-tray sweep across cached views. Removes swept resolved
 * rows immediately from resolved and flat views, drops cleared counts from
 * `resolvedSummary`, and updates repository badges so the tray and sidebar
 * respond before the confirming refetch lands.
 */
export function applySweepToCache(
  data: NotificationsCache,
  view: InboxFilters,
  bucket: InboxBucket,
  sweep: SweepCacheScope
): NotificationsCache {
  const { isUnreadOnly, isDoneOnly } = stateView(view);
  if (isDoneOnly) return data;
  const catSet = new Set<ResolvedCategory>(sweep.categories);
  const excludeSet = new Set(sweep.excludeIds);
  const repoSet = sweep.repos.length > 0 ? new Set(sweep.repos) : null;
  const sameScope =
    sameRepoBulkScope(
      { states: ["unread"], types: sweep.types, ages: sweep.ages },
      { states: ["unread"], types: view.types, ages: view.ages }
    ) &&
    [...sweep.repos].sort().join("\0") === [...view.repos].sort().join("\0");

  const matchesItem = (item: InboxItem): boolean => {
    if (item.isDone !== 0) return false;
    if (excludeSet.has(item.id)) return false;
    if (repoSet && !repoSet.has(item.repositoryId)) return false;
    const cat = resolvedCategoryOf(item);
    return cat !== null && catSet.has(cat);
  };

  const loaded = loadedItems(data);
  const matchedLoaded = loaded.filter(matchesItem);
  const matchedIds = new Set(matchedLoaded.map((item) => item.id));

  return mapResponses(data, (page) => {
    let nextSummary = page.resolvedSummary;
    let sweptFromSummary = 0;
    if (page.resolvedSummary && sameScope && isUnreadOnly) {
      let excludedRelease = sweep.excludedByCategory?.release ?? 0;
      let excludedMerged = sweep.excludedByCategory?.merged ?? 0;
      let excludedClosed = sweep.excludedByCategory?.closed ?? 0;
      if (!sweep.excludedByCategory && excludeSet.size > 0) {
        for (const item of loaded) {
          if (!excludeSet.has(item.id)) continue;
          const cat = resolvedCategoryOf(item);
          if (cat === "release") excludedRelease += 1;
          else if (cat === "merged") excludedMerged += 1;
          else if (cat === "closed") excludedClosed += 1;
        }
      }
      const nextRelease = catSet.has("release")
        ? Math.min(page.resolvedSummary.release, excludedRelease)
        : page.resolvedSummary.release;
      const nextMerged = catSet.has("merged")
        ? Math.min(page.resolvedSummary.merged, excludedMerged)
        : page.resolvedSummary.merged;
      const nextClosed = catSet.has("closed")
        ? Math.min(page.resolvedSummary.closed, excludedClosed)
        : page.resolvedSummary.closed;
      const nextTotal = nextRelease + nextMerged + nextClosed;
      sweptFromSummary = Math.max(0, page.resolvedSummary.total - nextTotal);
      nextSummary = {
        release: nextRelease,
        merged: nextMerged,
        closed: nextClosed,
        total: nextTotal,
      };
    } else if (page.resolvedSummary && isUnreadOnly) {
      nextSummary = resolvedSummaryWithout(page.resolvedSummary, matchedLoaded);
    }

    const nextMainFlow =
      bucket === "actionable"
        ? page.mainFlow
        : isUnreadOnly
          ? page.mainFlow.filter((item) => !matchedIds.has(item.id))
          : page.mainFlow.map((item) =>
              matchedIds.has(item.id) ? { ...item, isDone: 1, localUnread: false } : item
            );

    const totalDec = !isUnreadOnly
      ? 0
      : bucket === "actionable"
        ? 0
        : bucket === "resolved" && sameScope
          ? sweptFromSummary
          : matchedLoaded.length;

    const fullAllCats =
      sameScope && isUnreadOnly && catSet.size === 3 && excludeSet.size === 0;
    const repos = page.facets.repos.map((repo) => {
      if (!isUnreadOnly) return repo;
      if (repoSet && !repoSet.has(repo.id)) return repo;
      if (fullAllCats && repo.resolved !== undefined) {
        const dec = repo.resolved;
        if (dec === 0) return repo;
        return {
          ...repo,
          main: Math.max(0, repo.main - dec),
          resolved: 0,
          ...(repo.pending !== undefined ? { pending: Math.max(0, repo.pending - dec) } : {}),
        };
      }
      const dec = sumMatching(matchedLoaded, (item) => item.repositoryId === repo.id);
      if (dec === 0) return repo;
      return {
        ...repo,
        main: Math.max(0, repo.main - dec),
        ...(repo.resolved !== undefined ? { resolved: Math.max(0, repo.resolved - dec) } : {}),
        ...(repo.pending !== undefined ? { pending: Math.max(0, repo.pending - dec) } : {}),
      };
    });

    return {
      ...page,
      mainFlow: nextMainFlow,
      totalCount: Math.max(0, page.totalCount - totalDec),
      ...(nextSummary ? { resolvedSummary: nextSummary } : {}),
      facets: {
        types: isUnreadOnly ? typesWithout(page.facets.types, matchedLoaded) : page.facets.types,
        repos,
      },
    };
  });
}

/** How many of `items` each repository holds. */
function countByRepo(items: InboxItem[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.repositoryId, (counts.get(item.repositoryId) ?? 0) + 1);
  return counts;
}

/**
 * Optimistic repo done for one cached view.
 *
 * When the request's scope is this view's own filters, every loaded row of
 * the repositories is in scope: the open view loses them, the total drops by
 * the repositories' main flow counts (which cover the rows not loaded yet
 * too) and their digest groups go. The type facets can only drop by the
 * loaded rows until the refetch.
 *
 * Any other view, such as the palette's or a view the user filtered after
 * confirming, changes only the loaded rows the scope selects and leaves the
 * quiet counts to the refetch. An age-scoped request that is confirmed or
 * runs against another view changes nothing here, because a row can cross
 * the age boundary before the server applies it.
 */
export function applyRepoDoneToCache(
  data: NotificationsCache,
  view: InboxFilters,
  repositoryIds: string[],
  scope: RepoBulkFilterScope,
  opts: { confirmed?: boolean } = {}
): NotificationsCache {
  const repos = new Set(repositoryIds);
  const scopeIsView = sameRepoBulkScope(scope, view);
  if (hasRepoBulkAgeScope(scope) && (!scopeIsView || opts.confirmed)) return data;
  const { isUnreadOnly: leaves } = stateView(view);

  if (scopeIsView) {
    const inRepoFilter = (id: string) => view.repos.length === 0 || view.repos.includes(id);
    const removed = leaves ? loadedItems(data).filter((item) => repos.has(item.repositoryId)) : [];
    return mapResponses(data, (page) => {
      const leaving = leaves
        ? page.facets.repos.reduce(
            (n, repo) => (repos.has(repo.id) && inRepoFilter(repo.id) ? n + repo.main : n),
            0
          )
        : 0;
      const allResolvedReposCleared =
        leaves &&
        page.facets.repos.every(
          (repo) => !inRepoFilter(repo.id) || repos.has(repo.id) || (repo.resolved ?? 0) === 0
        );
      const nextSummary =
        page.resolvedSummary && leaves
          ? allResolvedReposCleared
            ? { release: 0, merged: 0, closed: 0, total: 0 }
            : resolvedSummaryWithout(page.resolvedSummary, removed)
          : page.resolvedSummary;
      return {
        ...page,
        mainFlow: applyRepoAction(page.mainFlow, repositoryIds, "done", view.states),
        collapsedSection: leaves
          ? page.collapsedSection.filter((group) => !repos.has(group.repositoryId))
          : page.collapsedSection,
        totalCount: Math.max(0, page.totalCount - leaving),
        ...(nextSummary ? { resolvedSummary: nextSummary } : {}),
        facets: {
          types: typesWithout(page.facets.types, removed),
          repos: page.facets.repos.map((repo) =>
            repos.has(repo.id)
              ? leaves
                ? { ...repo, main: 0, quiet: 0, resolved: 0, pending: 0, unread: 0 }
                : { ...repo, pending: 0 }
              : repo
          ),
        },
      };
    });
  }

  const now = (isPaged(data) ? data.pages[0]?.now : data.now) ?? Date.now();
  const matched = loadedItems(data).filter(
    (item) => repos.has(item.repositoryId) && matchesRepoDoneScope(item, scope, now)
  );
  if (matched.length === 0) return data;
  const matchedIds = matched.map((item) => item.id);
  const removed = leaves ? matched : [];
  const matchedPerRepo = countByRepo(matched);
  const removedPerRepo = countByRepo(removed);
  const removedResolvedPerRepo = countByRepo(
    removed.filter((item) => resolvedCategoryOf(item) !== null)
  );
  const removedUnreadPerRepo = countByRepo(removed.filter((item) => item.isRead === 0));
  return mapResponses(data, (page) => ({
    ...page,
    mainFlow: applyOptimisticList(page.mainFlow, matchedIds, "done", view.states),
    totalCount: Math.max(0, page.totalCount - removed.length),
    ...(page.resolvedSummary
      ? { resolvedSummary: resolvedSummaryWithout(page.resolvedSummary, removed) }
      : {}),
    facets: {
      types: typesWithout(page.facets.types, removed),
      repos: page.facets.repos.map((repo) => {
        const doneHere = matchedPerRepo.get(repo.id) ?? 0;
        if (doneHere === 0) return repo;
        const leftHere = removedPerRepo.get(repo.id) ?? 0;
        const resolvedLeftHere = removedResolvedPerRepo.get(repo.id) ?? 0;
        return {
          ...repo,
          main: Math.max(0, repo.main - leftHere),
          ...(repo.resolved !== undefined
            ? { resolved: Math.max(0, repo.resolved - resolvedLeftHere) }
            : {}),
          ...(repo.pending !== undefined
            ? { pending: Math.max(0, repo.pending - doneHere) }
            : {}),
          ...(repo.unread !== undefined
            ? { unread: Math.max(0, repo.unread - (removedUnreadPerRepo.get(repo.id) ?? 0)) }
            : {}),
        };
      }),
    },
  }));
}

/**
 * Optimistic repo read for one cached view: every row stays. In the view
 * the scope came from, every loaded row of the repositories is in scope and
 * their unread counts go to zero; any other view marks only the loaded rows
 * the scope selects and counts just those out.
 */
export function applyRepoReadToCache(
  data: NotificationsCache,
  view: InboxFilters,
  repositoryIds: string[],
  scope: RepoBulkFilterScope
): NotificationsCache {
  const repos = new Set(repositoryIds);
  if (sameRepoBulkScope(scope, view)) {
    return mapResponses(data, (page) => ({
      ...page,
      mainFlow: applyRepoAction(page.mainFlow, repositoryIds, "read", view.states),
      collapsedSection: page.collapsedSection.map((group) =>
        repos.has(group.repositoryId) ? { ...group, unreadCount: 0 } : group
      ),
      facets: {
        ...page.facets,
        repos: page.facets.repos.map((repo) => (repos.has(repo.id) ? { ...repo, unread: 0 } : repo)),
      },
    }));
  }
  const now = (isPaged(data) ? data.pages[0]?.now : data.now) ?? Date.now();
  const matched = loadedItems(data).filter(
    (item) => repos.has(item.repositoryId) && matchesRepoReadScope(item, scope, now)
  );
  if (matched.length === 0) return data;
  const matchedIds = matched.map((item) => item.id);
  const readPerRepo = countByRepo(matched);
  return mapResponses(data, (page) => ({
    ...page,
    mainFlow: applyOptimisticList(page.mainFlow, matchedIds, "read", view.states),
    facets: {
      ...page.facets,
      repos: page.facets.repos.map((repo) => {
        const readHere = readPerRepo.get(repo.id) ?? 0;
        return readHere === 0 || repo.unread === undefined
          ? repo
          : { ...repo, unread: Math.max(0, repo.unread - readHere) };
      }),
    },
  }));
}

/** Merges fresh fields into one row wherever it is loaded. */
export function mergeItemInCache(
  data: NotificationsCache,
  id: string,
  patch: Partial<InboxItem>
): NotificationsCache {
  return mapResponses(data, (page) =>
    page.mainFlow.some((row) => row.id === id)
      ? { ...page, mainFlow: page.mainFlow.map((row) => (row.id === id ? { ...row, ...patch } : row)) }
      : page
  );
}

/** Drops a row that is gone on GitHub, and counts it out of the total. */
export function removeItemFromCache(data: NotificationsCache, id: string): NotificationsCache {
  if (!loadedItems(data).some((row) => row.id === id)) return data;
  return mapResponses(data, (page) => ({
    ...page,
    mainFlow: page.mainFlow.filter((row) => row.id !== id),
    totalCount: Math.max(0, page.totalCount - 1),
  }));
}

/** Per-repository Woke fields captured from one cached notifications entry for safe rollback. */
export interface RepoWokeSnapshot {
  rows: Map<string, number | null>;
  digest: { wokeAt: number | null } | null;
  facet: { wokeAt: number | null; snoozedUntil: number | null | undefined } | null;
}

/** Captures a repository's current Woke fields across every loaded page, or null if none are set. */
export function snapshotRepoWokeInCache(
  data: NotificationsCache,
  repositoryId: string
): RepoWokeSnapshot | null {
  const pages = isPaged(data) ? data.pages : [data];
  const rows = new Map<string, number | null>();
  let digest: RepoWokeSnapshot["digest"] = null;
  let facet: RepoWokeSnapshot["facet"] = null;

  for (const page of pages) {
    for (const row of page.mainFlow) {
      if (row.repositoryId === repositoryId && row.isWoke && !rows.has(row.id)) {
        rows.set(row.id, row.wokeAt ?? null);
      }
    }
    for (const group of page.collapsedSection) {
      if (group.repositoryId === repositoryId && group.isWoke) {
        digest = { wokeAt: group.wokeAt ?? null };
      }
    }
    for (const repo of page.facets.repos) {
      if (repo.id === repositoryId && repo.isWoke) {
        facet = { wokeAt: repo.wokeAt ?? null, snoozedUntil: repo.snoozedUntil };
      }
    }
  }

  if (rows.size === 0 && !digest && !facet) return null;
  return { rows, digest, facet };
}

/** Optimistically clears a repository's Woke state across every cached page. */
export function clearRepoWokeInCache(
  data: NotificationsCache,
  repositoryId: string
): NotificationsCache {
  return mapResponses(data, (page) => ({
    ...page,
    mainFlow: page.mainFlow.map((row) =>
      row.repositoryId === repositoryId && row.isWoke
        ? { ...row, isWoke: false, wokeAt: null }
        : row
    ),
    collapsedSection: page.collapsedSection.map((group) =>
      group.repositoryId === repositoryId && group.isWoke
        ? { ...group, isWoke: false, wokeAt: null }
        : group
    ),
    facets: {
      ...page.facets,
      repos: page.facets.repos.map((repo) =>
        repo.id === repositoryId && repo.isWoke
          ? { ...repo, isWoke: false, wokeAt: null, snoozedUntil: null }
          : repo
      ),
    },
  }));
}

/** Restores only one repository's Woke state so concurrent sibling mutations stay intact. */
export function restoreRepoWokeInCache(
  data: NotificationsCache,
  repositoryId: string,
  snapshot: RepoWokeSnapshot
): NotificationsCache {
  return mapResponses(data, (page) => ({
    ...page,
    mainFlow:
      snapshot.rows.size === 0
        ? page.mainFlow
        : page.mainFlow.map((row) =>
            row.repositoryId === repositoryId && row.isDone === 0 && snapshot.rows.has(row.id)
              ? { ...row, isWoke: true, wokeAt: snapshot.rows.get(row.id) ?? null }
              : row
          ),
    collapsedSection: !snapshot.digest
      ? page.collapsedSection
      : page.collapsedSection.map((group) =>
          group.repositoryId === repositoryId && !group.isSnoozed
            ? { ...group, isWoke: true, wokeAt: snapshot.digest!.wokeAt }
            : group
        ),
    facets: !snapshot.facet
      ? page.facets
      : {
          ...page.facets,
          repos: page.facets.repos.map((repo) =>
            repo.id === repositoryId && !repo.isSnoozed && repo.snoozedUntil == null
              ? {
                  ...repo,
                  isWoke: true,
                  wokeAt: snapshot.facet!.wokeAt,
                  snoozedUntil: snapshot.facet!.snoozedUntil,
                }
              : repo
          ),
        },
  }));
}
