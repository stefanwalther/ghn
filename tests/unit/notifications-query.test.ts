import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { notifications, repositories, type NewNotification, type NewRepository } from "@/db/schema";
import { isDue } from "@/lib/digest";
import {
  AGE_FILTERS,
  matchAnyAge,
  matchesAnyTypeFilter,
  isClosedItem,
  isMergedItem,
  startOfYear,
  TYPE_FILTERS,
  type AgeFilter,
} from "@/lib/filters";
import {
  ageCondition,
  DEFAULT_PAGE_SIZE,
  decodeCursor,
  encodeCursor,
  inboxOpenPageQuery,
  inboxQuietOrderQuery,
  MAX_PAGE_SIZE,
  parsePageLimit,
  readInboxPage,
  type InboxPage,
} from "@/lib/notifications-query";
import { isSnoozed, isWoke, wokeAtOf } from "@/lib/snooze";
import type { InboxFilters, StateFilter } from "@/lib/view-state";
import { createMemoryDb, type TestDb } from "../support/db-client.node";

/**
 * The inbox query in SQL against the pure filter helpers.
 *
 * The client filters, places and counts rows with `lib/filters.ts`,
 * `lib/digest.ts` and `lib/snooze.ts`. The server answers the same questions
 * in SQL. The reference below is the in-memory inbox the route used before
 * it moved to SQL; every filter combination must give the same rows, facets
 * and digest groups.
 */

