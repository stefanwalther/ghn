import { describe, expect, test } from "vitest";
import type { InboxItem } from "@/components/inbox/notification-list";
import {
  applyBulkToCache,
  applyRepoDoneToCache,
  applyRepoReadToCache,
  clearRepoWokeInCache,
  filtersOfKey,
  flattenPages,
  loadedItems,
  mergeItemInCache,
  removeItemFromCache,
  restoreRepoPinInCache,
  restoreRepoWokeInCache,
  setRepoPinInCache,
  snapshotRepoPinInCache,
  snapshotRepoWokeInCache,
  type NotificationPages,
  type NotificationsCache,
} from "@/lib/notifications-cache";
import type { NotificationsResponse } from "@/lib/queries";
import { queryKeys } from "@/lib/query-keys";
import type { InboxFilters } from "@/lib/view-state";

/**
 * The client's cached inbox pages and the palette's single page.
 *
 * Every page carries its own copy of the full-backlog facets, digest groups
 * and total. An optimistic change applies one adjustment to every copy, so
 * whichever page the inbox reads its facts from, they agree.
 */

function item(id: string, repositoryId: string, extra: Partial<InboxItem> = {}): InboxItem {
  return {
    id,
    repositoryId,
    repositoryName: repositoryId.replace("--", "/"),
    subject: `Subject ${id}`,
    subjectType: "Issue",
    subjectState: "open",
    reason: "mention",
    prMerged: false,
    createdAt: 1000 - Number(id.slice(1)),
    isRead: 0,
    isDone: 0,
    localUnread: false,
    sourceUrl: `https://github.com/x/${id}`,
    due: true,
    dueLabel: null,
    ...extra,
  };
}

const facets = (): NotificationsResponse["facets"] => ({
  types: [
    { value: "all", label: "All", count: 40 },
    { value: "pull_request", label: "Pull requests", count: 12 },
    { value: "mention", label: "Mention", count: 30 },
  ],
  repos: [
    { id: "acme--web", fullName: "acme/web", main: 25, quiet: 0, pending: 25, unread: 20, isSnoozed: false, rhythm: "immediate" },
    { id: "acme--api", fullName: "acme/api", main: 15, quiet: 3, pending: 18, unread: 9, isSnoozed: false, rhythm: "immediate" },
  ],
});

function page(mainFlow: InboxItem[], extra: Partial<NotificationsResponse> = {}): NotificationsResponse {
  return {
    mainFlow,
    collapsedSection: [
      {
        repositoryId: "acme--api",
        repositoryName: "acme/api",
        rhythm: "weekly",
        nextDueAt: null,
        nextDueLabel: "",
        pendingCount: 3,
        unreadCount: 2,
        isSnoozed: false,
        snoozeLabel: "Not snoozed",
      },
    ],
    facets: facets(),
    lastSyncAt: null,
    stale: false,
    queueDepth: 0,
    totalCount: 40,
    hasMore: true,
    nextCursor: "next",
    ...extra,
  };
}

/** Two loaded pages of an open inbox of 40 main flow rows. */
function twoPages(): NotificationPages {
  return {
    pages: [
      page([item("n1", "acme--web"), item("n2", "acme--api", { subjectType: "PullRequest" })], {
        nextCursor: "c1",
      }),
      page([item("n3", "acme--web"), item("n4", "acme--api")], { nextCursor: "c2" }),
    ],
    pageParams: [null, "c1"],
  };
}

const OPEN: InboxFilters = { repos: [], states: ["unread"], types: [], ages: [] };
const DONE: InboxFilters = { repos: [], states: ["done"], types: [], ages: [] };
const BOTH: InboxFilters = { repos: [], states: ["unread", "done"], types: [], ages: [] };

/** The scope a repo action sends: a view's filters without the repositories. */
function scopeOf(view: InboxFilters) {
  return { states: view.states, types: view.types, ages: view.ages };
}

function pagesOf(data: NotificationsCache): NotificationsResponse[] {
  return "pages" in data ? data.pages : [data];
}

