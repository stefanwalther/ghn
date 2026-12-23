import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { notifications, repositories, type NewNotification, type NewRepository } from "@/db/schema";
import { validateSweepInput } from "@/lib/bulk";
import {
  isResolvedItem,
  isResolvedTrayActive,
  resolvedCategoryOf,
  type ResolvedCategory,
} from "@/lib/filters";
import { nextRepoToReview } from "@/lib/inbox-state";
import {
  applyBulkToCache,
  applyRepoDoneToCache,
  applySweepToCache,
  bucketOfKey,
} from "@/lib/notifications-cache";
import {
  inboxFacetQuery,
  parseBucket,
  readInboxPage,
  sweepIdsQuery,
} from "@/lib/notifications-query";
import type { NotificationsResponse } from "@/lib/queries";
import { queryKeys } from "@/lib/query-keys";
import type { InboxFilters } from "@/lib/view-state";
import { createMemoryDb, type TestDb } from "../support/db-client.node";

const NOW = Date.parse("2026-03-15T12:00:00Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const baseFilters = (partial: Partial<InboxFilters> = {}): InboxFilters => ({
  repos: [],
  states: ["unread"],
  types: [],
  ages: [],
  ...partial,
});

describe("resolved receipt classification", () => {
  test("classifies release, merged, closed, and open items into mutually exclusive buckets", () => {
    // Release heuristics (reason, subjectType, leading version tag, release-please title)
    expect(
      resolvedCategoryOf({ reason: "release", subject: "Something shipped", subjectType: "Issue" })
    ).toBe("release");
    expect(
      resolvedCategoryOf({ reason: "subscribed", subject: "Announcement", subjectType: "Release" })
    ).toBe("release");
    expect(
      resolvedCategoryOf({ reason: "subscribed", subject: "  V10.1 shipped", subjectType: null })
    ).toBe("release");
    expect(
      resolvedCategoryOf({
        reason: "author",
        subject: "chore(main): release ghn 0.19.0",
        subjectType: "PullRequest",
        prMerged: true,
        subjectState: "closed",
      })
    ).toBe("release");

    // Non-release version mentions stay actionable
    expect(
      resolvedCategoryOf({
        reason: "mention",
        subject: "Backport v2.4.0 to main",
        subjectType: "PullRequest",
        subjectState: "open",
      })
    ).toBeNull();
    expect(
      resolvedCategoryOf({
        reason: "mention",
        subject: "v1foo.2 weird branch",
        subjectType: "Issue",
        subjectState: "open",
      })
    ).toBeNull();

    // Merged takes precedence over closed
    expect(
      resolvedCategoryOf({
        reason: "subscribed",
        subject: "Fix login",
        subjectType: "PullRequest",
        prMerged: true,
        subjectState: "closed",
      })
    ).toBe("merged");
    expect(
      resolvedCategoryOf({
        reason: "merged",
        subject: "Fix login",
        subjectType: "Issue",
        subjectState: "open",
      })
    ).toBe("merged");

    // Closed non-merged
    expect(
      resolvedCategoryOf({
        reason: "mention",
        subject: "Duplicate issue",
        subjectType: "Issue",
        prMerged: false,
        subjectState: "closed",
      })
    ).toBe("closed");

    // Open and null-state stay actionable
    expect(
      resolvedCategoryOf({
        reason: "review_requested",
        subject: "Add retry",
        subjectType: "PullRequest",
        prMerged: false,
        subjectState: "open",
      })
    ).toBeNull();
    expect(
      resolvedCategoryOf({
        reason: "ci_failed",
        subject: "CI workflow failed",
        subjectType: null,
        prMerged: false,
        subjectState: null,
      })
    ).toBeNull();
    expect(isResolvedItem({ reason: "mention", subject: "Hello", subjectState: null })).toBe(false);
    expect(isResolvedItem({ reason: "release", subject: "v1.0.0" })).toBe(true);
  });

  test("activates the resolved tray only for unread views without resolved type filters", () => {
    expect(isResolvedTrayActive(baseFilters())).toBe(true);
    expect(isResolvedTrayActive(baseFilters({ repos: ["acme--web"] }))).toBe(true);
    expect(isResolvedTrayActive(baseFilters({ types: ["pull_request"] }))).toBe(true);
    expect(isResolvedTrayActive(baseFilters({ types: ["mention", "ci_failed"] }))).toBe(true);

    // Explicitly filtering a resolved category dissolves the tray
    expect(isResolvedTrayActive(baseFilters({ types: ["release"] }))).toBe(false);
    expect(isResolvedTrayActive(baseFilters({ types: ["merged"] }))).toBe(false);
    expect(isResolvedTrayActive(baseFilters({ types: ["closed"] }))).toBe(false);
    expect(isResolvedTrayActive(baseFilters({ types: ["mention", "merged"] }))).toBe(false);

    // Done and All states dissolve the tray
    expect(isResolvedTrayActive(baseFilters({ states: ["done"] }))).toBe(false);
    expect(isResolvedTrayActive(baseFilters({ states: ["unread", "done"] }))).toBe(false);
  });

  test("parseBucket accepts actionable, resolved, and defaults everything else to all", () => {
    expect(parseBucket("actionable")).toBe("actionable");
    expect(parseBucket("resolved")).toBe("resolved");
    expect(parseBucket("all")).toBe("all");
    expect(parseBucket(null)).toBe("all");
    expect(parseBucket("invalid")).toBe("all");
  });
});

