import { describe, expect, test, vi } from "vitest";
import { createMemoryDb } from "../support/db-client.node";
import * as schema from "@/db/schema";
import {
  applyRemoteDone,
  backfillDueDates,
  migrateSeedToLive,
  pruneEmptyRepositories,
  readSyncStates,
  reapplyPendingReads,
  upsertThreads,
  writeSyncStates,
} from "@/lib/sync";
import type { GhThread } from "@/lib/github";

function thread(overrides: Partial<GhThread> = {}): GhThread {
  return {
    id: "t1",
    unread: true,
    reason: "subscribed",
    updatedAt: 1792000000000,
    subjectTitle: "Fix flaky login redirect",
    subjectType: "PullRequest",
    subjectApiUrl: "https://api.github.com/repos/acme/web/pulls/12",
    repoFullName: "acme/web",
    repoOwnerLogin: "acme",
    repoHtmlUrl: "https://github.com/acme/web",
    threadUrl: "https://api.github.com/notifications/threads/t1",
    ...overrides,
  };
}

const resolve = async () => ({
  ok: true, url: "https://github.com/acme/web/pull/12", state: "open", merged: false,
});

describe("the due date backfill", () => {
  // A repository that already has a due date is left alone, and a
  // repository that is promoted immediately never needs one.
  test("a repository that already has a due date is left alone", async () => {
    const db = createMemoryDb().db;
    await db.insert(schema.repositories).values([
      {
        id: "acme--web",
        fullName: "acme/web",
        ownership: "owned",
        rhythm: "immediate",
        lastPromotedAt: null,
        nextDueAt: null,
        unreachable: 0,
        createdAt: 1000,
      },
      {
        id: "vendor--slow-dep",
        fullName: "vendor/slow-dep",
        ownership: "watched",
        rhythm: "weekly",
        lastPromotedAt: null,
        nextDueAt: 1793000000000,
        unreachable: 0,
        createdAt: 1000,
      },
    ]);

    const result = await backfillDueDates(db, 1792000001000);
    expect(result.backfilled).toBe(0);

    const repos = await db.select().from(schema.repositories);
    expect(repos.find((r) => r.id === "vendor--slow-dep")?.nextDueAt).toBe(1793000000000);
    expect(repos.find((r) => r.id === "acme--web")?.nextDueAt).toBeNull();
  });
});

describe("the seed migration", () => {
  // A database that holds no seed rows has nothing to migrate.
  test("a database without seed rows has nothing to migrate", async () => {
    const db = createMemoryDb().db;
    await upsertThreads(db, [thread({ id: "9001" })], null, 1792000001000, resolve);

    const result = await migrateSeedToLive(db);
    expect(result.deletedSeed).toBe(0);
    expect(await db.select().from(schema.notifications)).toHaveLength(1);
  });
});

describe("the empty repository prune", () => {
  // A repository that still holds notifications is kept.
  test("a repository that still holds notifications is kept", async () => {
    const db = createMemoryDb().db;
    await upsertThreads(db, [thread({ id: "9002" })], null, 1792000001000, resolve);

    const result = await pruneEmptyRepositories(db);
    expect(result.pruned).toBe(0);
    expect(await db.select().from(schema.repositories)).toHaveLength(1);
  });

  test("prunes only empty repositories in one SQL statement without full-table JS scans", async () => {
    const { db, sqlite } = createMemoryDb();
    await upsertThreads(db, [thread({ id: "9002" })], null, 1792000001000, resolve);
    await db.insert(schema.repositories).values([
      {
        id: "empty--one",
        fullName: "empty/one",
        ownership: "watched",
        rhythm: "weekly",
        lastPromotedAt: null,
        nextDueAt: null,
        unreachable: 0,
        createdAt: 1000,
      },
      {
        id: "empty--two",
        fullName: "empty/two",
        ownership: "watched",
        rhythm: "weekly",
        lastPromotedAt: null,
        nextDueAt: null,
        unreachable: 0,
        createdAt: 1000,
      },
    ]);

    const statements: string[] = [];
    const origPrepare = sqlite.prepare.bind(sqlite);
    const spy = vi.spyOn(sqlite, "prepare").mockImplementation((text: string) => {
      statements.push(text);
      return origPrepare(text);
    });
    try {
      const result = await pruneEmptyRepositories(db);
      expect(result.pruned).toBe(2);
    } finally {
      spy.mockRestore();
    }

    expect(statements).toHaveLength(1);
    expect(statements[0]!.toLowerCase()).toContain("not exists");
    expect((await db.select().from(schema.repositories)).map((r) => r.id)).toEqual(["acme--web"]);
  });
});