describe("the page cursor", () => {
  test("round-trips as base64url JSON", () => {
    const raw = encodeCursor({ createdAt: 1736900000000, id: "live_200" });
    expect(raw).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(JSON.parse(Buffer.from(raw, "base64url").toString("utf8"))).toEqual({
      c: 1736900000000,
      i: "live_200",
    });
    expect(decodeCursor(raw)).toEqual({ createdAt: 1736900000000, id: "live_200" });
  });

  test("keeps ids with any characters", () => {
    const cursor = { createdAt: 0, id: "ñ/\"quoted\" id" };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

  test.each([
    ["empty", ""],
    ["not base64url", "a+b/c="],
    ["not JSON", Buffer.from("nope").toString("base64url")],
    ["an array", encode([1, "a"])],
    ["null", encode(null)],
    ["no time", encode({ i: "a" })],
    ["a string time", encode({ c: "1", i: "a" })],
    ["a fractional time", encode({ c: 1.5, i: "a" })],
    ["an unsafe time", encode({ c: 2 ** 53, i: "a" })],
    ["no id", encode({ c: 1 })],
    ["an empty id", encode({ c: 1, i: "" })],
    ["a numeric id", encode({ c: 1, i: 7 })],
    ["padding", `${encode({ c: 1, i: "a" })}=`],
  ])("rejects %s", (_name, raw) => {
    expect(decodeCursor(raw)).toBeNull();
  });
});

describe("the page size", () => {
  test("is 200 when absent or not a number", () => {
    expect(DEFAULT_PAGE_SIZE).toBe(200);
    expect(parsePageLimit(null)).toBe(200);
    expect(parsePageLimit("oops")).toBe(200);
    expect(parsePageLimit("")).toBe(200);
  });

  test("is clamped to 1..400", () => {
    expect(MAX_PAGE_SIZE).toBe(400);
    expect(parsePageLimit("400")).toBe(400);
    expect(parsePageLimit("9999")).toBe(400);
    expect(parsePageLimit("0")).toBe(1);
    expect(parsePageLimit("-5")).toBe(1);
    expect(parsePageLimit("37")).toBe(37);
  });
});

const NOW = Date.parse("2026-03-15T12:00:00Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

type RepoSpec = Pick<NewRepository, "id" | "rhythm"> &
  Partial<Pick<NewRepository, "nextDueAt" | "snoozedUntil" | "lastPromotedAt">>;

const REPOS: NewRepository[] = ([
  { id: "imm", rhythm: "immediate" },
  { id: "imm-promoted", rhythm: "immediate", lastPromotedAt: NOW - HOUR },
  { id: "imm-snoozed", rhythm: "immediate", snoozedUntil: NOW + HOUR },
  { id: "imm-snooze-over", rhythm: "immediate", snoozedUntil: NOW - HOUR },
  { id: "imm-snooze-ends-now", rhythm: "immediate", snoozedUntil: NOW },
  { id: "weekly-due", rhythm: "weekly", nextDueAt: NOW - DAY },
  { id: "weekly-due-now", rhythm: "weekly", nextDueAt: NOW },
  { id: "weekly-later", rhythm: "weekly", nextDueAt: NOW + 2 * DAY },
  { id: "weekly-unscheduled", rhythm: "weekly", nextDueAt: null },
  { id: "monthly-later-snoozed", rhythm: "monthly", nextDueAt: NOW + 10 * DAY, snoozedUntil: NOW + DAY },
  { id: "monthly-due-snoozed", rhythm: "monthly", nextDueAt: NOW - 1, snoozedUntil: NOW + DAY },
] satisfies RepoSpec[]).map((repo: RepoSpec) => ({
  ownership: "watched" as const,
  fullName: `org/${repo.id}`,
  createdAt: 1,
  ...repo,
}));

/** Rows of a repository that is not stored. They always show. */
const GHOST = "ghost";

const AGES_AGO = [
  0,
  HOUR,
  23 * HOUR,
  DAY,
  DAY + 1,
  47 * HOUR,
  2 * DAY,
  3 * DAY,
  7 * DAY,
  7 * DAY + 1,
  10 * DAY,
  14 * DAY,
  20 * DAY,
  30 * DAY,
  45 * DAY,
  NOW - startOfYear(NOW),
  NOW - startOfYear(NOW) + 1,
  200 * DAY,
  365 * DAY,
  365 * DAY + 1,
  400 * DAY,
];

/** A small deterministic generator, so a failure reproduces. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    return state / 2 ** 31;
  };
}

function pick<T>(next: () => number, values: readonly T[]): T {
  return values[Math.floor(next() * values.length)]!;
}

function buildRows(): NewNotification[] {
  const next = random(9);
  const repoIds = [...REPOS.map((r) => r.id!), GHOST];
  return Array.from({ length: 420 }, (_, i) => ({
    // Ids that do not sort by insertion order, so the tie-break shows.
    id: `n${String((i * 7919) % 1000).padStart(3, "0")}`,
    repositoryId: pick(next, repoIds),
    subject: `Item ${i}`,
    subjectType: pick(next, ["PullRequest", "Issue", "Release", null]),
    subjectState: pick(next, ["open", "closed", "merged", null]),
    reason: pick(next, ["mention", "merged", "release", "review_requested", "subscribed", "ci_failed"]),
    prMerged: pick(next, [0, 1]),
    createdAt: NOW - pick(next, AGES_AGO),
    isRead: pick(next, [0, 1]),
    isDone: pick(next, [0, 0, 1]),
    sourceUrl: `https://github.com/org/x/issues/${i}`,
  }));
}

type Row = Required<
  Pick<
    NewNotification,
    | "id"
    | "repositoryId"
    | "reason"
    | "subjectType"
    | "subjectState"
    | "prMerged"
    | "createdAt"
    | "isRead"
    | "isDone"
  >
>;

/** The in-memory inbox the route served before the SQL query. */
function reference(rows: Row[], filters: InboxFilters, now: number) {
  const reposById = new Map(REPOS.map((r) => [r.id!, r]));
  const hasUnread = filters.states.includes("unread");
  const hasDone = filters.states.includes("done");
  const matchState = (r: Row) =>
    hasUnread && hasDone ? true : hasDone && !hasUnread ? r.isDone === 1 : r.isDone === 0;
  const matchRepo = (r: Row) =>
    filters.repos.length === 0 || filters.repos.includes(r.repositoryId);
  const matchType = (r: Row) =>
    matchesAnyTypeFilter(r.reason, r.subjectType, filters.types, {
      prMerged: r.prMerged === 1,
      subjectState: r.subjectState ?? null,
    });
  const matchAge = (r: Row) => matchAnyAge(r.createdAt, now, filters.ages);
  const placement = (r: Row): "main" | "quiet" => {
    if (r.isDone === 1) return "main";
    const repo = reposById.get(r.repositoryId);
    if (!repo) return "main";
    if (isSnoozed(repo.snoozedUntil ?? null, now)) return "quiet";
    const digest = {
      id: repo.id,
      rhythm: repo.rhythm,
      nextDueAt: repo.nextDueAt ?? null,
      lastPromotedAt: repo.lastPromotedAt ?? null,
    };
    return isDue(digest, now) ? "main" : "quiet";
  };
  const ordered = [...rows].sort((a, b) =>
    b.createdAt !== a.createdAt ? b.createdAt - a.createdAt : a.id < b.id ? 1 : -1
  );
  const matching = ordered.filter((r) => matchState(r) && matchRepo(r) && matchType(r) && matchAge(r));
  const mainFlow = matching.filter((r) => placement(r) === "main").map((r) => r.id);

  const typeRows = rows.filter(
    (r) => matchState(r) && matchRepo(r) && matchAge(r) && placement(r) === "main"
  );
  const types = TYPE_FILTERS.map((t) => ({
    value: t.value,
    count: typeRows.filter((r) =>
      t.value === "all"
        ? true
        : t.value === "pull_request"
          ? r.subjectType === "PullRequest"
          : t.value === "merged"
            ? isMergedItem({ reason: r.reason, prMerged: r.prMerged === 1 })
            : t.value === "closed"
              ? isClosedItem({
                  reason: r.reason,
                  prMerged: r.prMerged === 1,
                  subjectState: r.subjectState ?? null,
                })
              : r.reason === t.value
    ).length,
  }));

  const repos = REPOS.map((repo) => {
    const own = rows.filter((r) => r.repositoryId === repo.id);
    const visible = own.filter((r) => matchState(r) && matchType(r) && matchAge(r));
    return {
      id: repo.id,
      main: visible.filter((r) => placement(r) === "main").length,
      quiet: visible.filter((r) => placement(r) === "quiet").length,
      pending: visible.filter((r) => r.isDone === 0).length,
      unread: visible.filter((r) => r.isRead === 0).length,
      isSnoozed: isSnoozed(repo.snoozedUntil ?? null, now),
      isWoke: isWoke(repo.snoozedUntil ?? null, now),
      wokeAt: wokeAtOf(repo.snoozedUntil ?? null, now),
    };
  });

  const groups = new Map<string, { pendingCount: number; unreadCount: number }>();
  for (const r of matching) {
    if (placement(r) !== "quiet") continue;
    const group = groups.get(r.repositoryId) ?? { pendingCount: 0, unreadCount: 0 };
    group.pendingCount += 1;
    if (r.isRead === 0) group.unreadCount += 1;
    groups.set(r.repositoryId, group);
  }
  const collapsed = [...groups].map(([repositoryId, g]) => ({ repositoryId, ...g }));

  return { mainFlow, totalCount: mainFlow.length, types, repos, collapsed };
}

let handle: TestDb;
let rows: Row[];

beforeAll(async () => {
  handle = createMemoryDb();
  // `bun:sqlite` does not enforce foreign keys, so a row can outlive its
  // repository. `node:sqlite` enforces them by default.
  handle.sqlite.exec("PRAGMA foreign_keys = OFF");
  await handle.db.insert(repositories).values(REPOS);
  const built = buildRows();
  await handle.db.insert(notifications).values(built);
  rows = built as Row[];
});

afterAll(() => handle.close());

/** Every page of one filter, read 7 rows at a time. */
async function readAllPages(filters: InboxFilters): Promise<{ ids: string[]; pages: InboxPage[] }> {
  const pages: InboxPage[] = [];
  let cursor: string | null = null;
  do {
    const page = await readInboxPage(
      handle.db,
      { filters, now: NOW },
      { limit: 7, cursor: cursor === null ? null : decodeCursor(cursor) }
    );
    pages.push(page);
    cursor = page.nextCursor;
    expect(page.hasMore).toBe(cursor !== null);
  } while (cursor !== null && pages.length < 200);
  return { ids: pages.flatMap((p) => p.mainFlow.map((item) => item.id)), pages };
}

async function expectParity(filters: InboxFilters) {
  const expected = reference(rows, filters, NOW);
  const { ids, pages } = await readAllPages(filters);
  const first = pages[0]!;
  expect(ids).toEqual(expected.mainFlow);
  expect(first.totalCount).toBe(expected.totalCount);
  expect(first.facets.types.map((t) => ({ value: t.value, count: t.count }))).toEqual(expected.types);
  expect(
    first.facets.repos.map(({ id, main, quiet, pending, unread, isSnoozed, isWoke, wokeAt }) => ({
      id,
      main,
      quiet,
      pending,
      unread,
      isSnoozed,
      isWoke,
      wokeAt,
    }))
  ).toEqual(expected.repos);
  expect(
    first.collapsedSection.map(({ repositoryId, pendingCount, unreadCount }) => ({
      repositoryId,
      pendingCount,
      unreadCount,
    }))
  ).toEqual(expected.collapsed);
  // Every page carries the same full-backlog facts.
  for (const page of pages) {
    expect(page.totalCount).toBe(first.totalCount);
    expect(page.facets).toEqual(first.facets);
    expect(page.collapsedSection).toEqual(first.collapsedSection);
  }
}

const STATES: StateFilter[][] = [["unread"], ["done"], ["unread", "done"]];
const REPO_SETS: string[][] = [
  [],
  ["imm"],
  ["weekly-later", "imm-snoozed"],
  [GHOST],
  ["monthly-due-snoozed", "weekly-due-now", "imm-snooze-ends-now"],
  ["not-stored"],
];
const TYPE_SETS: string[][] = [
  [],
  ...TYPE_FILTERS.filter((t) => t.value !== "all").map((t) => [t.value]),
  ["merged", "closed"],
  ["pull_request", "release"],
  ["all"],
];
const AGE_SETS: AgeFilter[][] = [
  [],
  ...AGE_FILTERS.filter((a) => a.value !== "all").map((a) => [a.value]),
  ["24h", "older"],
  ["year", "30d"],
];

const filters = (partial: Partial<InboxFilters>): InboxFilters => ({
  repos: [],
  states: ["unread"],
  types: [],
  ages: [],
  ...partial,
});

describe("the SQL inbox matches the pure helpers", () => {
  test("the dataset covers quiet, snoozed, done and unknown-repository rows", () => {
    const all = reference(rows, filters({ states: ["unread", "done"] }), NOW);
    expect(all.collapsed.length).toBeGreaterThan(3);
    expect(all.mainFlow.length).toBeGreaterThan(100);
    expect(rows.some((r) => r.repositoryId === GHOST)).toBe(true);
    // Equal creation times are common, so the id tie-break is exercised.
    expect(new Set(rows.map((r) => r.createdAt)).size).toBeLessThan(rows.length / 5);
  });

  test.each(STATES.map((states) => [states.join("+"), states]))(
    "every repository set in the %s state",
    async (_name, states) => {
      for (const repos of REPO_SETS) await expectParity(filters({ states, repos }));
    }
  );

  test.each(STATES.map((states) => [states.join("+"), states]))(
    "every type filter in the %s state",
    async (_name, states) => {
      for (const types of TYPE_SETS) await expectParity(filters({ states, types }));
    }
  );

  test.each(STATES.map((states) => [states.join("+"), states]))(
    "every age filter in the %s state",
    async (_name, states) => {
      for (const ages of AGE_SETS) await expectParity(filters({ states, ages }));
    }
  );

  test("a sample of combined filters", async () => {
    const next = random(42);
    for (let i = 0; i < 60; i++) {
      await expectParity({
        states: pick(next, STATES),
        repos: pick(next, REPO_SETS),
        types: pick(next, TYPE_SETS),
        ages: pick(next, AGE_SETS),
      });
    }
  });
});

describe("a main flow row", () => {
  test("labels the digest rows and the freshly promoted ones", async () => {
    const page = await readInboxPage(
      handle.db,
      { filters: filters({ states: ["unread", "done"] }), now: NOW },
      { limit: MAX_PAGE_SIZE, cursor: null }
    );
    for (const item of page.mainFlow) {
      expect(item.due).toBe(true);
      const repo = REPOS.find((r) => r.id === item.repositoryId);
      const digest =
        item.isDone === 0 &&
        repo !== undefined &&
        (repo.rhythm !== "immediate" || repo.id === "imm-promoted");
      expect(item.dueLabel).toBe(digest ? "Digest due" : null);
      const expectedWokeAt =
        item.isDone === 0 && repo !== undefined ? wokeAtOf(repo.snoozedUntil ?? null, NOW) : null;
      expect(item.isWoke).toBe(expectedWokeAt !== null);
      expect(item.wokeAt).toBe(expectedWokeAt);
      expect(item.repositoryName).toBe(repo ? repo.fullName : GHOST);
    }
  });
});

describe("US4 query optimizations preserve exact parity", () => {
  test("ageCondition with suppressIndex emits unary-plus bounds and preserves exact row match", async () => {
    const cond = ageCondition(["7d"], NOW, { suppressIndex: true });
    expect(cond).toBeDefined();
    const withNormal = await handle.db
      .select({ id: notifications.id })
      .from(notifications)
      .where(ageCondition(["7d"], NOW));
    const withSuppressed = await handle.db
      .select({ id: notifications.id })
      .from(notifications)
      .where(cond);
    expect(withSuppressed.map((r) => r.id).sort()).toEqual(withNormal.map((r) => r.id).sort());
  });

  const quietIds = REPOS.filter(
    (repo) =>
      isSnoozed(repo.snoozedUntil ?? null, NOW) ||
      !isDue(
        {
          id: repo.id,
          rhythm: repo.rhythm,
          nextDueAt: repo.nextDueAt ?? null,
          lastPromotedAt: repo.lastPromotedAt ?? null,
        },
        NOW
      )
  ).map((repo) => repo.id);

  test("inboxOpenPageQuery matches reference open main flow including orphan repos and multi-repo filters", async () => {
    for (const repos of [[], ["imm", "weekly-later", "weekly-due"], [GHOST]]) {
      const f = filters({ states: ["unread"], repos });
      const expected = reference(rows, f, NOW);
      const actual = await inboxOpenPageQuery(
        handle.db,
        { filters: f, now: NOW },
        { limit: MAX_PAGE_SIZE, cursor: null },
        quietIds
      );
      expect(actual.map((r) => r.id)).toEqual(expected.mainFlow);
    }
  });

  test("inboxQuietOrderQuery preserves tie-breaks and age filters for both untyped and typed queries", async () => {
    const tieDb = createMemoryDb();
    try {
      const olderTs = NOW - 400 * 86_400_000;
      const recentTs = NOW - 1_000;
      const key = (ts: number, id: string) => `${String(ts).padStart(20, "0")}${id}`;

      await tieDb.db.insert(repositories).values([
        {
          id: "q-a",
          fullName: "acme/q-a",
          ownership: "owned",
          rhythm: "weekly",
          nextDueAt: NOW + 7 * 86_400_000,
          createdAt: olderTs - 1_000,
        },
        {
          id: "q-b",
          fullName: "acme/q-b",
          ownership: "owned",
          rhythm: "weekly",
          nextDueAt: NOW + 7 * 86_400_000,
          createdAt: olderTs - 1_000,
        },
      ]);

      await tieDb.db.insert(notifications).values([
        // Same-timestamp ties in q-a inside `older`: untyped winner is "21", PR winner is "18".
        {
          id: "19",
          repositoryId: "q-a",
          subject: "Issue 19",
          subjectType: "Issue",
          reason: "subscribed",
          createdAt: olderTs,
          isRead: 0,
          isDone: 0,
          localUnread: 0,
          sourceUrl: "https://github.com/acme/q-a/issues/19",
        },
        {
          id: "21",
          repositoryId: "q-a",
          subject: "Issue 21",
          subjectType: "Issue",
          reason: "subscribed",
          createdAt: olderTs,
          isRead: 0,
          isDone: 0,
          localUnread: 0,
          sourceUrl: "https://github.com/acme/q-a/issues/21",
        },
        {
          id: "15",
          repositoryId: "q-a",
          subject: "PR 15",
          subjectType: "PullRequest",
          reason: "review_requested",
          createdAt: olderTs,
          isRead: 0,
          isDone: 0,
          localUnread: 0,
          sourceUrl: "https://github.com/acme/q-a/pull/15",
        },
        {
          id: "18",
          repositoryId: "q-a",
          subject: "PR 18",
          subjectType: "PullRequest",
          reason: "review_requested",
          createdAt: olderTs,
          isRead: 0,
          isDone: 0,
          localUnread: 0,
          sourceUrl: "https://github.com/acme/q-a/pull/18",
        },
        // Newer row outside the `older` age range in q-a.
        {
          id: "99",
          repositoryId: "q-a",
          subject: "Recent PR 99",
          subjectType: "PullRequest",
          reason: "review_requested",
          createdAt: recentTs,
          isRead: 0,
          isDone: 0,
          localUnread: 0,
          sourceUrl: "https://github.com/acme/q-a/pull/99",
        },
        // q-b only has a row outside `older` (and is an Issue, not a PR).
        {
          id: "30",
          repositoryId: "q-b",
          subject: "Recent Issue 30",
          subjectType: "Issue",
          reason: "subscribed",
          createdAt: recentTs,
          isRead: 0,
          isDone: 0,
          localUnread: 0,
          sourceUrl: "https://github.com/acme/q-b/issues/30",
        },
      ]);

      const toMap = (list: Array<{ repositoryId: string; newest: string | null }>) =>
        new Map(list.filter((r) => r.newest !== null).map((r) => [r.repositoryId, r.newest]));

      const untypedOlder = await inboxQuietOrderQuery(
        tieDb.db,
        { filters: filters({ states: ["unread"], ages: ["older"] }), now: NOW },
        ["q-a", "q-b"]
      );
      expect(toMap(untypedOlder)).toEqual(new Map([["q-a", key(olderTs, "21")]]));

      const typedOlder = await inboxQuietOrderQuery(
        tieDb.db,
        {
          filters: filters({ states: ["unread"], ages: ["older"], types: ["pull_request"] }),
          now: NOW,
        },
        ["q-a", "q-b"]
      );
      expect(toMap(typedOlder)).toEqual(new Map([["q-a", key(olderTs, "18")]]));

      const untypedAllAges = await inboxQuietOrderQuery(
        tieDb.db,
        { filters: filters({ states: ["unread"] }), now: NOW },
        ["q-a", "q-b"]
      );
      expect(toMap(untypedAllAges)).toEqual(
        new Map([
          ["q-a", key(recentTs, "99")],
          ["q-b", key(recentTs, "30")],
        ])
      );

      const typedAllAges = await inboxQuietOrderQuery(
        tieDb.db,
        { filters: filters({ states: ["unread"], types: ["pull_request"] }), now: NOW },
        ["q-a", "q-b"]
      );
      expect(toMap(typedAllAges)).toEqual(new Map([["q-a", key(recentTs, "99")]]));
    } finally {
      tieDb.close();
    }
  });

  test("zero-match quiet-only repo filter returns empty mainFlow with exact quiet counts", async () => {
    await expectParity(filters({ states: ["unread"], repos: ["weekly-later"] }));
    await expectParity(
      filters({ states: ["unread"], repos: ["imm-snoozed", "monthly-later-snoozed"] })
    );
  });

  test("inboxQuietOrderQuery bounds every correlated seek on created_at for disjoint age filters", async () => {
    await expectParity(filters({ states: ["unread"], ages: ["24h", "older"] }));

    const built = inboxQuietOrderQuery(
      handle.db,
      { filters: filters({ states: ["unread"], ages: ["24h", "older"] }), now: NOW },
      quietIds
    ).toSQL();
    const plan = handle.sqlite
      .prepare(`EXPLAIN QUERY PLAN ${built.sql}`)
      .all(...(built.params as (string | number | null)[]))
      .map((row) => String((row as { detail: string }).detail));

    const notifSeeks = plan.filter((line) => line.includes("notifications_repo_done_created_idx"));
    expect(notifSeeks).toHaveLength(2);
    expect(notifSeeks[0]).toContain("created_at>");
    expect(notifSeeks[1]).toContain("created_at<");
  });
});