describe("SQL resolved parity, covering index, and sweep query", () => {
  const REPOS: NewRepository[] = [
    { id: "repo-a", fullName: "acme/a", ownership: "owned", rhythm: "immediate", createdAt: 1 },
    { id: "repo-b", fullName: "acme/b", ownership: "owned", rhythm: "immediate", createdAt: 1 },
    {
      id: "repo-quiet",
      fullName: "acme/quiet",
      ownership: "watched",
      rhythm: "weekly",
      nextDueAt: NOW + 3 * DAY,
      createdAt: 1,
    },
  ];

  const ITEMS: NewNotification[] = [
    // repo-a: 2 actionable + 4 resolved (2 release, 1 merged, 1 closed)
    {
      id: "a_open_pr",
      repositoryId: "repo-a",
      subject: "Backport v2.4.0 to main",
      subjectType: "PullRequest",
      subjectState: "open",
      reason: "review_requested",
      prMerged: 0,
      createdAt: NOW - HOUR,
      isRead: 0,
      isDone: 0,
      sourceUrl: "https://github.com/stefanwalther/ghn/pull/1",
    },
    {
      id: "a_null_state",
      repositoryId: "repo-a",
      subject: "v1foo.2 CI failed",
      subjectType: "CheckSuite",
      subjectState: null,
      reason: "ci_failed",
      prMerged: 0,
      createdAt: NOW - 2 * HOUR,
      isRead: 0,
      isDone: 0,
      sourceUrl: "https://github.com/stefanwalther/ghn/actions/1",
    },
    {
      id: "a_rel_tag",
      repositoryId: "repo-a",
      subject: "  V2.10.0 released",
      subjectType: "Issue",
      subjectState: "open",
      reason: "subscribed",
      prMerged: 0,
      createdAt: NOW - 3 * HOUR,
      isRead: 0,
      isDone: 0,
      sourceUrl: "https://github.com/stefanwalther/ghn/releases/tag/v2.10.0",
    },
    {
      id: "a_rel_please",
      repositoryId: "repo-a",
      subject: "chore(main): release a 2.10.0",
      subjectType: "PullRequest",
      subjectState: "closed",
      reason: "author",
      prMerged: 1,
      createdAt: NOW - 4 * HOUR,
      isRead: 0,
      isDone: 0,
      sourceUrl: "https://github.com/stefanwalther/ghn/pull/2",
    },
    {
      id: "a_merged",
      repositoryId: "repo-a",
      subject: "Bump deps",
      subjectType: "PullRequest",
      subjectState: "closed",
      reason: "subscribed",
      prMerged: 1,
      createdAt: NOW - 5 * HOUR,
      isRead: 0,
      isDone: 0,
      sourceUrl: "https://github.com/stefanwalther/ghn/pull/3",
    },
    {
      id: "a_closed",
      repositoryId: "repo-a",
      subject: "Stale RFC",
      subjectType: "Issue",
      subjectState: "closed",
      reason: "mention",
      prMerged: 0,
      createdAt: NOW - 6 * HOUR,
      isRead: 0,
      isDone: 0,
      sourceUrl: "https://github.com/stefanwalther/ghn/issues/4",
    },
    // repo-b: 0 actionable + 2 resolved (1 release via subjectType, 1 closed)
    {
      id: "b_rel_type",
      repositoryId: "repo-b",
      subject: "Spring release notes",
      subjectType: "Release",
      subjectState: null,
      reason: "subscribed",
      prMerged: 0,
      createdAt: NOW - 10 * DAY,
      isRead: 0,
      isDone: 0,
      sourceUrl: "https://github.com/stefanwalther/ghn/releases/1",
    },
    {
      id: "b_closed",
      repositoryId: "repo-b",
      subject: "Won't fix",
      subjectType: "Issue",
      subjectState: "closed",
      reason: "comment",
      prMerged: 0,
      createdAt: NOW - 11 * DAY,
      isRead: 0,
      isDone: 0,
      sourceUrl: "https://github.com/stefanwalther/ghn/issues/5",
    },
    // repo-quiet: quiet resolved item must NOT appear in main resolvedSummary or sweep
    {
      id: "q_merged",
      repositoryId: "repo-quiet",
      subject: "Quiet merged PR",
      subjectType: "PullRequest",
      subjectState: "closed",
      reason: "merged",
      prMerged: 1,
      createdAt: NOW - HOUR,
      isRead: 0,
      isDone: 0,
      sourceUrl: "https://github.com/stefanwalther/ghn/pull/6",
    },
    // already done item must NOT appear
    {
      id: "a_done_merged",
      repositoryId: "repo-a",
      subject: "Already done PR",
      subjectType: "PullRequest",
      subjectState: "closed",
      reason: "merged",
      prMerged: 1,
      createdAt: NOW - HOUR,
      isRead: 1,
      isDone: 1,
      sourceUrl: "https://github.com/stefanwalther/ghn/pull/9",
    },
  ];

  let handle: TestDb;

  beforeAll(async () => {
    handle = createMemoryDb();
    await handle.db.insert(repositories).values(REPOS);
    await handle.db.insert(notifications).values(ITEMS);
  });

  afterAll(() => handle.close());

  test("SQL actionable + resolved buckets partition the main flow identically to JS resolvedCategoryOf", async () => {
    const allPage = await readInboxPage(
      handle.db,
      { filters: baseFilters(), now: NOW },
      { limit: 200, cursor: null }
    );
    const actionablePage = await readInboxPage(
      handle.db,
      { filters: baseFilters(), now: NOW, bucket: "actionable" },
      { limit: 200, cursor: null }
    );
    const resolvedPage = await readInboxPage(
      handle.db,
      { filters: baseFilters(), now: NOW, bucket: "resolved" },
      { limit: 200, cursor: null }
    );

    const jsActionable = allPage.mainFlow
      .filter((i) => resolvedCategoryOf(i) === null)
      .map((i) => i.id);
    const jsResolved = allPage.mainFlow
      .filter((i) => resolvedCategoryOf(i) !== null)
      .map((i) => i.id);

    expect(actionablePage.mainFlow.map((i) => i.id)).toEqual(jsActionable);
    expect(actionablePage.mainFlow.map((i) => i.id)).toEqual(["a_open_pr", "a_null_state"]);
    expect(actionablePage.totalCount).toBe(2);

    expect(resolvedPage.mainFlow.map((i) => i.id)).toEqual(jsResolved);
    expect(resolvedPage.mainFlow.map((i) => i.id)).toEqual([
      "a_rel_tag",
      "a_rel_please",
      "a_merged",
      "a_closed",
      "b_rel_type",
      "b_closed",
    ]);
    expect(resolvedPage.totalCount).toBe(6);

    expect(actionablePage.resolvedSummary).toEqual({
      total: 6,
      release: 3,
      merged: 1,
      closed: 2,
    });
    expect(allPage.resolvedSummary).toEqual(actionablePage.resolvedSummary);

    const repoA = actionablePage.facets.repos.find((r) => r.id === "repo-a");
    const repoB = actionablePage.facets.repos.find((r) => r.id === "repo-b");
    const repoQuiet = actionablePage.facets.repos.find((r) => r.id === "repo-quiet");
    expect(repoA).toMatchObject({ main: 6, resolved: 4 });
    expect(repoB).toMatchObject({ main: 2, resolved: 2 });
    expect(repoQuiet).toMatchObject({ main: 0, quiet: 1, resolved: 0 });
  });

  test("resolvedSummary and facets respect repository and age filters", async () => {
    const page = await readInboxPage(
      handle.db,
      { filters: baseFilters({ repos: ["repo-a"], ages: ["24h"] }), now: NOW, bucket: "actionable" },
      { limit: 200, cursor: null }
    );
    expect(page.totalCount).toBe(2);
    expect(page.resolvedSummary).toEqual({ total: 4, release: 2, merged: 1, closed: 1 });
  });

  test("inboxFacetQuery keeps using the covering notifications_facets_idx without TEMP B-TREE", () => {
    const built = inboxFacetQuery(handle.db, { filters: baseFilters(), now: NOW }).toSQL();
    const plan = handle.sqlite
      .prepare(`EXPLAIN QUERY PLAN ${built.sql}`)
      .all(...(built.params as (string | number | null)[]))
      .map((r) => String((r as { detail: string }).detail))
      .join("\n");
    expect(plan).toMatch(/notifications USING COVERING INDEX notifications_facets_idx/);
    expect(plan).not.toContain("repositories");
    expect(plan).not.toContain("TEMP B-TREE");
  });

  test("sweepIdsQuery selects only main-flow open items in chosen categories and honors excludeIds", async () => {
    const allMainResolved = await sweepIdsQuery(handle.db, {
      categories: ["release", "merged", "closed"],
      repos: [],
      types: [],
      ages: [],
      excludeIds: [],
      now: NOW,
    });
    // Quiet item q_merged and already-done a_done_merged are excluded.
    expect(allMainResolved.map((r) => r.id).sort()).toEqual([
      "a_closed",
      "a_merged",
      "a_rel_please",
      "a_rel_tag",
      "b_closed",
      "b_rel_type",
    ]);

    const onlyReleasesInA = await sweepIdsQuery(handle.db, {
      categories: ["release"] as ResolvedCategory[],
      repos: ["repo-a"],
      types: [],
      ages: [],
      excludeIds: ["a_rel_tag"],
      now: NOW,
    });
    expect(onlyReleasesInA.map((r) => r.id)).toEqual(["a_rel_please"]);

    const recentMergedAndClosed = await sweepIdsQuery(handle.db, {
      categories: ["merged", "closed"],
      repos: [],
      types: [],
      ages: ["24h"],
      excludeIds: [],
      now: NOW,
    });
    expect(recentMergedAndClosed.map((r) => r.id).sort()).toEqual(["a_closed", "a_merged"]);
  });
});