describe("the loaded pages read as one inbox", () => {
  test("every loaded row in order, with the last page's full-backlog facts", () => {
    const data = twoPages();
    data.pages[1] = { ...data.pages[1]!, totalCount: 41, hasMore: false, nextCursor: null };
    const flat = flattenPages(data);
    expect(flat.mainFlow.map((i) => i.id)).toEqual(["n1", "n2", "n3", "n4"]);
    expect(flat.totalCount).toBe(41);
    expect(flat.hasMore).toBe(false);
    expect(flat.nextCursor).toBeNull();
  });

  test("a single page is returned as it is", () => {
    const only = page([item("n1", "acme--web")]);
    expect(flattenPages({ pages: [only], pageParams: [null] })).toBe(only);
  });

  test("a row loaded twice shows once, where it came first", () => {
    const data = twoPages();
    data.pages[1]!.mainFlow.push(item("n1", "acme--web", { subject: "moved" }));
    expect(loadedItems(data).map((i) => i.id)).toEqual(["n1", "n2", "n3", "n4"]);
    expect(loadedItems(data)[0]?.subject).toBe("Subject n1");
  });
});

describe("an optimistic bulk triage", () => {
  test("done in the open view removes the rows from every page and every copy of the counts", () => {
    const next = applyBulkToCache(twoPages(), OPEN, ["n2", "n3"], "done");
    expect(loadedItems(next).map((i) => i.id)).toEqual(["n1", "n4"]);
    for (const p of pagesOf(next)) {
      expect(p.totalCount).toBe(38);
      expect(p.facets.types.find((t) => t.value === "all")?.count).toBe(38);
      expect(p.facets.types.find((t) => t.value === "pull_request")?.count).toBe(11);
      expect(p.facets.types.find((t) => t.value === "mention")?.count).toBe(28);
      expect(p.facets.repos.map((r) => r.main)).toEqual([24, 14]);
    }
  });

  test("the palette's single page changes the same way", () => {
    const flat = page([item("n1", "acme--web"), item("n2", "acme--api")]);
    const next = applyBulkToCache(flat, OPEN, ["n2"], "done") as NotificationsResponse;
    expect(next.mainFlow.map((i) => i.id)).toEqual(["n1"]);
    expect(next.totalCount).toBe(39);
  });

  test("done in the both-states view marks the rows in place and keeps the counts", () => {
    const next = applyBulkToCache(twoPages(), BOTH, ["n3"], "done");
    expect(loadedItems(next).find((i) => i.id === "n3")).toMatchObject({ isDone: 1 });
    for (const p of pagesOf(next)) expect(p.totalCount).toBe(40);
  });

  test("unread in the done view takes the rows out of it", () => {
    const next = applyBulkToCache(twoPages(), DONE, ["n4"], "unread");
    expect(loadedItems(next).map((i) => i.id)).toEqual(["n1", "n2", "n3"]);
    for (const p of pagesOf(next)) expect(p.totalCount).toBe(39);
  });

  test("read keeps every row and every count", () => {
    const next = applyBulkToCache(twoPages(), OPEN, ["n1"], "read");
    expect(loadedItems(next).find((i) => i.id === "n1")?.isRead).toBe(1);
    for (const p of pagesOf(next)) {
      expect(p.totalCount).toBe(40);
      expect(p.facets).toEqual(facets());
    }
  });

  test("no ids changes nothing", () => {
    const data = twoPages();
    expect(applyBulkToCache(data, OPEN, [], "done")).toBe(data);
  });
});

describe("an optimistic repo done in the view it was asked from", () => {
  test("the total drops by the repository's main flow count, loaded or not", () => {
    const next = applyRepoDoneToCache(twoPages(), OPEN, ["acme--api"], scopeOf(OPEN));
    expect(loadedItems(next).map((i) => i.id)).toEqual(["n1", "n3"]);
    for (const p of pagesOf(next)) {
      expect(p.totalCount).toBe(25);
      expect(p.collapsedSection).toEqual([]);
      expect(p.facets.repos.find((r) => r.id === "acme--api")).toMatchObject({
        main: 0,
        quiet: 0,
        pending: 0,
        unread: 0,
      });
      // The type counts only know the loaded rows until the refetch.
      expect(p.facets.types.find((t) => t.value === "all")?.count).toBe(38);
    }
  });

  test("a repository outside the repository filter leaves the total alone", () => {
    const filtered = { ...OPEN, repos: ["acme--web"] };
    const next = applyRepoDoneToCache(twoPages(), filtered, ["acme--api"], scopeOf(filtered));
    for (const p of pagesOf(next)) expect(p.totalCount).toBe(40);
  });

  test("the both-states view keeps the rows and clears the pending counts", () => {
    const next = applyRepoDoneToCache(twoPages(), BOTH, ["acme--web"], scopeOf(BOTH));
    expect(loadedItems(next).filter((i) => i.repositoryId === "acme--web").every((i) => i.isDone === 1)).toBe(true);
    for (const p of pagesOf(next)) {
      expect(p.totalCount).toBe(40);
      expect(p.facets.repos.find((r) => r.id === "acme--web")).toMatchObject({ main: 25, pending: 0 });
    }
  });
});

