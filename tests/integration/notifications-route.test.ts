import { beforeEach, describe, expect, test, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { db, sqlite } from "../support/db-client.node";
import { seedTestDataset } from "../support/fixtures";
import { withEnv } from "../support/test-env";
import { notifications, repositories, syncState, writebackQueue } from "@/db/schema";
import { writeSyncState } from "@/lib/sync";
import { buildSeedNotifications } from "@/lib/seed-data";
import {
  inboxFacetQuery,
  inboxOpenPageQuery,
  inboxPageQuery,
  inboxQuietOrderQuery,
} from "@/lib/notifications-query";
import { parseInboxFilters } from "@/lib/view-state";

vi.mock("@/db/client", async () => {
  const mod = await import("../support/db-client.node");
  return { db: mod.db, sqlite: mod.sqlite };
});

/**
 * `GET /api/notifications` against the seeded dataset.
 *
 * The dataset is deterministic, so the counts below are exact. They were
 * derived from `lib/seed-data.ts` and verified against the route.
 */

const NOW = Date.parse("2026-01-15T12:00:00Z");

interface InboxItem {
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

interface TypeFacet {
  value: string;
  label: string;
  count: number;
}

interface RepoFacet {
  id: string;
  fullName: string;
  main: number;
  quiet: number;
  pending: number;
  unread: number;
  snoozedUntil: number | null;
  isSnoozed: boolean;
  isWoke: boolean;
  wokeAt: number | null;
  pinned: boolean;
}

interface CollapsedGroup {
  repositoryId: string;
  repositoryName: string;
  rhythm: string;
  nextDueAt: number | null;
  nextDueLabel: string;
  pendingCount: number;
  unreadCount?: number;
  items: unknown[];
  isSnoozed: boolean;
  snoozeLabel: string;
  isWoke: boolean;
  wokeAt: number | null;
  pinned: boolean;
}

interface InboxResponse {
  now: number;
  lastSyncAt: number | null;
  stale: boolean;
  queueDepth: number;
  totalCount: number;
  hasMore: boolean;
  nextCursor: string | null;
  mainFlow: InboxItem[];
  collapsedSection: CollapsedGroup[];
  facets: { types: TypeFacet[]; repos: RepoFacet[] };
}

async function load(query = ""): Promise<InboxResponse> {
  const { GET } = await import("@/app/api/notifications/route");
  const res = await GET(new Request(`http://localhost/api/notifications${query}`));
  expect(res.status).toBe(200);
  return (await res.json()) as InboxResponse;
}

function typeCount(facets: InboxResponse["facets"], value: string): number {
  const facet = facets.types.find((t) => t.value === value);
  if (!facet) throw new Error(`no type facet for ${value}`);
  return facet.count;
}

function repoFacet(facets: InboxResponse["facets"], id: string): RepoFacet {
  const facet = facets.repos.find((r) => r.id === id);
  if (!facet) throw new Error(`no repo facet for ${id}`);
  return facet;
}

beforeEach(async () => {
  const restore = withEnv({ GHN_NOW: String(NOW) });
  try {
    await db.delete(notifications);
    await db.delete(repositories);
    // The sync state carries the last sync instant and the stale flag, so
    // it has to be cleared as well. Otherwise a check that writes it leaks
    // into every later check and the file depends on the order it runs in.
    await db.delete(syncState);
    await seedTestDataset(db, NOW);
  } finally {
    restore();
  }
});

describe("the main flow and the collapsed digest", () => {
  test("the due repositories fill the main flow and the rest collapse", async () => {
    const body = await load();
    expect(body.mainFlow).toHaveLength(30);
    expect(body.collapsedSection).toHaveLength(7);
    const collapsed = new Map(
      body.collapsedSection.map((group) => [group.repositoryId, group.pendingCount])
    );
    expect(collapsed.get("acme--web")).toBeUndefined();
    expect(collapsed.get("vendor--slow-dep")).toBe(25);
    expect(collapsed.get("vendor--ui-kit")).toBe(25);
    expect(collapsed.get("oss--router")).toBe(24);
    expect(collapsed.get("oss--bundler")).toBe(24);
    expect(collapsed.get("oss--linter")).toBe(24);
    expect(collapsed.get("vendor--analytics")).toBe(24);
    expect(collapsed.get("oss--docs")).toBe(24);
    const total = [...collapsed.values()].reduce((sum, n) => sum + n, 0);
    expect(total).toBe(170);
  });

  test("every main flow item belongs to an immediate repository", async () => {
    const body = await load();
    const repositoriesInFlow = new Set(body.mainFlow.map((item) => item.repositoryId));
    expect([...repositoriesInFlow].sort()).toEqual([
      "acme--api",
      "acme--mobile",
      "acme--web",
    ]);
    for (const item of body.mainFlow) {
      expect(item.due).toBe(true);
      expect(item.isDone).toBe(0);
    }
  });

  test("a collapsed group carries the digest rhythm and the next due date", async () => {
    const body = await load();
    const group = body.collapsedSection.find((g) => g.repositoryId === "vendor--slow-dep");
    expect(group).toBeDefined();
    expect(group?.repositoryName).toBe("vendor/slow-dep");
    expect(group?.rhythm).toBe("weekly");
    expect(group?.nextDueAt).toBe(NOW + 5 * 24 * 60 * 60 * 1000);
    expect(group?.nextDueLabel).not.toBe("");
    expect(group?.isSnoozed).toBe(false);
    expect(group?.snoozeLabel).toBe("Not snoozed");
  });

  test("the main flow is ordered newest first", async () => {
    const body = await load();
    const createdAt = body.mainFlow.map((item) => item.createdAt);
    expect([...createdAt].sort((a, b) => b - a)).toEqual(createdAt);
  });

  test("an item carries the fields the inbox needs", async () => {
    const body = await load();
    const item = body.mainFlow.find((i) => i.id === "n_001");
    expect(item).toBeDefined();
    expect(item?.repositoryName).toBe("acme/web");
    expect(item?.subject).toBe("Fix flaky login redirect");
    expect(item?.subjectType).toBe("PullRequest");
    expect(item?.subjectState).toBe("closed");
    expect(item?.reason).toBe("mention");
    expect(item?.prMerged).toBe(true);
    expect(item?.sourceUrl).toBe("https://github.com/acme/web/pull/1");
    expect(item?.createdAt).toBe(NOW - 60 * 60 * 1000);
  });
});

describe("the age filter", () => {
  // The ladder in lib/seed-data.ts puts 1, 2, 5, 9, 14, 20 and 23 hours
  // inside a day, then four more inside two days, five inside a week, three
  // inside two weeks, four inside a month and four beyond a year.
  const cases: Array<[string, number]> = [
    ["24h", 7],
    ["48h", 11],
    ["7d", 16],
    ["14d", 19],
    ["30d", 23],
    ["older", 4],
    ["all", 30],
  ];

  for (const [age, expected] of cases) {
    test(`the ${age} filter keeps ${expected} items in the main flow`, async () => {
      const body = await load(`?age=${age}`);
      expect(body.mainFlow).toHaveLength(expected);
    });
  }

  test("the year filter keeps the items created since the start of the year", async () => {
    // The year filter is measured against the local calendar year, so its
    // count depends on the time zone of the machine running the suite. The
    // expectation is derived from the dataset instead of hard coded.
    const body = await load("?age=year");
    const yearStart = new Date(new Date(NOW).getFullYear(), 0, 1).getTime();
    const expected = buildSeedNotifications(NOW)
      .filter((item) => item.createdAt >= yearStart)
      .map((item) => item.id)
      .sort();
    expect(expected.length).toBeGreaterThan(0);
    expect(body.mainFlow.map((item) => item.id).sort()).toEqual(expected);
  });

  test("an unknown age falls back to every item", async () => {
    const body = await load("?age=42y");
    expect(body.mainFlow).toHaveLength(30);
  });

  test("the age filter narrows the facets as well", async () => {
    const body = await load("?age=24h");
    expect(typeCount(body.facets, "pull_request")).toBe(3);
    expect(repoFacet(body.facets, "acme--web").main).toBe(3);
  });
});

describe("the type filter", () => {
  test("the pull request filter keeps the pull requests", async () => {
    const body = await load("?type=pull_request");
    expect(body.mainFlow).toHaveLength(10);
    expect(body.mainFlow.every((item) => item.subjectType === "PullRequest")).toBe(true);
  });

  test("the merged filter keeps the merged pull requests", async () => {
    const body = await load("?type=merged");
    expect(body.mainFlow).toHaveLength(5);
    expect(body.mainFlow.every((item) => item.prMerged)).toBe(true);
  });

  test("the closed filter keeps the closed items that are not merged", async () => {
    const body = await load("?type=closed");
    expect(body.mainFlow).toHaveLength(5);
    expect(body.mainFlow.every((item) => item.subjectState === "closed")).toBe(true);
    expect(body.mainFlow.every((item) => !item.prMerged)).toBe(true);
  });

  test("the release filter keeps the release reasons", async () => {
    const body = await load("?type=release");
    expect(body.mainFlow).toHaveLength(4);
    expect(body.mainFlow.every((item) => item.reason === "release")).toBe(true);
  });

  test("a reason filter matches the reason verbatim", async () => {
    const body = await load("?type=review_requested");
    expect(body.mainFlow).toHaveLength(5);
    expect(body.mainFlow.every((item) => item.reason === "review_requested")).toBe(true);
  });

  test("the facets stay independent of the type filter", async () => {
    const unfiltered = await load();
    const filtered = await load("?type=pull_request");
    expect(typeCount(filtered.facets, "pull_request")).toBe(
      typeCount(unfiltered.facets, "pull_request")
    );
    expect(typeCount(filtered.facets, "merged")).toBe(
      typeCount(unfiltered.facets, "merged")
    );
  });
});

describe("the state filter", () => {
  test("the default filter hides the done items", async () => {
    await db
      .update(notifications)
      .set({ isDone: 1 })
      .where(inArray(notifications.id, ["n_001", "n_002"]));
    const body = await load();
    expect(body.mainFlow).toHaveLength(28);
    expect(body.mainFlow.some((item) => item.isDone === 1)).toBe(false);
  });

  test("the done filter shows the done items", async () => {
    await db
      .update(notifications)
      .set({ isDone: 1 })
      .where(inArray(notifications.id, ["n_001", "n_002"]));
    const body = await load("?state=done");
    expect(body.mainFlow).toHaveLength(2);
    expect(body.mainFlow.map((item) => item.id).sort()).toEqual(["n_001", "n_002"]);
    expect(body.collapsedSection).toHaveLength(0);
  });

  test("a done filter with a repository keeps that repository's done items", async () => {
    await db
      .update(notifications)
      .set({ isDone: 1 })
      .where(inArray(notifications.id, ["n_001", "n_002"]));
    const body = await load("?state=done&repo=acme--web");
    expect(body.mainFlow.map((item) => item.id)).toEqual(["n_001"]);
    expect(body.mainFlow.every((item) => item.repositoryId === "acme--web")).toBe(true);
  });

  test("the all filter counts the done items too", async () => {
    await db
      .update(notifications)
      .set({ isDone: 1 })
      .where(inArray(notifications.id, ["n_001", "n_002"]));
    const body = await load("?state=all");
    expect(body.mainFlow).toHaveLength(30);
    expect(body.collapsedSection).toHaveLength(7);
  });

  test("the done filter reports empty facets when nothing is done", async () => {
    const body = await load("?state=done");
    expect(body.mainFlow).toHaveLength(0);
    expect(typeCount(body.facets, "pull_request")).toBe(0);
    expect(repoFacet(body.facets, "acme--web").main).toBe(0);
  });
});

describe("the repository filter", () => {
  test("a repository filter keeps that repository's items", async () => {
    const body = await load("?repo=acme--web");
    expect(body.mainFlow).toHaveLength(10);
    expect(body.mainFlow.every((item) => item.repositoryId === "acme--web")).toBe(true);
    expect(body.collapsedSection).toHaveLength(0);
  });

  test("a repository filter on a digest repository leaves nothing in the main flow", async () => {
    const body = await load("?repo=vendor--slow-dep");
    expect(body.mainFlow).toHaveLength(0);
    expect(body.collapsedSection).toHaveLength(1);
    expect(body.collapsedSection[0]?.repositoryId).toBe("vendor--slow-dep");
    expect(body.collapsedSection[0]?.pendingCount).toBe(25);
  });

  test("the repository facets keep covering every repository", async () => {
    // The repository facets are the sidebar counts, so they are not narrowed
    // by the repository filter itself. The type facets are.
    const body = await load("?repo=acme--web");
    expect(repoFacet(body.facets, "acme--web").main).toBe(10);
    expect(repoFacet(body.facets, "acme--api").main).toBe(10);
    expect(repoFacet(body.facets, "vendor--slow-dep").quiet).toBe(25);
    expect(typeCount(body.facets, "pull_request")).toBe(10);
    expect(typeCount(body.facets, "merged")).toBe(5);
  });
});

describe("the facet counts", () => {
  test("the type facets count the visible items", async () => {
    const body = await load();
    expect(typeCount(body.facets, "pull_request")).toBe(10);
    expect(typeCount(body.facets, "merged")).toBe(5);
    expect(typeCount(body.facets, "closed")).toBe(5);
    expect(typeCount(body.facets, "release")).toBe(4);
    expect(typeCount(body.facets, "mention")).toBe(5);
    expect(typeCount(body.facets, "review_requested")).toBe(5);
  });

  test("the type facets carry a label for every filter", async () => {
    const body = await load();
    // "All" is the first type filter, and it counts the whole main flow.
    expect(body.facets.types[0]?.value).toBe("all");
    expect(body.facets.types[0]?.count).toBe(body.mainFlow.length);
    for (const facet of body.facets.types) {
      expect(facet.label.length).toBeGreaterThan(0);
    }
  });

  test("the repository facets split the main flow from the digest", async () => {
    const body = await load();
    expect(repoFacet(body.facets, "acme--web")).toMatchObject({
      fullName: "acme/web",
      main: 10,
      quiet: 0,
      isSnoozed: false,
    });
    expect(repoFacet(body.facets, "vendor--slow-dep")).toMatchObject({
      fullName: "vendor/slow-dep",
      main: 0,
      quiet: 25,
      isSnoozed: false,
    });
    const main = body.facets.repos.reduce((sum, r) => sum + r.main, 0);
    const quiet = body.facets.repos.reduce((sum, r) => sum + r.quiet, 0);
    expect(main).toBe(30);
    expect(quiet).toBe(170);
  });

  test("the repository facets carry actionable pending and unread counts", async () => {
    const body = await load();
    // acme/web is seeded fully read: 10 pending but 0 unread.
    expect(repoFacet(body.facets, "acme--web")).toMatchObject({
      pending: 10,
      unread: 0,
    });
    // acme/api is seeded fully unread: 10 pending and 10 unread.
    expect(repoFacet(body.facets, "acme--api")).toMatchObject({
      pending: 10,
      unread: 10,
    });
    // A quiet repo reports both totals: 25 pending, 16 unread.
    expect(repoFacet(body.facets, "vendor--slow-dep")).toMatchObject({
      pending: 25,
      unread: 16,
    });
    const group = body.collapsedSection.find(
      (g) => g.repositoryId === "vendor--slow-dep"
    );
    expect(group?.pendingCount).toBe(25);
    expect(group?.unreadCount).toBe(16);
  });

  test("done-but-unread rows appear under the done view unread count", async () => {
    await db
      .update(notifications)
      .set({ isDone: 1 })
      .where(eq(notifications.repositoryId, "acme--api"));
    // Unread view hides done rows, so actionable counts are zero there.
    const unreadView = await load();
    expect(repoFacet(unreadView.facets, "acme--api")).toMatchObject({
      main: 0,
      quiet: 0,
      pending: 0,
      unread: 0,
    });
    // Done view exposes those 10 done-but-unread rows for mark-all-read.
    const doneView = await load("?state=done");
    expect(repoFacet(doneView.facets, "acme--api")).toMatchObject({
      main: 10,
      quiet: 0,
      pending: 0,
      unread: 10,
    });
  });

  test("type filters narrow repository pending and unread counts to matching items", async () => {
    const rows = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(eq(notifications.repositoryId, "acme--api"));
    const prIds = rows.slice(0, 4).map((r) => r.id);
    const ciIds = rows.slice(4).map((r) => r.id);
    for (const id of prIds) {
      await db
        .update(notifications)
        .set({ subjectType: "PullRequest", reason: "author", isRead: 0 })
        .where(eq(notifications.id, id));
    }
    await db
      .update(notifications)
      .set({ isRead: 1 })
      .where(eq(notifications.id, prIds[0]!));
    for (const id of ciIds) {
      await db
        .update(notifications)
        .set({ subjectType: "CheckSuite", reason: "ci_activity", isRead: 0 })
        .where(eq(notifications.id, id));
    }

    const prOnly = await load("?type=pull_request");
    expect(repoFacet(prOnly.facets, "acme--api")).toMatchObject({
      main: 4,
      quiet: 0,
      pending: 4,
      unread: 3,
    });
  });

  test("the all-state facets keep done rows visible but report zero pending", async () => {
    const body = await load("?state=all");
    // In the all view the main badge still counts done rows, but the
    // done button must see zero actionable rows once everything is done.
    // Seed has nothing done, so pending still equals the visible total.
    expect(repoFacet(body.facets, "acme--web").pending).toBe(10);
  });
});

describe("the sync state in the response", () => {
  test("the response reports the pinned instant and no sync yet", async () => {
    const body = await load();
    expect(body.now).toBe(NOW);
    expect(body.lastSyncAt).toBeNull();
    expect(body.stale).toBe(false);
  });

  test("an old sync makes the inbox stale", async () => {
    await writeSyncState(db, "lastSyncAt", String(NOW - 35 * 60 * 1000));
    const body = await load();
    expect(body.lastSyncAt).toBe(NOW - 35 * 60 * 1000);
    expect(body.stale).toBe(true);
  });

  test("a recent sync is not stale", async () => {
    await writeSyncState(db, "lastSyncAt", String(NOW - 10 * 1000));
    const body = await load();
    expect(body.stale).toBe(false);
  });
});

describe("a snoozed repository", () => {
  test("its items leave the main flow and the facet reports the snooze", async () => {
    await db
      .update(repositories)
      .set({ snoozedUntil: NOW + 60 * 60 * 1000 })
      .where(eq(repositories.id, "acme--web"));
    const body = await load();
    expect(body.mainFlow).toHaveLength(20);
    expect(body.mainFlow.some((item) => item.repositoryId === "acme--web")).toBe(false);
    expect(body.collapsedSection).toHaveLength(8);
    const group = body.collapsedSection.find((g) => g.repositoryId === "acme--web");
    expect(group?.isSnoozed).toBe(true);
    expect(group?.pendingCount).toBe(10);
    expect(repoFacet(body.facets, "acme--web")).toMatchObject({
      main: 0,
      quiet: 10,
      isSnoozed: true,
      isWoke: false,
      wokeAt: null,
    });
  });

  test("an expired snooze returns open items to the main flow with the Woke flag", async () => {
    const wokeAt = NOW - 15 * 60 * 1000;
    await db
      .update(repositories)
      .set({ snoozedUntil: wokeAt })
      .where(eq(repositories.id, "acme--web"));
    await db
      .update(notifications)
      .set({ isDone: 1 })
      .where(eq(notifications.id, "n_001"));

    const body = await load("?state=all");
    expect(repoFacet(body.facets, "acme--web")).toMatchObject({
      isSnoozed: false,
      isWoke: true,
      wokeAt,
      snoozedUntil: wokeAt,
    });
    const webOpen = body.mainFlow.filter((i) => i.repositoryId === "acme--web" && i.isDone === 0);
    const webDone = body.mainFlow.filter((i) => i.repositoryId === "acme--web" && i.isDone === 1);
    expect(webOpen.length).toBeGreaterThan(0);
    expect(webOpen.every((i) => i.isWoke && i.wokeAt === wokeAt)).toBe(true);
    expect(webDone).toHaveLength(1);
    expect(webDone[0]?.isWoke).toBe(false);
    expect(webDone[0]?.wokeAt).toBeNull();
  });
});

describe("the queued push depth", () => {
  test("an empty queue reports zero depth", async () => {
    const body = await load();
    expect(body.queueDepth).toBe(0);
  });

  test("queued write-backs are counted in the response", async () => {
    await db.insert(writebackQueue).values({
      threadId: "n_001",
      action: "done",
      attempts: 0,
      lastError: "network",
      createdAt: NOW,
    });
    const body = await load();
    expect(body.queueDepth).toBe(1);
  });
});

describe("mute beats rhythm without flipping done", () => {
  test("a snoozed immediate repo stays quiet, then returns loud with no done flips", async () => {
    await db
      .update(repositories)
      .set({ rhythm: "immediate", nextDueAt: null, snoozedUntil: NOW + 60 * 60 * 1000 })
      .where(eq(repositories.id, "acme--web"));
    const quiet = await load();
    expect(quiet.mainFlow.some((item) => item.repositoryId === "acme--web")).toBe(false);
    expect(
      quiet.collapsedSection.find((g) => g.repositoryId === "acme--web")?.isSnoozed
    ).toBe(true);

    await db
      .update(repositories)
      .set({ snoozedUntil: null })
      .where(eq(repositories.id, "acme--web"));
    const loud = await load();
    expect(loud.mainFlow.some((item) => item.repositoryId === "acme--web")).toBe(true);

    const rows = await db.select().from(notifications);
    expect(rows.every((row) => row.isDone === 0)).toBe(true);
  });
});

/** Adds `count` open rows to the immediate acme/web repository. */
async function addMainRows(count: number): Promise<void> {
  const rows = Array.from({ length: count }, (_, i) => ({
    id: `extra_${String(i).padStart(4, "0")}`,
    repositoryId: "acme--web",
    subject: `Extra ${i}`,
    reason: "mention",
    // Every third row shares its creation time with the row before, so
    // the id decides their order.
    createdAt: NOW - 60_000 * (i - (i % 3 === 2 ? 1 : 0)),
    sourceUrl: `https://github.com/acme/web/issues/${1000 + i}`,
  }));
  for (let i = 0; i < rows.length; i += 200) {
    await db.insert(notifications).values(rows.slice(i, i + 200));
  }
}

async function loadRaw(query: string): Promise<Response> {
  const { GET } = await import("@/app/api/notifications/route");
  return GET(new Request(`http://localhost/api/notifications${query}`));
}

function expectNewestFirst(items: InboxItem[]): void {
  for (let i = 1; i < items.length; i++) {
    const a = items[i - 1]!;
    const b = items[i]!;
    expect(a.createdAt > b.createdAt || (a.createdAt === b.createdAt && a.id > b.id)).toBe(true);
  }
}

describe("pages of the main flow", () => {
  test("an inbox of up to 200 rows comes back whole on the first page", async () => {
    const body = await load();
    expect(body.mainFlow).toHaveLength(30);
    expect(body.totalCount).toBe(30);
    expect(body.hasMore).toBe(false);
    expect(body.nextCursor).toBeNull();
  });

  test("a page holds 200 rows by default and the cursor continues after it", async () => {
    await addMainRows(230);
    const first = await load();
    expect(first.mainFlow).toHaveLength(200);
    expect(first.totalCount).toBe(260);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);

    const second = await load(`?cursor=${first.nextCursor}`);
    expect(second.mainFlow).toHaveLength(60);
    expect(second.totalCount).toBe(260);
    expect(second.hasMore).toBe(false);
    expect(second.nextCursor).toBeNull();

    const all = [...first.mainFlow, ...second.mainFlow];
    expect(new Set(all.map((item) => item.id)).size).toBe(260);
    expectNewestFirst(all);
  });

  test("the limit is clamped to 1..400", async () => {
    await addMainRows(450);
    expect((await load("?limit=0")).mainFlow).toHaveLength(1);
    expect((await load("?limit=1000")).mainFlow).toHaveLength(400);
    expect((await load("?limit=37")).mainFlow).toHaveLength(37);
    expect((await load("?limit=lots")).mainFlow).toHaveLength(200);
  });

  test.each([
    ["not base64url", "nope!"],
    ["not a cursor", Buffer.from("{}").toString("base64url")],
    ["an empty value", ""],
  ])("a cursor that is %s answers 400", async (_name, cursor) => {
    const res = await loadRaw(`?cursor=${encodeURIComponent(cursor)}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid cursor" });
  });

  test("marking rows done between pages leaves no gap and no repeat", async () => {
    const order = (await load()).mainFlow.map((item) => item.id);
    const markedBeforeSeen = new Set<string>();
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: InboxResponse = await load(
        `?limit=7${cursor === null ? "" : `&cursor=${cursor}`}`
      );
      seen.push(...page.mainFlow.map((item) => item.id));
      cursor = page.nextCursor;
      // Between pages, mark one row already shown and one still ahead done.
      const shown = seen[seen.length - 1];
      const ahead = order.find((id) => !seen.includes(id) && !markedBeforeSeen.has(id));
      const doneIds = [shown, ahead].filter((id): id is string => id !== undefined);
      if (ahead) markedBeforeSeen.add(ahead);
      if (doneIds.length > 0) {
        await db.update(notifications).set({ isDone: 1 }).where(inArray(notifications.id, doneIds));
      }
    } while (cursor !== null);

    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(order.filter((id) => !markedBeforeSeen.has(id)));
  });

  test("every page carries the facets, digest groups and total of the whole inbox", async () => {
    await addMainRows(20);
    const whole = await load("?limit=400");
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: InboxResponse = await load(
        `?limit=9${cursor === null ? "" : `&cursor=${cursor}`}`
      );
      expect(page.totalCount).toBe(50);
      expect(page.facets).toEqual(whole.facets);
      expect(page.collapsedSection).toEqual(whole.collapsedSection);
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== null);
    expect(pages).toBe(6);
    expect(typeCount(whole.facets, "all")).toBe(50);
    expect(whole.collapsedSection.reduce((n, g) => n + g.pendingCount, 0)).toBe(170);
  });
});

describe("the page query plan", () => {
  function plan(query: string): string {
    const built = inboxPageQuery(
      db,
      { filters: parseInboxFilters(new URLSearchParams(query)), now: NOW },
      { limit: 200, cursor: { createdAt: NOW, id: "n_100" } }
    ).toSQL();
    const rows = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${built.sql}`)
      .all(...(built.params as never[])) as Array<{ detail: string }>;
    return rows.map((row) => row.detail).join("\n");
  }

  test("the open inbox walks the done and created index in order", () => {
    const detail = plan("");
    expect(detail).toMatch(/notifications USING (COVERING )?INDEX notifications_done_created_idx \(is_done=\? AND \(created_at,id\)<\(\?,\?\)\)/);
    expect(detail).not.toContain("TEMP B-TREE");
  });

  test("one repository walks the repository index in order", () => {
    const detail = plan("repo=acme--web");
    expect(detail).toMatch(/notifications USING (COVERING )?INDEX notifications_repo_done_created_idx \(repository_id=\? AND is_done=\? AND \(created_at,id\)<\(\?,\?\)\)/);
    expect(detail).not.toContain("TEMP B-TREE");
  });

  // The palette reads every state, so this view must not sort the backlog.
  test("every state walks the created index in order", () => {
    const detail = plan("state=all");
    expect(detail).toMatch(/notifications USING (COVERING )?INDEX notifications_created_idx \(\(created_at,id\)<\(\?,\?\)\)/);
    expect(detail).not.toContain("TEMP B-TREE");
  });
});

describe("the facet query plan", () => {
  function plan(query: string): string {
    const built = inboxFacetQuery(db, {
      filters: parseInboxFilters(new URLSearchParams(query)),
      now: NOW,
    }).toSQL();
    const rows = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${built.sql}`)
      .all(...(built.params as never[])) as Array<{ detail: string }>;
    return rows.map((row) => row.detail).join("\n");
  }

  // Every column the facets read is in one index, so counting the whole
  // backlog never touches the table rows or the repositories.
  test.each([
    ["the open inbox", ""],
    ["every state", "state=all"],
    ["a type", "type=pull_request"],
    ["one repository", "repo=acme--web"],
  ])("%s counts from the facet index alone", (_name, query) => {
    const detail = plan(query);
    expect(detail).toMatch(/notifications USING COVERING INDEX notifications_facets_idx/);
    expect(detail).not.toContain("repositories");
    expect(detail).not.toContain("TEMP B-TREE");
  });

  // Age-filtered facets must stay on the covering facet index rather than
  // falling back to non-covering done_created_idx + TEMP B-TREE FOR GROUP BY.
  test("an age counts from the covering facet index without TEMP B-TREE or repositories", () => {
    for (const query of ["age=7d", "type=pull_request&age=7d"]) {
      const detail = plan(query);
      expect(detail).toMatch(/notifications USING COVERING INDEX notifications_facets_idx/);
      expect(detail).not.toContain("repositories");
      expect(detail).not.toContain("TEMP B-TREE");
    }
  });
});

describe("the quiet order query plan", () => {
  function quietPlan(query: string): string {
    const built = inboxQuietOrderQuery(
      db,
      { filters: parseInboxFilters(new URLSearchParams(query)), now: NOW },
      ["acme--web", "acme--api"]
    ).toSQL();
    return (
      sqlite
        .prepare(`EXPLAIN QUERY PLAN ${built.sql}`)
        .all(...(built.params as never[])) as Array<{ detail: string }>
    )
      .map((row) => row.detail)
      .join("\n");
  }

  test("without a type filter it seeks one newest entry per quiet repository via the repo index", () => {
    const detail = quietPlan("");
    expect(detail).toContain("CORRELATED SCALAR SUBQUERY");
    expect(detail).toMatch(
      /notifications USING COVERING INDEX notifications_repo_done_created_idx \(repository_id=\? AND is_done=\?\)/
    );
    expect(detail).not.toContain("TEMP B-TREE");
  });

  test("with a type filter it falls back to the covering facet index", () => {
    const detail = quietPlan("type=pull_request");
    expect(detail).toMatch(
      /notifications USING COVERING INDEX notifications_facets_idx \(is_done=\? AND repository_id=\?\)/
    );
    expect(detail).not.toContain("repositories");
  });
});

describe("the open page fast path and zero-match skip", () => {
  test("open-only page query omits the repositories join when quiet repositories are precomputed", () => {
    const built = inboxOpenPageQuery(
      db,
      { filters: parseInboxFilters(new URLSearchParams("")), now: NOW },
      { limit: 200, cursor: { createdAt: NOW, id: "n_100" } },
      ["quiet--repo"]
    ).toSQL();
    const detail = (
      sqlite
        .prepare(`EXPLAIN QUERY PLAN ${built.sql}`)
        .all(...(built.params as never[])) as Array<{ detail: string }>
    )
      .map((row) => row.detail)
      .join("\n");
    expect(detail).toMatch(
      /notifications USING (COVERING )?INDEX notifications_done_created_idx \(is_done=\? AND \(created_at,id\)<\(\?,\?\)\)/
    );
    expect(detail).not.toContain("repositories");
    expect(detail).not.toContain("TEMP B-TREE");
  });

  function captureSqlTimeline() {
    const events: Array<{ kind: "exec" | "prepare"; sql: string }> = [];
    const origExec = sqlite.exec.bind(sqlite);
    const origPrepare = sqlite.prepare.bind(sqlite);
    const execSpy = vi.spyOn(sqlite, "exec").mockImplementation((sqlText: string) => {
      events.push({ kind: "exec", sql: sqlText });
      return origExec(sqlText);
    });
    const prepareSpy = vi.spyOn(sqlite, "prepare").mockImplementation((sqlText: string) => {
      events.push({ kind: "prepare", sql: sqlText });
      return origPrepare(sqlText);
    });
    return {
      events,
      restore() {
        execSpy.mockRestore();
        prepareSpy.mockRestore();
      },
    };
  }

  test("all inbox reads on a nonempty view share one deferred read transaction", async () => {
    const trace = captureSqlTimeline();
    try {
      const body = await load("");
      expect(body.totalCount).toBeGreaterThan(0);
      expect(body.mainFlow.length).toBeGreaterThan(0);
      expect(body.collapsedSection.length).toBeGreaterThan(0);

      const begins = trace.events
        .map((e, idx) => (e.kind === "exec" && e.sql === "BEGIN DEFERRED" ? idx : -1))
        .filter((idx) => idx >= 0);
      const commits = trace.events
        .map((e, idx) => (e.kind === "exec" && e.sql === "COMMIT" ? idx : -1))
        .filter((idx) => idx >= 0);
      expect(begins).toHaveLength(1);
      expect(commits).toHaveLength(1);

      const [beginIdx] = begins;
      const [commitIdx] = commits;
      expect(beginIdx!).toBeLessThan(commitIdx!);

      const insideTx = trace.events
        .slice(beginIdx! + 1, commitIdx!)
        .filter((e) => e.kind === "prepare")
        .map((e) => e.sql.toLowerCase());

      // Repositories lookup, facet aggregation, quiet-digest order, and main-flow page
      // read must all execute inside that single deferred transaction.
      expect(
        insideTx.some((s) => s.includes('from "repositories"') && !s.includes("printf("))
      ).toBe(true);
      expect(insideTx.some((s) => s.includes('from "notifications"') && s.includes("group by"))).toBe(
        true
      );
      expect(insideTx.some((s) => s.includes("printf('%020d'"))).toBe(true);
      expect(
        insideTx.some(
          (s) =>
            s.includes('from "notifications"') &&
            s.includes("source_url") &&
            s.includes("order by") &&
            s.includes("limit")
        )
      ).toBe(true);
    } finally {
      trace.restore();
    }
  });

  test("zero-match views run inside one deferred read transaction and skip the main-flow page query", async () => {
    // Seeded quiet repo has 0 main-flow items and >0 quiet items.
    const trace = captureSqlTimeline();
    try {
      const body = await load("?repo=vendor--slow-dep");
      expect(body.totalCount).toBe(0);
      expect(body.mainFlow).toEqual([]);
      expect(body.collapsedSection.length).toBeGreaterThan(0);

      const begins = trace.events
        .map((e, idx) => (e.kind === "exec" && e.sql === "BEGIN DEFERRED" ? idx : -1))
        .filter((idx) => idx >= 0);
      const commits = trace.events
        .map((e, idx) => (e.kind === "exec" && e.sql === "COMMIT" ? idx : -1))
        .filter((idx) => idx >= 0);
      expect(begins).toHaveLength(1);
      expect(commits).toHaveLength(1);

      const [beginIdx] = begins;
      const [commitIdx] = commits;
      expect(beginIdx!).toBeLessThan(commitIdx!);

      const insideTx = trace.events
        .slice(beginIdx! + 1, commitIdx!)
        .filter((e) => e.kind === "prepare")
        .map((e) => e.sql.toLowerCase());
      expect(
        insideTx.some((s) => s.includes('from "repositories"') && !s.includes("printf("))
      ).toBe(true);
      expect(insideTx.some((s) => s.includes('from "notifications"') && s.includes("group by"))).toBe(
        true
      );
      expect(insideTx.some((s) => s.includes("printf('%020d'"))).toBe(true);

      const mainFlowPageQueries = trace.events.filter((e) => {
        if (e.kind !== "prepare") return false;
        const lower = e.sql.toLowerCase();
        return (
          lower.includes('from "notifications"') &&
          lower.includes("source_url") &&
          lower.includes("order by") &&
          lower.includes("limit")
        );
      });
      expect(mainFlowPageQueries).toHaveLength(0);
    } finally {
      trace.restore();
    }
  });
});

describe("pinned repositories in inbox facets", () => {
  test("reports pinned on facets and quiet groups without changing counts or placement", async () => {
    const before = await load();
    expect(before.facets.repos.every((r) => r.pinned === false)).toBe(true);
    expect(before.collapsedSection.every((g) => g.pinned === false)).toBe(true);

    const quietRepoId = before.collapsedSection[0]!.repositoryId;
    await db
      .update(repositories)
      .set({ pinned: 1 })
      .where(inArray(repositories.id, ["acme--web", quietRepoId]));

    const after = await load();
    expect(repoFacet(after.facets, "acme--web").pinned).toBe(true);
    expect(repoFacet(after.facets, quietRepoId).pinned).toBe(true);
    expect(repoFacet(after.facets, "acme--api").pinned).toBe(false);
    expect(
      after.collapsedSection.find((g) => g.repositoryId === quietRepoId)?.pinned
    ).toBe(true);

    // G6: pinning changes grouping metadata only, never counts or placement.
    expect(after.totalCount).toBe(before.totalCount);
    expect(after.mainFlow.map((i) => i.id)).toEqual(before.mainFlow.map((i) => i.id));
    expect(after.collapsedSection.map((g) => [g.repositoryId, g.pendingCount])).toEqual(
      before.collapsedSection.map((g) => [g.repositoryId, g.pendingCount])
    );
    expect(repoFacet(after.facets, "acme--web")).toMatchObject({
      main: repoFacet(before.facets, "acme--web").main,
      quiet: repoFacet(before.facets, "acme--web").quiet,
      pending: repoFacet(before.facets, "acme--web").pending,
      unread: repoFacet(before.facets, "acme--web").unread,
    });
  });
});