describe("validateSweepInput", () => {
  test("accepts valid sweep payloads and deduplicates categories and filters", () => {
    expect(
      validateSweepInput({
        sweep: true,
        categories: ["release", "merged", "release"],
        repos: ["acme--web", "acme--web"],
        types: ["pull_request"],
        ages: ["7d"],
        excludeIds: ["n_1", "n_1"],
        delayMs: 5000,
      })
    ).toEqual({
      ok: true,
      categories: ["release", "merged"],
      repos: ["acme--web"],
      types: ["pull_request"],
      ages: ["7d"],
      excludeIds: ["n_1"],
      delayMs: 5000,
    });
  });

  test("rejects missing, empty, or invalid sweep fields", () => {
    expect(validateSweepInput({ sweep: true, categories: [] })).toMatchObject({ ok: false });
    expect(validateSweepInput({ sweep: true, categories: ["bogus"] })).toMatchObject({ ok: false });
    expect(validateSweepInput({ sweep: true, categories: ["release"], repos: [123] })).toMatchObject({
      ok: false,
    });
    expect(validateSweepInput({ sweep: true, categories: ["release"], types: [null] })).toMatchObject({
      ok: false,
    });
    expect(validateSweepInput({ sweep: true, categories: ["release"], ages: ["99d"] })).toMatchObject({
      ok: false,
    });
    expect(
      validateSweepInput({ sweep: true, categories: ["release"], excludeIds: [""] })
    ).toMatchObject({ ok: false });
    expect(
      validateSweepInput({ sweep: true, categories: ["release"], delayMs: -1 })
    ).toMatchObject({ ok: false });
  });
});