describe("an optimistic repo done in another view", () => {
  const PULLS = { states: ["unread" as const], types: ["pull_request"], ages: [] };

  test("only the loaded rows the scope selects leave, and only they are counted out", () => {
    // Asked from a pull-request view; this cache is the unfiltered open view.
    const next = applyRepoDoneToCache(twoPages(), OPEN, ["acme--api"], PULLS);
    expect(loadedItems(next).map((i) => i.id)).toEqual(["n1", "n3", "n4"]);
    for (const p of pagesOf(next)) {
      expect(p.totalCount).toBe(39);
      expect(p.facets.repos.find((r) => r.id === "acme--api")).toMatchObject({
        main: 14,
        quiet: 3,
        pending: 17,
        unread: 8,
      });
      // The quiet group waits for the refetch.
      expect(p.collapsedSection).toHaveLength(1);
    }
  });

  test("the palette's both-states page marks the selected rows done in place", () => {
    const flat = page([
      item("n1", "acme--api", { subjectType: "PullRequest" }),
      item("n2", "acme--api"),
    ]);
    const next = applyRepoDoneToCache(flat, BOTH, ["acme--api"], PULLS) as NotificationsResponse;
    expect(next.mainFlow.map((i) => [i.id, i.isDone])).toEqual([
      ["n1", 1],
      ["n2", 0],
    ]);
    expect(next.totalCount).toBe(40);
  });

  test("an age-scoped request leaves every other view to the refetch", () => {
    const data = twoPages();
    const lastDay = { states: ["unread" as const], types: [], ages: ["24h" as const] };
    expect(applyRepoDoneToCache(data, OPEN, ["acme--api"], lastDay)).toBe(data);
  });

  test("a confirmed age-scoped request waits for the refetch even in its own view", () => {
    const data = twoPages();
    const view = { ...OPEN, ages: ["24h" as const] };
    expect(applyRepoDoneToCache(data, view, ["acme--api"], scopeOf(view), { confirmed: true })).toBe(data);
    // Unconfirmed, the rows on screen leave at once.
    expect(loadedItems(applyRepoDoneToCache(data, view, ["acme--api"], scopeOf(view)))).toHaveLength(2);
  });
});

describe("an optimistic repo read", () => {
  test("in its own view every page marks the rows read and zeroes the unread counts", () => {
    const next = applyRepoReadToCache(twoPages(), OPEN, ["acme--api"], scopeOf(OPEN));
    expect(loadedItems(next).filter((i) => i.repositoryId === "acme--api").every((i) => i.isRead === 1)).toBe(true);
    for (const p of pagesOf(next)) {
      expect(p.collapsedSection[0]?.unreadCount).toBe(0);
      expect(p.facets.repos.find((r) => r.id === "acme--api")).toMatchObject({ unread: 0 });
      expect(p.totalCount).toBe(40);
    }
  });

  test("in another view only the rows the scope selects turn read", () => {
    const pulls = { states: ["unread" as const], types: ["pull_request"], ages: [] };
    const next = applyRepoReadToCache(twoPages(), OPEN, ["acme--api"], pulls);
    expect(loadedItems(next).find((i) => i.id === "n2")?.isRead).toBe(1);
    expect(loadedItems(next).find((i) => i.id === "n4")?.isRead).toBe(0);
    for (const p of pagesOf(next)) {
      expect(p.facets.repos.find((r) => r.id === "acme--api")?.unread).toBe(8);
      expect(p.collapsedSection[0]?.unreadCount).toBe(2);
    }
  });
});

