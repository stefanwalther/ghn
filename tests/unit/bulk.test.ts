import { describe, expect, test } from "vitest";
import {
  validateBulkInput,
  validateBulkRepoInput,
  validateBulkReposInput,
} from "@/lib/bulk";
import {
  hasRepoBulkAgeScope,
  matchesRepoDoneScope,
  sameRepoBulkScope,
} from "@/lib/repo-bulk-scope";
import type { InboxItem } from "@/components/inbox/notification-list";

describe("bulk validation", () => {
  test("rejects empty ids", () => {
    expect(validateBulkInput([], "done")).toEqual({ ok: false, status: 400 });
    expect(validateBulkInput([1, 2], "done")).toEqual({ ok: false, status: 400 });
  });

  test("rejects unknown action", () => {
    expect(validateBulkInput(["n_001"], "archive")).toEqual({ ok: false, status: 400 });
  });

  test("dedupes ids and accepts done", () => {
    expect(validateBulkInput(["n_001", "n_001", "n_002"], "done")).toEqual({
      ok: true,
      ids: ["n_001", "n_002"],
      action: "done",
    });
  });

  test("accepts unsubscribe and read", () => {
    expect(validateBulkInput(["n_005"], "unsubscribe")).toEqual({
      ok: true,
      ids: ["n_005"],
      action: "unsubscribe",
    });
    expect(validateBulkInput(["n_005"], "read")).toEqual({
      ok: true,
      ids: ["n_005"],
      action: "read",
    });
  });
  test("accepts unread for done-to-unread re-entry", () => {
    const result = validateBulkInput(["n_005"], "unread");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.action).toBe("unread");
  });
});

describe("bulk repo validation", () => {
  test("rejects empty repository ids and other actions", () => {
    expect(validateBulkRepoInput("", "done")).toEqual({ ok: false, status: 400 });
    expect(validateBulkRepoInput(null, "done")).toEqual({ ok: false, status: 400 });
    expect(validateBulkRepoInput("acme--web", "unsubscribe")).toEqual({
      ok: false,
      status: 400,
    });
    expect(validateBulkRepoInput("acme--web", "unread")).toEqual({
      ok: false,
      status: 400,
    });
  });

  test("accepts repo-wide done and read", () => {
    expect(validateBulkRepoInput("acme--web", "done")).toEqual({
      ok: true,
      repositoryId: "acme--web",
      action: "done",
    });
    expect(validateBulkRepoInput("acme--web", "read")).toEqual({
      ok: true,
      repositoryId: "acme--web",
      action: "read",
    });
  });

  test("accepts and normalizes optional filter scopes", () => {
    expect(
      validateBulkRepoInput("acme--web", "done", {
        states: ["unread", "unread"],
        types: ["pull_request", "all", "pull_request", " mention "],
        ages: ["24h", "7d", "24h"],
      })
    ).toEqual({
      ok: true,
      repositoryId: "acme--web",
      action: "done",
      states: ["unread"],
      types: ["pull_request", "mention"],
      ages: ["24h", "7d"],
    });
    expect(
      validateBulkRepoInput("acme--web", "read", {
        types: ["all"],
        ages: ["all"],
      })
    ).toEqual({
      ok: true,
      repositoryId: "acme--web",
      action: "read",
    });
    expect(
      validateBulkRepoInput("acme--web", "read", {
        types: [],
        ages: [],
      })
    ).toEqual({
      ok: true,
      repositoryId: "acme--web",
      action: "read",
    });
  });

  test("rejects malformed filter scopes", () => {
    expect(validateBulkRepoInput("acme--web", "done", { states: [] })).toEqual({
      ok: false,
      status: 400,
    });
    expect(validateBulkRepoInput("acme--web", "done", { states: ["bogus"] })).toEqual({
      ok: false,
      status: 400,
    });
    expect(validateBulkRepoInput("acme--web", "done", { states: "unread" })).toEqual({
      ok: false,
      status: 400,
    });
    expect(validateBulkRepoInput("acme--web", "done", { types: "pull_request" })).toEqual({
      ok: false,
      status: 400,
    });
    expect(validateBulkRepoInput("acme--web", "done", { types: [""] })).toEqual({
      ok: false,
      status: 400,
    });
    expect(validateBulkRepoInput("acme--web", "done", { ages: "24h" })).toEqual({
      ok: false,
      status: 400,
    });
    expect(validateBulkRepoInput("acme--web", "done", { ages: ["not-an-age"] })).toEqual({
      ok: false,
      status: 400,
    });
  });
});