describe("nextRepoToReview", () => {
  const repos = [
    { id: "r1", main: 5, quiet: 0, resolved: 5, isSnoozed: false }, // fyi-only
    { id: "r2", main: 4, quiet: 0, resolved: 1, isSnoozed: false }, // 3 actionable
    { id: "r3", main: 3, quiet: 0, resolved: 0, isSnoozed: true }, // snoozed
    { id: "r4", main: 2, quiet: 0, resolved: 0, isSnoozed: false }, // 2 actionable
  ];

  test("prefers non-snoozed actionable repos and wraps forward and backward", () => {
    expect(nextRepoToReview(repos, null, 1)).toBe("r2");
    expect(nextRepoToReview(repos, null, -1)).toBe("r4");
    expect(nextRepoToReview(repos, "r1", 1)).toBe("r2");
    expect(nextRepoToReview(repos, "r2", 1)).toBe("r4");
    expect(nextRepoToReview(repos, "r4", 1)).toBe("r2");
    expect(nextRepoToReview(repos, "r4", -1)).toBe("r2");
    expect(nextRepoToReview(repos, "unknown", 1)).toBe("r2");
  });

  test("falls back to non-snoozed FYI-only repos when no repo has actionable items", () => {
    const fyiOnly = [
      { id: "r1", main: 3, quiet: 0, resolved: 3, isSnoozed: false },
      { id: "r2", main: 2, quiet: 0, resolved: 2, isSnoozed: false },
    ];
    expect(nextRepoToReview(fyiOnly, "r1", 1)).toBe("r2");
    expect(nextRepoToReview([{ id: "r1", main: 0, quiet: 0, resolved: 0 }], "r1", 1)).toBeNull();
  });

  test("steps across all non-snoozed non-empty repos when preferActionable is false", () => {
    expect(nextRepoToReview(repos, null, 1, { preferActionable: false })).toBe("r1");
    expect(nextRepoToReview(repos, "r1", 1, { preferActionable: false })).toBe("r2");
    expect(nextRepoToReview(repos, "r4", 1, { preferActionable: false })).toBe("r1");
    expect(nextRepoToReview(repos, "r1", -1, { preferActionable: false })).toBe("r4");
  });
});