describe("a confirmed change to one row", () => {
  test("a sync merges the fresh fields into the page that holds the row", () => {
    const data = twoPages();
    const next = mergeItemInCache(data, "n3", { subject: "Fresh" }) as NotificationPages;
    expect(next.pages[1]?.mainFlow[0]?.subject).toBe("Fresh");
    // The other page is untouched, so its rows keep their identity.
    expect(next.pages[0]).toBe(data.pages[0]);
  });

  test("a gone thread leaves its page and every copy of the total", () => {
    const next = removeItemFromCache(twoPages(), "n4");
    expect(loadedItems(next).map((i) => i.id)).toEqual(["n1", "n2", "n3"]);
    for (const p of pagesOf(next)) expect(p.totalCount).toBe(39);
  });

  test("a thread that is not loaded changes nothing", () => {
    const data = twoPages();
    expect(removeItemFromCache(data, "n99")).toBe(data);
  });

  test("clearing a repository's Woke state updates rows, quiet groups, and facets", () => {
    const base = twoPages();
    const wokeAt = 1_700_000_000_000;
    const withWoke: NotificationPages = {
      ...base,
      pages: base.pages.map((p) => ({
        ...p,
        mainFlow: p.mainFlow.map((row) => ({ ...row, isWoke: true, wokeAt })),
        collapsedSection: p.collapsedSection.map((group) => ({ ...group, isWoke: true, wokeAt })),
        facets: {
          ...p.facets,
          repos: p.facets.repos.map((repo) => ({
            ...repo,
            isWoke: true,
            wokeAt,
            snoozedUntil: wokeAt,
          })),
        },
      })),
    };

    const next = clearRepoWokeInCache(withWoke, "acme--api") as NotificationPages;
    for (const p of next.pages) {
      for (const row of p.mainFlow) {
        expect(row.isWoke).toBe(row.repositoryId !== "acme--api");
        expect(row.wokeAt).toBe(row.repositoryId === "acme--api" ? null : wokeAt);
      }
      const apiGroup = p.collapsedSection.find((g) => g.repositoryId === "acme--api");
      expect(apiGroup?.isWoke).toBe(false);
      expect(apiGroup?.wokeAt).toBeNull();
      const apiFacet = p.facets.repos.find((r) => r.id === "acme--api");
      expect(apiFacet).toMatchObject({ isWoke: false, wokeAt: null, snoozedUntil: null });
      const webFacet = p.facets.repos.find((r) => r.id === "acme--web");
      expect(webFacet).toMatchObject({ isWoke: true, wokeAt, snoozedUntil: wokeAt });
    }
  });

  test("restoring a repository's Woke snapshot leaves concurrent sibling updates intact", () => {
    const base = twoPages();
    const wokeWeb = 1_700_000_000_000;
    const wokeApi = 1_700_000_060_000;
    const withBothWoke: NotificationPages = {
      ...base,
      pages: base.pages.map((p) => ({
        ...p,
        mainFlow: p.mainFlow.map((row) => ({
          ...row,
          isWoke: true,
          wokeAt: row.repositoryId === "acme--web" ? wokeWeb : wokeApi,
        })),
        collapsedSection: p.collapsedSection.map((group) => ({
          ...group,
          isWoke: true,
          wokeAt: wokeApi,
        })),
        facets: {
          ...p.facets,
          repos: p.facets.repos.map((repo) => {
            const ts = repo.id === "acme--web" ? wokeWeb : wokeApi;
            return { ...repo, isWoke: true, wokeAt: ts, snoozedUntil: ts };
          }),
        },
      })),
    };

    // Simulate concurrent optimistic clears: web first, then api.
    const webSnap = snapshotRepoWokeInCache(withBothWoke, "acme--web");
    expect(webSnap).not.toBeNull();
    const afterWebClear = clearRepoWokeInCache(withBothWoke, "acme--web");

    const apiSnap = snapshotRepoWokeInCache(afterWebClear, "acme--api");
    expect(apiSnap).not.toBeNull();
    const afterBothClear = clearRepoWokeInCache(afterWebClear, "acme--api");

    // Web fails first -> restores only web, keeping api cleared.
    const afterWebRestore = restoreRepoWokeInCache(
      afterBothClear,
      "acme--web",
      webSnap!
    ) as NotificationPages;
    for (const p of afterWebRestore.pages) {
      expect(p.facets.repos.find((r) => r.id === "acme--web")).toMatchObject({
        isWoke: true,
        wokeAt: wokeWeb,
        snoozedUntil: wokeWeb,
      });
      expect(p.facets.repos.find((r) => r.id === "acme--api")).toMatchObject({
        isWoke: false,
        wokeAt: null,
        snoozedUntil: null,
      });
    }

    // Api fails second -> restores api without clobbering web's restored state.
    const afterBothRestore = restoreRepoWokeInCache(
      afterWebRestore,
      "acme--api",
      apiSnap!
    ) as NotificationPages;
    for (const p of afterBothRestore.pages) {
      expect(p.facets.repos.find((r) => r.id === "acme--web")).toMatchObject({
        isWoke: true,
        wokeAt: wokeWeb,
        snoozedUntil: wokeWeb,
      });
      expect(p.facets.repos.find((r) => r.id === "acme--api")).toMatchObject({
        isWoke: true,
        wokeAt: wokeApi,
        snoozedUntil: wokeApi,
      });
      expect(p.collapsedSection.find((g) => g.repositoryId === "acme--api")).toMatchObject({
        isWoke: true,
        wokeAt: wokeApi,
      });
      for (const row of p.mainFlow) {
        expect(row.isWoke).toBe(true);
        expect(row.wokeAt).toBe(row.repositoryId === "acme--web" ? wokeWeb : wokeApi);
      }
    }
  });

  test("snapshot returns null when a repo is not woken, and restore skips newly snoozed repos", () => {
    const base = twoPages();
    expect(snapshotRepoWokeInCache(base, "acme--web")).toBeNull();

    const wokeAt = 1_700_000_000_000;
    const futureSnooze = 1_800_000_000_000;
    const withWoke: NotificationPages = {
      ...base,
      pages: base.pages.map((p) => ({
        ...p,
        facets: {
          ...p.facets,
          repos: p.facets.repos.map((r) =>
            r.id === "acme--web" ? { ...r, isWoke: true, wokeAt, snoozedUntil: wokeAt } : r
          ),
        },
      })),
    };

    const snap = snapshotRepoWokeInCache(withWoke, "acme--web")!;
    const reSnoozed: NotificationPages = {
      ...withWoke,
      pages: withWoke.pages.map((p) => ({
        ...p,
        facets: {
          ...p.facets,
          repos: p.facets.repos.map((r) =>
            r.id === "acme--web"
              ? { ...r, isWoke: false, wokeAt: null, isSnoozed: true, snoozedUntil: futureSnooze }
              : r
          ),
        },
      })),
    };

    const restored = restoreRepoWokeInCache(reSnoozed, "acme--web", snap) as NotificationPages;
    for (const p of restored.pages) {
      expect(p.facets.repos.find((r) => r.id === "acme--web")).toMatchObject({
        isWoke: false,
        wokeAt: null,
        isSnoozed: true,
        snoozedUntil: futureSnooze,
      });
    }
  });

  test("updating a repository's pin state updates facets and quiet groups across every page", () => {
    const base = twoPages();
    const next = setRepoPinInCache(base, "acme--api", true) as NotificationPages;
    for (const p of next.pages) {
      expect(p.facets.repos.find((r) => r.id === "acme--api")?.pinned).toBe(true);
      expect(p.facets.repos.find((r) => r.id === "acme--web")?.pinned).toBeFalsy();
      expect(p.collapsedSection.find((g) => g.repositoryId === "acme--api")?.pinned).toBe(true);
      expect(p.totalCount).toBe(40);
    }
  });

  test("restoring a repository's pin snapshot leaves concurrent sibling pin updates intact", () => {
    const base = twoPages();
    const webSnap = snapshotRepoPinInCache(base, "acme--web");
    expect(webSnap).toBe(false);
    const afterWebPin = setRepoPinInCache(base, "acme--web", true);

    const apiSnap = snapshotRepoPinInCache(afterWebPin, "acme--api");
    expect(apiSnap).toBe(false);
    const afterBothPin = setRepoPinInCache(afterWebPin, "acme--api", true);

    // Web fails first -> restores web without unpinning api.
    const afterWebRestore = restoreRepoPinInCache(
      afterBothPin,
      "acme--web",
      webSnap!
    ) as NotificationPages;
    for (const p of afterWebRestore.pages) {
      expect(p.facets.repos.find((r) => r.id === "acme--web")?.pinned).toBe(false);
      expect(p.facets.repos.find((r) => r.id === "acme--api")?.pinned).toBe(true);
      expect(p.collapsedSection.find((g) => g.repositoryId === "acme--api")?.pinned).toBe(true);
    }

    // Missing repository snapshots to null.
    expect(snapshotRepoPinInCache(base, "unknown--repo")).toBeNull();
  });
});

describe("a cache key", () => {
  test("reads back the filters it was built from", () => {
    const filters: InboxFilters = { repos: ["acme--web"], states: ["done"], types: ["release"], ages: ["7d"] };
    expect(filtersOfKey(queryKeys.notifications(filters))).toEqual(filters);
    expect(filtersOfKey(queryKeys.notifications(filters, 400))).toEqual(filters);
  });

  test("of another kind reads as no filters", () => {
    expect(filtersOfKey(queryKeys.repositories())).toBeNull();
    expect(filtersOfKey(["notifications", "broken"])).toBeNull();
  });
});