describe("batched sync_state helpers and SQL-side maintenance", () => {
  test("readSyncStates and writeSyncStates batch multiple keys in single queries and one transaction", async () => {
    const { db, sqlite } = createMemoryDb();

    expect((await readSyncStates(db, [])).size).toBe(0);
    await writeSyncStates(db, []);

    const execCalls: string[] = [];
    const prepareCalls: string[] = [];
    const origExec = sqlite.exec.bind(sqlite);
    const origPrepare = sqlite.prepare.bind(sqlite);
    const execSpy = vi.spyOn(sqlite, "exec").mockImplementation((text: string) => {
      execCalls.push(text);
      return origExec(text);
    });
    const prepareSpy = vi.spyOn(sqlite, "prepare").mockImplementation((text: string) => {
      prepareCalls.push(text);
      return origPrepare(text);
    });
    try {
      await writeSyncStates(db, [
        ["pollIntervalSecs", "60"],
        ["lastModified", "Wed, 15 Jan 2026 12:00:00 GMT"],
        ["viewerLogin", "octocat"],
      ]);
      const beginCount = execCalls.filter((s) => /^BEGIN/i.test(s)).length;
      expect(beginCount).toBe(1);

      prepareCalls.length = 0;
      const map = await readSyncStates(db, [
        "pollIntervalSecs",
        "lastModified",
        "viewerLogin",
        "missingKey",
      ]);
      expect(prepareCalls).toHaveLength(1);
      expect(map.get("pollIntervalSecs")).toBe("60");
      expect(map.get("lastModified")).toBe("Wed, 15 Jan 2026 12:00:00 GMT");
      expect(map.get("viewerLogin")).toBe("octocat");
      expect(map.has("missingKey")).toBe(false);

      // Upsert existing keys cleanly.
      await writeSyncStates(db, [["pollIntervalSecs", "120"]]);
      const updated = await readSyncStates(db, ["pollIntervalSecs"]);
      expect(updated.get("pollIntervalSecs")).toBe("120");
    } finally {
      execSpy.mockRestore();
      prepareSpy.mockRestore();
    }
  });

  test("migrateSeedToLive deletes only n_* seed rows via one SQL GLOB delete", async () => {
    const { db, sqlite } = createMemoryDb();
    await upsertThreads(db, [thread({ id: "9001" })], null, 1792000001000, resolve);
    await db.insert(schema.notifications).values([
      {
        id: "n_001",
        repositoryId: "acme--web",
        subject: "Seed 1",
        reason: "mention",
        createdAt: 1000,
        isRead: 0,
        isDone: 0,
        localUnread: 0,
        prMerged: 0,
        sourceUrl: "https://github.com/acme/web/issues/1",
      },
      {
        id: "n_002",
        repositoryId: "acme--web",
        subject: "Seed 2",
        reason: "mention",
        createdAt: 1001,
        isRead: 0,
        isDone: 0,
        localUnread: 0,
        prMerged: 0,
        sourceUrl: "https://github.com/acme/web/issues/2",
      },
    ]);

    const statements: string[] = [];
    const origPrepare = sqlite.prepare.bind(sqlite);
    const spy = vi.spyOn(sqlite, "prepare").mockImplementation((text: string) => {
      statements.push(text);
      return origPrepare(text);
    });
    try {
      const result = await migrateSeedToLive(db);
      expect(result.deletedSeed).toBe(2);
    } finally {
      spy.mockRestore();
    }

    expect(statements).toHaveLength(1);
    expect(statements[0]!.toLowerCase()).toContain("glob");
    expect((await db.select().from(schema.notifications)).map((r) => r.id)).toEqual(["9001"]);
  });

  test("backfillDueDates queries only missing digest due dates and commits in one transaction", async () => {
    const { db, sqlite } = createMemoryDb();
    await db.insert(schema.repositories).values([
      {
        id: "imm--a",
        fullName: "imm/a",
        ownership: "owned",
        rhythm: "immediate",
        lastPromotedAt: null,
        nextDueAt: null,
        unreachable: 0,
        createdAt: 1000,
      },
      {
        id: "weekly--set",
        fullName: "weekly/set",
        ownership: "watched",
        rhythm: "weekly",
        lastPromotedAt: null,
        nextDueAt: 1793000000000,
        unreachable: 0,
        createdAt: 1000,
      },
      {
        id: "weekly--null",
        fullName: "weekly/null",
        ownership: "watched",
        rhythm: "weekly",
        lastPromotedAt: null,
        nextDueAt: null,
        unreachable: 0,
        createdAt: 1000,
      },
      {
        id: "monthly--null",
        fullName: "monthly/null",
        ownership: "watched",
        rhythm: "monthly",
        lastPromotedAt: null,
        nextDueAt: null,
        unreachable: 0,
        createdAt: 1000,
      },
    ]);

    const execCalls: string[] = [];
    const prepareCalls: string[] = [];
    const origExec = sqlite.exec.bind(sqlite);
    const origPrepare = sqlite.prepare.bind(sqlite);
    const execSpy = vi.spyOn(sqlite, "exec").mockImplementation((text: string) => {
      execCalls.push(text);
      return origExec(text);
    });
    const prepareSpy = vi.spyOn(sqlite, "prepare").mockImplementation((text: string) => {
      prepareCalls.push(text);
      return origPrepare(text);
    });
    try {
      const result = await backfillDueDates(db, 1792000001000);
      expect(result.backfilled).toBe(2);
      expect(execCalls.filter((s) => /^BEGIN/i.test(s))).toHaveLength(1);
      expect(prepareCalls[0]!.toLowerCase()).toContain("next_due_at");

      // Second call is a zero-write no-op.
      execCalls.length = 0;
      const second = await backfillDueDates(db, 1792000002000);
      expect(second.backfilled).toBe(0);
      expect(execCalls.filter((s) => /^BEGIN/i.test(s))).toHaveLength(0);
    } finally {
      execSpy.mockRestore();
      prepareSpy.mockRestore();
    }
  });

  test("applyRemoteDone skips localUnread=1 rows and chunks >250 missing IDs inside one transaction", async () => {
    const { db, sqlite } = createMemoryDb();
    await db.insert(schema.repositories).values({
      id: "acme--web",
      fullName: "acme/web",
      ownership: "owned",
      rhythm: "immediate",
      lastPromotedAt: null,
      nextDueAt: null,
      unreachable: 0,
      createdAt: 1000,
    });
    const rows = [
      ...Array.from({ length: 260 }, (_, i) => ({
        id: `live_${String(i).padStart(3, "0")}`,
        repositoryId: "acme--web",
        subject: `Missing ${i}`,
        reason: "mention",
        createdAt: 1000 + i,
        isRead: 0,
        isDone: 0,
        localUnread: 0,
        prMerged: 0,
        sourceUrl: "https://github.com/acme/web/issues/1",
      })),
      {
        id: "local_unread_row",
        repositoryId: "acme--web",
        subject: "Keep local unread",
        reason: "mention",
        createdAt: 2000,
        isRead: 0,
        isDone: 0,
        localUnread: 1,
        prMerged: 0,
        sourceUrl: "https://github.com/acme/web/issues/2",
      },
      {
        id: "seen_row",
        repositoryId: "acme--web",
        subject: "Still seen",
        reason: "mention",
        createdAt: 2001,
        isRead: 0,
        isDone: 0,
        localUnread: 0,
        prMerged: 0,
        sourceUrl: "https://github.com/acme/web/issues/3",
      },
      {
        id: "queued_row",
        repositoryId: "acme--web",
        subject: "Queued writeback",
        reason: "mention",
        createdAt: 2002,
        isRead: 0,
        isDone: 0,
        localUnread: 0,
        prMerged: 0,
        sourceUrl: "https://github.com/acme/web/issues/4",
      },
      {
        id: "n_seed",
        repositoryId: "acme--web",
        subject: "Seed row",
        reason: "mention",
        createdAt: 2003,
        isRead: 0,
        isDone: 0,
        localUnread: 0,
        prMerged: 0,
        sourceUrl: "https://github.com/acme/web/issues/5",
      },
    ];
    await db.insert(schema.notifications).values(rows);

    const execCalls: string[] = [];
    const updateCalls: string[] = [];
    const origExec = sqlite.exec.bind(sqlite);
    const origPrepare = sqlite.prepare.bind(sqlite);
    const execSpy = vi.spyOn(sqlite, "exec").mockImplementation((text: string) => {
      execCalls.push(text);
      return origExec(text);
    });
    const prepareSpy = vi.spyOn(sqlite, "prepare").mockImplementation((text: string) => {
      if (/^\s*update\s+"notifications"/i.test(text)) updateCalls.push(text);
      return origPrepare(text);
    });
    try {
      const result = await applyRemoteDone(db, new Set(["seen_row"]), new Set(["queued_row"]));
      expect(result.markedDone).toBe(260);
      expect(execCalls.filter((s) => /^BEGIN/i.test(s))).toHaveLength(1);
      expect(updateCalls).toHaveLength(2);
    } finally {
      execSpy.mockRestore();
      prepareSpy.mockRestore();
    }

    const remainingOpen = (await db.select().from(schema.notifications))
      .filter((r) => r.isDone === 0)
      .map((r) => r.id)
      .sort();
    expect(remainingOpen).toEqual(["local_unread_row", "n_seed", "queued_row", "seen_row"]);
  });

  test("reapplyPendingReads ignores done/unsubscribe rows and chunks >250 read IDs inside one transaction", async () => {
    const { db, sqlite } = createMemoryDb();
    await db.insert(schema.repositories).values({
      id: "acme--web",
      fullName: "acme/web",
      ownership: "owned",
      rhythm: "immediate",
      lastPromotedAt: null,
      nextDueAt: null,
      unreachable: 0,
      createdAt: 1000,
    });
    await db.insert(schema.notifications).values([
      ...Array.from({ length: 260 }, (_, i) => ({
        id: `read_${String(i).padStart(3, "0")}`,
        repositoryId: "acme--web",
        subject: `Read ${i}`,
        reason: "mention",
        createdAt: 1000 + i,
        isRead: 0,
        isDone: 0,
        localUnread: 0,
        prMerged: 0,
        sourceUrl: "https://github.com/acme/web/issues/1",
      })),
      {
        id: "done_queued",
        repositoryId: "acme--web",
        subject: "Done queued",
        reason: "mention",
        createdAt: 2000,
        isRead: 0,
        isDone: 0,
        localUnread: 0,
        prMerged: 0,
        sourceUrl: "https://github.com/acme/web/issues/2",
      },
      {
        id: "local_unread_read",
        repositoryId: "acme--web",
        subject: "Local unread",
        reason: "mention",
        createdAt: 2001,
        isRead: 0,
        isDone: 0,
        localUnread: 1,
        prMerged: 0,
        sourceUrl: "https://github.com/acme/web/issues/3",
      },
    ]);
    await db.insert(schema.writebackQueue).values([
      ...Array.from({ length: 260 }, (_, i) => ({
        threadId: `read_${String(i).padStart(3, "0")}`,
        action: "read" as const,
        attempts: 0,
        createdAt: 1000 + i,
      })),
      { threadId: "done_queued", action: "done" as const, attempts: 0, createdAt: 2000 },
      { threadId: "local_unread_read", action: "read" as const, attempts: 0, createdAt: 2001 },
    ]);

    const execCalls: string[] = [];
    const selectCalls: string[] = [];
    const updateCalls: string[] = [];
    const origExec = sqlite.exec.bind(sqlite);
    const origPrepare = sqlite.prepare.bind(sqlite);
    const execSpy = vi.spyOn(sqlite, "exec").mockImplementation((text: string) => {
      execCalls.push(text);
      return origExec(text);
    });
    const prepareSpy = vi.spyOn(sqlite, "prepare").mockImplementation((text: string) => {
      if (/from\s+"writeback_queue"/i.test(text)) selectCalls.push(text);
      if (/^\s*update\s+"notifications"/i.test(text)) updateCalls.push(text);
      return origPrepare(text);
    });
    try {
      const result = await reapplyPendingReads(db);
      expect(result.restored).toBe(261);
      expect(selectCalls).toHaveLength(1);
      expect(selectCalls[0]!.toLowerCase()).toContain("where");
      expect(execCalls.filter((s) => /^BEGIN/i.test(s))).toHaveLength(1);
      expect(updateCalls).toHaveLength(2);
    } finally {
      execSpy.mockRestore();
      prepareSpy.mockRestore();
    }

    const rows = await db.select().from(schema.notifications);
    expect(rows.find((r) => r.id === "done_queued")?.isRead).toBe(0);
    expect(rows.find((r) => r.id === "local_unread_read")?.isRead).toBe(0);
    expect(rows.filter((r) => r.id.startsWith("read_") && r.isRead === 1)).toHaveLength(260);
  });
});