describe("notifications cache bucket and sweep helpers", () => {
  const mkPage = (): NotificationsResponse => ({
    mainFlow: [
      {
        id: "rel_1",
        repositoryId: "repo-a",
        repositoryName: "acme/a",
        subject: "v1.2.0",
        subjectType: "Release",
        subjectState: null,
        reason: "release",
        prMerged: false,
        createdAt: NOW - HOUR,
        isRead: 0,
        isDone: 0,
        sourceUrl: "https://github.com/stefanwalther/ghn/releases/tag/v1.2.0",
        due: true,
        dueLabel: null,
      },
      {
        id: "mrg_1",
        repositoryId: "repo-a",
        repositoryName: "acme/a",
        subject: "Fix bug",
        subjectType: "PullRequest",
        subjectState: "closed",
        reason: "subscribed",
        prMerged: true,
        createdAt: NOW - 2 * HOUR,
        isRead: 0,
        isDone: 0,
        sourceUrl: "https://github.com/stefanwalther/ghn/pull/1",
        due: true,
        dueLabel: null,
      },
      {
        id: "act_1",
        repositoryId: "repo-a",
        repositoryName: "acme/a",
        subject: "Review me",
        subjectType: "PullRequest",
        subjectState: "open",
        reason: "review_requested",
        prMerged: false,
        createdAt: NOW - 3 * HOUR,
        isRead: 0,
        isDone: 0,
        sourceUrl: "https://github.com/stefanwalther/ghn/pull/2",
        due: true,
        dueLabel: null,
      },
    ],
    collapsedSection: [],
    facets: {
      types: [
        { value: "all", label: "All", count: 3 },
        { value: "release", label: "Release", count: 1 },
        { value: "merged", label: "Merged", count: 1 },
      ],
      repos: [
        {
          id: "repo-a",
          fullName: "acme/a",
          main: 3,
          quiet: 0,
          resolved: 2,
          pending: 3,
          unread: 3,
          isSnoozed: false,
        },
      ],
    },
    resolvedSummary: { release: 1, merged: 1, closed: 0, total: 2 },
    lastSyncAt: null,
    stale: false,
    queueDepth: 0,
    totalCount: 3,
    hasMore: false,
    nextCursor: null,
  });

  test("bucketOfKey reads bucket from 7-element query keys and defaults to all", () => {
    expect(bucketOfKey(queryKeys.notifications(baseFilters()))).toBe("all");
    expect(bucketOfKey(queryKeys.notifications(baseFilters(), null, "actionable"))).toBe("actionable");
    expect(bucketOfKey(queryKeys.notifications(baseFilters(), null, "resolved"))).toBe("resolved");
  });

  test("applySweepToCache updates resolvedSummary, repo resolved count, and resolved bucket rows", () => {
    const view = baseFilters();
    const resolvedBucket = applySweepToCache(mkPage(), view, "resolved", {
      categories: ["release", "merged"],
      repos: [],
      types: [],
      ages: [],
      excludeIds: ["mrg_1"],
    }) as NotificationsResponse;
    // Excluded item remains in resolved bucket and keeps merged count at 1.
    expect(resolvedBucket.mainFlow.map((i) => i.id)).toEqual(["mrg_1", "act_1"]);
    expect(resolvedBucket.resolvedSummary).toEqual({
      release: 0,
      merged: 1,
      closed: 0,
      total: 1,
    });
    expect(resolvedBucket.facets.repos[0]).toMatchObject({ main: 2, resolved: 1 });

    // Full sweep with no exclusions zeroes the swept categories in actionable bucket.
    const actionableBucket = applySweepToCache(mkPage(), view, "actionable", {
      categories: ["release", "merged"],
      repos: [],
      types: [],
      ages: [],
      excludeIds: [],
    }) as NotificationsResponse;
    expect(actionableBucket.resolvedSummary).toEqual({
      release: 0,
      merged: 0,
      closed: 0,
      total: 0,
    });
    expect(actionableBucket.facets.repos[0]).toMatchObject({ main: 1, resolved: 0 });

    // Actionable bucket does not carry resolved rows in mainFlow; excludedByCategory
    // keeps excluded items in resolvedSummary so the tray does not vanish optimistically.
    const actionableOnlyPage: NotificationsResponse = {
      ...mkPage(),
      mainFlow: mkPage().mainFlow.filter((i) => i.id === "act_1"),
      resolvedSummary: { release: 2, merged: 1, closed: 0, total: 3 },
      totalCount: 1,
    };
    const actionableWithExclusion = applySweepToCache(actionableOnlyPage, view, "actionable", {
      categories: ["release", "merged", "closed"],
      repos: [],
      types: [],
      ages: [],
      excludeIds: ["rel_1"],
      excludedByCategory: { release: 1, merged: 0, closed: 0 },
    }) as NotificationsResponse;
    expect(actionableWithExclusion.resolvedSummary).toEqual({
      release: 1,
      merged: 0,
      closed: 0,
      total: 1,
    });
  });

  test("applyBulkToCache and applyRepoDoneToCache decrement resolvedSummary and repo.resolved", () => {
    const view = baseFilters();
    const afterBulk = applyBulkToCache(mkPage(), view, ["rel_1"], "done") as NotificationsResponse;
    expect(afterBulk.resolvedSummary).toEqual({ release: 0, merged: 1, closed: 0, total: 1 });
    expect(afterBulk.facets.repos[0]).toMatchObject({ main: 2, resolved: 1 });

    const afterRepoDone = applyRepoDoneToCache(mkPage(), view, ["repo-a"], {
      states: ["unread"],
      types: [],
      ages: [],
    }) as NotificationsResponse;
    expect(afterRepoDone.resolvedSummary).toEqual({ release: 0, merged: 0, closed: 0, total: 0 });
    expect(afterRepoDone.facets.repos[0]).toMatchObject({ main: 0, resolved: 0 });
  });
});