describe("repo bulk scope matching", () => {
  const now = Date.parse("2026-01-15T12:00:00Z");
  const baseItem: InboxItem = {
    id: "n_1",
    repositoryId: "acme--web",
    repositoryName: "acme/web",
    subject: "Fix login",
    subjectType: "PullRequest",
    subjectState: "open",
    reason: "mention",
    prMerged: false,
    createdAt: Date.parse("2026-01-15T10:00:00Z"),
    isRead: 0,
    isDone: 0,
    sourceUrl: "https://github.com/acme/web/pull/1",
    due: true,
    dueLabel: null,
  };

  test("sameRepoBulkScope normalizes all-states, ordering, and 'all' sentinels", () => {
    expect(
      sameRepoBulkScope(
        { states: ["unread", "done"], types: ["mention", "pull_request"], ages: ["24h"] },
        { states: [], types: ["pull_request", "mention", "all"], ages: ["24h", "all"] }
      )
    ).toBe(true);
    expect(
      sameRepoBulkScope(
        { states: ["unread"], types: ["mention"], ages: [] },
        { states: ["unread"], types: [], ages: [] }
      )
    ).toBe(false);
    expect(
      sameRepoBulkScope(
        { states: ["unread"], types: [], ages: ["24h"] },
        { states: ["unread"], types: [], ages: ["7d"] }
      )
    ).toBe(false);
    expect(
      sameRepoBulkScope(
        { states: ["unread"], types: [], ages: [] },
        { states: ["unread", "done"], types: [], ages: [] }
      )
    ).toBe(false);
  });

  test("matchesRepoDoneScope filters by isDone, state, type, and age", () => {
    expect(
      matchesRepoDoneScope(baseItem, { states: ["unread"], types: ["mention"], ages: ["24h"] }, now)
    ).toBe(true);
    expect(
      matchesRepoDoneScope({ ...baseItem, isDone: 1 }, { states: ["unread", "done"], types: [], ages: [] }, now)
    ).toBe(false);
    expect(
      matchesRepoDoneScope(baseItem, { states: ["done"], types: [], ages: [] }, now)
    ).toBe(false);
    expect(
      matchesRepoDoneScope(baseItem, { states: ["unread"], types: ["ci_activity"], ages: [] }, now)
    ).toBe(false);
    expect(
      matchesRepoDoneScope(
        { ...baseItem, createdAt: Date.parse("2025-12-01T00:00:00Z") },
        { states: ["unread"], types: ["mention"], ages: ["24h"] },
        now
      )
    ).toBe(false);
  });

  test("hasRepoBulkAgeScope detects concrete age buckets and ignores 'all'", () => {
    expect(hasRepoBulkAgeScope({ states: ["unread"], types: [], ages: [] })).toBe(false);
    expect(hasRepoBulkAgeScope({ states: ["unread"], types: [], ages: ["all"] })).toBe(false);
    expect(hasRepoBulkAgeScope({ states: ["unread"], types: [], ages: ["24h"] })).toBe(true);
    expect(hasRepoBulkAgeScope({ states: ["unread"], types: [], ages: ["all", "7d"] })).toBe(true);
  });
});

describe("multi-repository validation", () => {
  test("dedupes the repositories and keeps their order", () => {
    expect(validateBulkReposInput(["acme--web", "acme--api", "acme--web"], "done")).toEqual({
      ok: true,
      repositoryIds: ["acme--web", "acme--api"],
      action: "done",
    });
    expect(validateBulkReposInput(["acme--web"], "read")).toEqual({
      ok: true,
      repositoryIds: ["acme--web"],
      action: "read",
    });
  });

  test("drops empty and non-string entries", () => {
    expect(validateBulkReposInput(["", "acme--web", 7, null], "done")).toEqual({
      ok: true,
      repositoryIds: ["acme--web"],
      action: "done",
    });
  });

  test("refuses an empty list, a non-list and actions other than done and read", () => {
    expect(validateBulkReposInput([], "done")).toEqual({ ok: false, status: 400 });
    expect(validateBulkReposInput(["", 3], "done")).toEqual({ ok: false, status: 400 });
    expect(validateBulkReposInput("acme--web", "done")).toEqual({ ok: false, status: 400 });
    expect(validateBulkReposInput(["acme--web"], "unsubscribe")).toEqual({
      ok: false,
      status: 400,
    });
    expect(validateBulkReposInput(["acme--web"], "unread")).toEqual({ ok: false, status: 400 });
  });

  test("carries the same state, type and age scope as a single repository", () => {
    expect(
      validateBulkReposInput(["acme--web", "acme--api"], "done", {
        states: ["unread"],
        types: ["all", "pull_request"],
        ages: ["7d"],
      })
    ).toEqual({
      ok: true,
      repositoryIds: ["acme--web", "acme--api"],
      action: "done",
      states: ["unread"],
      types: ["pull_request"],
      ages: ["7d"],
    });
    expect(validateBulkReposInput(["acme--web"], "read", { ages: ["all"] })).toEqual({
      ok: true,
      repositoryIds: ["acme--web"],
      action: "read",
    });
    expect(validateBulkReposInput(["acme--web"], "done", { states: ["open"] })).toEqual({
      ok: false,
      status: 400,
    });
    expect(validateBulkReposInput(["acme--web"], "done", { types: "pull_request" })).toEqual({
      ok: false,
      status: 400,
    });
  });
});
