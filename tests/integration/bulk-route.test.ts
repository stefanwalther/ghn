import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { db, sqlite } from "../support/db-client.node";
import { seedTestDataset } from "../support/fixtures";
import { startGitHubStandIn, type StandIn } from "../support/github-stand-in";
import { withEnv } from "../support/test-env";
import { mutedSubjects, notifications, repositories, writebackQueue } from "@/db/schema";
import { backgroundDrainsSettled } from "@/lib/background-drain";
import { actionableIdsQuery } from "@/lib/notifications-query";

vi.mock("@/db/client", async () => {
  const mod = await import("../support/db-client.node");
  return { db: mod.db, sqlite: mod.sqlite };
});

/**
 * `POST /api/notifications/bulk`.
 *
 * The bulk handler is the one place where a local change and a remote change
 * have to agree. Every action commits locally in one transaction together
 * with the queued write-backs, answers at once, and pushes to GitHub in the
 * background. A push that fails stays queued for the next sync instead of
 * being lost.
 */

const NOW = Date.parse("2026-01-15T12:00:00Z");
const TOKEN = "test-token";

let standIn: StandIn;
let restoreEnv: (() => void) | null = null;

async function bulk(
  payload: unknown
): Promise<{ status: number; body: Record<string, unknown> }> {
  const { POST } = await import("@/app/api/notifications/bulk/route");
  const res = await POST(
    new Request("http://localhost/api/notifications/bulk", {
      method: "POST",
      body: JSON.stringify(payload),
    })
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function row(id: string) {
  const rows = await db.select().from(notifications).where(eq(notifications.id, id));
  return rows[0];
}

async function queueRows() {
  return db.select().from(writebackQueue);
}

/** Bulk inserts extra notifications for batch-size checks. */
async function insertRows(prefix: string, count: number, repositoryId = "acme--web") {
  const ids = Array.from({ length: count }, (_, i) => `${prefix}_${String(i + 1).padStart(3, "0")}`);
  await db.insert(notifications).values(
    ids.map((id) => ({
      id,
      repositoryId,
      subject: `Item ${id}`,
      reason: "mention",
      createdAt: NOW,
      sourceUrl: "https://github.com/acme/web/issues/1",
    }))
  );
  return ids;
}

function noToken() {
  restoreEnv?.();
  restoreEnv = withEnv({ GHN_TOKEN: "", GHN_API_BASE: standIn.url, GHN_NOW: String(NOW) });
}

beforeAll(async () => {
  standIn = await startGitHubStandIn({ token: TOKEN });
});

afterAll(async () => {
  await standIn.close();
});

beforeEach(async () => {
  standIn.reset();
  restoreEnv = withEnv({
    GHN_TOKEN: TOKEN,
    GHN_API_BASE: standIn.url,
    GHN_NOW: String(NOW),
  });
  await db.delete(writebackQueue);
  await db.delete(mutedSubjects);
  await db.delete(notifications);
  await seedTestDataset(db, NOW);
});

afterEach(async () => {
  // A drain still running would touch the next test's rows.
  await backgroundDrainsSettled();
  restoreEnv?.();
  restoreEnv = null;
});

describe("the bulk input validation", () => {
  test("a missing id list is refused", async () => {
    const { status, body } = await bulk({ action: "done" });
    expect(status).toBe(400);
    expect(body.error).toBe(
      "ids must be non-empty and action one of done, unsubscribe, unread, read"
    );
  });

  test("an empty id list is refused", async () => {
    const { status } = await bulk({ ids: [], action: "done" });
    expect(status).toBe(400);
  });

  test("an id list that is not an array is refused", async () => {
    const { status } = await bulk({ ids: "n_001", action: "done" });
    expect(status).toBe(400);
  });

  test("an id list without a single string is refused", async () => {
    const { status } = await bulk({ ids: [1, 2, null], action: "done" });
    expect(status).toBe(400);
  });

  test("an unknown action is refused", async () => {
    const { status, body } = await bulk({ ids: ["n_001"], action: "explode" });
    expect(status).toBe(400);
    expect(body.error).toBe(
      "ids must be non-empty and action one of done, unsubscribe, unread, read"
    );
  });

  test("a missing action is refused", async () => {
    const { status } = await bulk({ ids: ["n_001"] });
    expect(status).toBe(400);
  });

  test("a refused request changes nothing", async () => {
    await bulk({ ids: [], action: "done" });
    expect(await queueRows()).toHaveLength(0);
    expect((await row("n_001"))?.isDone).toBe(0);
  });
});

describe("the bulk unknown id rejection", () => {
  test("an id that is not in the database is refused", async () => {
    const { status, body } = await bulk({
      ids: ["n_001", "does-not-exist"],
      action: "done",
    });
    expect(status).toBe(422);
    expect(body.error).toBe("unknown notification id");
  });

  test("a refused request changes nothing", async () => {
    await bulk({ ids: ["does-not-exist"], action: "done" });
    expect((await row("n_001"))?.isDone).toBe(0);
    expect(await queueRows()).toHaveLength(0);
  });

  test("duplicate ids are collapsed into one", async () => {
    const { status, body } = await bulk({
      ids: ["n_001", "n_001"],
      action: "unread",
    });
    expect(status).toBe(200);
    expect(body.updated).toBe(1);
  });
});

describe("every remote-backed action answers before GitHub does", () => {
  for (const [action, method] of [
    ["done", "DELETE"],
    ["read", "PATCH"],
    ["unsubscribe", "PUT"],
  ] as const) {
    test(`a single ${action} commits locally and pushes in the background`, async () => {
      standIn.setDelay("/notifications/threads/n_001", 2_000);
      standIn.setDelay("/notifications/threads/n_001/subscription", 2_000);
      const started = performance.now();
      const { status, body } = await bulk({ ids: ["n_001"], action });
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(status).toBe(200);
      expect(body).toEqual({ updated: 1, action, remote: "background", queued: 1 });
      expect(await queueRows()).toHaveLength(1);
      standIn.setDelay("/notifications/threads/n_001", null);
      standIn.setDelay("/notifications/threads/n_001/subscription", null);

      await backgroundDrainsSettled();
      expect(standIn.requests.filter((r) => r.method === method)).toHaveLength(1);
      expect(await queueRows()).toHaveLength(0);
    });
  }

  test("a batch over 25 takes the same path", async () => {
    const ids = await insertRows("bulk", 30);
    const { status, body } = await bulk({ ids, action: "done" });
    expect(status).toBe(200);
    expect(body).toEqual({ updated: 30, action: "done", remote: "background", queued: 30 });

    await backgroundDrainsSettled();
    expect(standIn.requests.filter((r) => r.method === "DELETE")).toHaveLength(30);
    expect(await queueRows()).toHaveLength(0);
  });
});

describe("the local commit is all or nothing", () => {
  /** Makes the next statement that matches `pattern` fail. */
  function failStatement(pattern: RegExp) {
    const prepare = sqlite.prepare.bind(sqlite);
    return vi.spyOn(sqlite, "prepare").mockImplementation((sqlText: string) => {
      if (pattern.test(sqlText)) throw new Error("disk I/O error");
      return prepare(sqlText);
    });
  }

  test("a failed queue write leaves the rows untouched", async () => {
    const spy = failStatement(/^insert into "writeback_queue"/i);
    try {
      const { POST } = await import("@/app/api/notifications/bulk/route");
      await expect(
        POST(
          new Request("http://localhost/api/notifications/bulk", {
            method: "POST",
            body: JSON.stringify({ ids: ["n_001", "n_002"], action: "done" }),
          })
        )
      ).rejects.toThrow(/disk I\/O error/);
    } finally {
      spy.mockRestore();
    }
    expect((await row("n_001"))?.isDone).toBe(0);
    expect((await row("n_002"))?.isDone).toBe(0);
    expect(await queueRows()).toHaveLength(0);
    expect(standIn.requests).toHaveLength(0);
  });

  test("a failed unsubscribe leaves no mute behind", async () => {
    const spy = failStatement(/^insert into "writeback_queue"/i);
    try {
      const { POST } = await import("@/app/api/notifications/bulk/route");
      await expect(
        POST(
          new Request("http://localhost/api/notifications/bulk", {
            method: "POST",
            body: JSON.stringify({ ids: ["n_001"], action: "unsubscribe" }),
          })
        )
      ).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect((await row("n_001"))?.isDone).toBe(0);
    expect(await db.select().from(mutedSubjects)).toHaveLength(0);
  });

  test("a failed unread keeps the queued retry with the row", async () => {
    await bulk({ ids: ["n_001"], action: "done" });
    await backgroundDrainsSettled();
    standIn.setScenario("/notifications/threads/n_001", { status: 500 });
    await bulk({ ids: ["n_002"], action: "done" });
    const spy = failStatement(/^delete from "writeback_queue"/i);
    try {
      const { POST } = await import("@/app/api/notifications/bulk/route");
      await expect(
        POST(
          new Request("http://localhost/api/notifications/bulk", {
            method: "POST",
            body: JSON.stringify({ ids: ["n_002"], action: "unread" }),
          })
        )
      ).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect((await row("n_002"))?.isDone).toBe(1);
  });
});

describe("the done action", () => {
  test("it marks the notification done and tells GitHub", async () => {
    const { body } = await bulk({ ids: ["n_001"], action: "done" });
    expect(body.updated).toBe(1);

    const updated = await row("n_001");
    expect(updated?.isDone).toBe(1);
    expect(updated?.localUnread).toBe(0);

    await backgroundDrainsSettled();
    const requests = standIn.requests.filter((r) => r.method === "DELETE");
    expect(requests.map((r) => r.path)).toEqual(["/notifications/threads/n_001"]);
  });

  test("it marks every notification of the batch", async () => {
    const { body } = await bulk({ ids: ["n_001", "n_002"], action: "done" });
    expect(body.updated).toBe(2);
    expect((await row("n_001"))?.isDone).toBe(1);
    expect((await row("n_002"))?.isDone).toBe(1);
  });
});

describe("the repo-wide done action", () => {
  test("another action with a repository id is refused", async () => {
    const { status, body } = await bulk({
      repositoryId: "acme--web",
      action: "unsubscribe",
    });
    expect(status).toBe(400);
    expect(body.error).toBe("repositoryId must be non-empty and action one of done, read");
    expect((await row("n_001"))?.isDone).toBe(0);
  });

  test("an empty repository id is refused", async () => {
    const { status } = await bulk({ repositoryId: "", action: "done" });
    expect(status).toBe(400);
  });

  test("it marks every pending notification of the repository done", async () => {
    const before = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(eq(notifications.repositoryId, "acme--web"));
    expect(before.length).toBeGreaterThan(1);

    const { status, body } = await bulk({ repositoryId: "acme--web", action: "done" });
    expect(status).toBe(200);
    expect(body).toEqual({
      updated: before.length,
      action: "done",
      repositoryId: "acme--web",
      remote: "background",
      queued: before.length,
    });

    const after = await db
      .select({ id: notifications.id, isDone: notifications.isDone })
      .from(notifications)
      .where(eq(notifications.repositoryId, "acme--web"));
    expect(after.every((r) => r.isDone === 1)).toBe(true);
    expect((await row("n_002"))?.isDone).toBe(0);

    await backgroundDrainsSettled();
    expect(standIn.requests.filter((r) => r.method === "DELETE")).toHaveLength(before.length);
  });

  test("it reports zero when the repository has nothing pending", async () => {
    await bulk({ repositoryId: "acme--web", action: "done" });
    const { status, body } = await bulk({ repositoryId: "acme--web", action: "done" });
    expect(status).toBe(200);
    expect(body).toEqual({ updated: 0, action: "done", repositoryId: "acme--web" });
  });
});

describe("the multi-repository action", () => {
  test("done covers every listed repository in one request", async () => {
    const pending = await db
      .select({ id: notifications.id, repositoryId: notifications.repositoryId })
      .from(notifications)
      .where(
        and(
          inArray(notifications.repositoryId, ["acme--web", "acme--api"]),
          eq(notifications.isDone, 0)
        )
      );
    expect(new Set(pending.map((p) => p.repositoryId)).size).toBe(2);

    const { status, body } = await bulk({
      repositoryIds: ["acme--web", "acme--api", "acme--web"],
      action: "done",
    });
    expect(status).toBe(200);
    expect(body).toEqual({
      updated: pending.length,
      action: "done",
      repositoryIds: ["acme--web", "acme--api"],
      remote: "background",
      queued: pending.length,
    });

    const after = await db
      .select({ isDone: notifications.isDone })
      .from(notifications)
      .where(inArray(notifications.repositoryId, ["acme--web", "acme--api"]));
    expect(after.every((r) => r.isDone === 1)).toBe(true);
    expect((await row("n_003"))?.isDone).toBe(0);
    expect(await queueRows()).toHaveLength(pending.length);
  });

  test("read covers quiet rows too and leaves done state alone", async () => {
    const quiet = await insertRows("quiet", 3, "acme--api");
    const { body } = await bulk({ repositoryIds: ["acme--api", "acme--mobile"], action: "read" });
    expect(body).toMatchObject({ action: "read", remote: "background" });

    for (const id of quiet) expect((await row(id))?.isRead).toBe(1);
    expect((await row("n_003"))?.isRead).toBe(1);
    expect((await row("n_003"))?.isDone).toBe(0);
  });

  test("repositories with nothing actionable report zero", async () => {
    const { status, body } = await bulk({ repositoryIds: ["acme--web"], action: "read" });
    expect(status).toBe(200);
    expect(body).toEqual({ updated: 0, action: "read", repositoryIds: ["acme--web"] });
    expect(await queueRows()).toHaveLength(0);
  });

  test("an empty list, a non-list and other actions are refused", async () => {
    for (const payload of [
      { repositoryIds: [], action: "done" },
      { repositoryIds: ["", 4], action: "done" },
      { repositoryIds: "acme--web", action: "done" },
      { repositoryIds: ["acme--web"], action: "unsubscribe" },
    ]) {
      const { status, body } = await bulk(payload);
      expect(status).toBe(400);
      expect(body.error).toBe(
        "repositoryIds must be a non-empty list and action one of done, read"
      );
    }
    expect((await row("n_001"))?.isDone).toBe(0);
  });
});

describe("the repo-wide read action", () => {
  test("it marks every unread notification of the repository read", async () => {
    const before = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(eq(notifications.repositoryId, "acme--api"));
    expect(before.length).toBeGreaterThan(1);

    const { status, body } = await bulk({ repositoryId: "acme--api", action: "read" });
    expect(status).toBe(200);
    expect(body).toMatchObject({
      updated: before.length,
      action: "read",
      repositoryId: "acme--api",
    });

    const after = await db
      .select({ isRead: notifications.isRead, isDone: notifications.isDone })
      .from(notifications)
      .where(eq(notifications.repositoryId, "acme--api"));
    expect(after.every((r) => r.isRead === 1)).toBe(true);
    expect(after.every((r) => r.isDone === 0)).toBe(true);

    // Another repository is untouched: n_001 (acme/web, already read)
    // stays read and n_003 (acme/mobile, unread) stays unread.
    expect((await row("n_001"))?.isRead).toBe(1);
    expect((await row("n_003"))?.isRead).toBe(0);

    await backgroundDrainsSettled();
    expect(standIn.requests.filter((r) => r.method === "PATCH")).toHaveLength(before.length);
  });

  test("it marks done-but-unread notifications read", async () => {
    // Regression: a repository showed done rows that were still unread, but
    // repo-wide read reported "No pending items" and changed nothing because
    // it filtered on isDone only.
    await bulk({ repositoryId: "acme--api", action: "done" });
    const doneRows = await db
      .select({ isRead: notifications.isRead })
      .from(notifications)
      .where(eq(notifications.repositoryId, "acme--api"));
    expect(doneRows.every((r) => r.isRead === 0)).toBe(true);

    const { body } = await bulk({ repositoryId: "acme--api", action: "read" });
    expect(body).toMatchObject({ updated: doneRows.length, action: "read" });

    const after = await db
      .select({ isRead: notifications.isRead })
      .from(notifications)
      .where(eq(notifications.repositoryId, "acme--api"));
    expect(after.every((r) => r.isRead === 1)).toBe(true);
  });

  test("it reports zero when the repository is already fully read", async () => {
    // acme--web is seeded fully read, so the first call has nothing to do.
    const { status, body } = await bulk({ repositoryId: "acme--web", action: "read" });
    expect(status).toBe(200);
    expect(body).toEqual({ updated: 0, action: "read", repositoryId: "acme--web" });
  });
});

describe("filter-scoped repo bulk actions", () => {
  test("done with a type filter only marks matching items done", async () => {
    const allBefore = await db
      .select()
      .from(notifications)
      .where(eq(notifications.repositoryId, "acme--api"));
    const prIds = allBefore.slice(0, 3).map((n) => n.id);
    const nonPrIds = allBefore.slice(3).map((n) => n.id);
    await db
      .update(notifications)
      .set({ subjectType: "PullRequest", reason: "author" })
      .where(inArray(notifications.id, prIds));
    await db
      .update(notifications)
      .set({ subjectType: "CheckSuite", reason: "ci_activity" })
      .where(inArray(notifications.id, nonPrIds));

    const { status, body } = await bulk({
      repositoryId: "acme--api",
      action: "done",
      states: ["unread"],
      types: ["pull_request"],
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({
      updated: prIds.length,
      action: "done",
      repositoryId: "acme--api",
    });

    const after = await db
      .select()
      .from(notifications)
      .where(eq(notifications.repositoryId, "acme--api"));
    const prSet = new Set(prIds);
    expect(after.filter((n) => prSet.has(n.id)).every((n) => n.isDone === 1)).toBe(true);
    expect(after.filter((n) => !prSet.has(n.id)).every((n) => n.isDone === 0)).toBe(true);
  });

  test("read with a type filter only marks matching unread items read", async () => {
    const allBefore = await db
      .select()
      .from(notifications)
      .where(eq(notifications.repositoryId, "acme--api"));
    const prIds = allBefore.slice(0, 3).map((n) => n.id);
    const nonPrIds = allBefore.slice(3).map((n) => n.id);
    await db
      .update(notifications)
      .set({ subjectType: "PullRequest", reason: "author" })
      .where(inArray(notifications.id, prIds));
    await db
      .update(notifications)
      .set({ subjectType: "CheckSuite", reason: "ci_activity" })
      .where(inArray(notifications.id, nonPrIds));

    const { status, body } = await bulk({
      repositoryId: "acme--api",
      action: "read",
      states: ["unread"],
      types: ["pull_request"],
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({
      updated: prIds.length,
      action: "read",
      repositoryId: "acme--api",
    });

    const after = await db
      .select()
      .from(notifications)
      .where(eq(notifications.repositoryId, "acme--api"));
    const prSet = new Set(prIds);
    expect(after.filter((n) => prSet.has(n.id)).every((n) => n.isRead === 1)).toBe(true);
    expect(after.filter((n) => !prSet.has(n.id)).every((n) => n.isRead === 0)).toBe(true);
  });

  test("done with an age filter only marks notifications within the window", async () => {
    const allBefore = await db
      .select()
      .from(notifications)
      .where(eq(notifications.repositoryId, "acme--api"));
    // Put three rows within 24h of NOW and the rest 10 days old so the age split is exact.
    const recentIds = allBefore.slice(0, 3).map((n) => n.id);
    const oldIds = allBefore.slice(3).map((n) => n.id);
    await db
      .update(notifications)
      .set({ createdAt: NOW - 2 * 3600 * 1000 })
      .where(inArray(notifications.id, recentIds));
    await db
      .update(notifications)
      .set({ createdAt: NOW - 10 * 24 * 3600 * 1000 })
      .where(inArray(notifications.id, oldIds));

    const { status, body } = await bulk({
      repositoryId: "acme--api",
      action: "done",
      states: ["unread"],
      ages: ["24h"],
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({
      updated: recentIds.length,
      action: "done",
      repositoryId: "acme--api",
    });

    const afterRecent = await db
      .select({ isDone: notifications.isDone })
      .from(notifications)
      .where(inArray(notifications.id, recentIds));
    const afterOld = await db
      .select({ isDone: notifications.isDone })
      .from(notifications)
      .where(inArray(notifications.id, oldIds));
    expect(afterRecent.every((r) => r.isDone === 1)).toBe(true);
    expect(afterOld.every((r) => r.isDone === 0)).toBe(true);
  });

  test("read respects the state filter between unread and done views", async () => {
    const allBefore = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(eq(notifications.repositoryId, "acme--api"));
    const doneIds = allBefore.slice(0, 4).map((n) => n.id);
    const pendingIds = allBefore.slice(4).map((n) => n.id);
    await db
      .update(notifications)
      .set({ isDone: 1, isRead: 0 })
      .where(inArray(notifications.id, doneIds));

    // Unread view read leaves done-but-unread rows untouched.
    const unreadRes = await bulk({
      repositoryId: "acme--api",
      action: "read",
      states: ["unread"],
    });
    expect(unreadRes.status).toBe(200);
    expect(unreadRes.body).toMatchObject({ updated: pendingIds.length, action: "read" });
    const stillUnreadDone = await db
      .select({ isRead: notifications.isRead })
      .from(notifications)
      .where(inArray(notifications.id, doneIds));
    expect(stillUnreadDone.every((r) => r.isRead === 0)).toBe(true);

    // Done view read marks those done-but-unread rows read.
    const doneRes = await bulk({
      repositoryId: "acme--api",
      action: "read",
      states: ["done"],
    });
    expect(doneRes.status).toBe(200);
    expect(doneRes.body).toMatchObject({ updated: doneIds.length, action: "read" });
    const nowReadDone = await db
      .select({ isRead: notifications.isRead })
      .from(notifications)
      .where(inArray(notifications.id, doneIds));
    expect(nowReadDone.every((r) => r.isRead === 1)).toBe(true);
  });

  test("several repositories in one request share the same type scope", async () => {
    const rows = await db
      .select({ id: notifications.id, repositoryId: notifications.repositoryId })
      .from(notifications)
      .where(
        and(
          inArray(notifications.repositoryId, ["acme--web", "acme--api"]),
          eq(notifications.isDone, 0)
        )
      );
    // One pull request per repository; everything else is CI noise.
    const prIds = ["acme--web", "acme--api"].map(
      (repo) => rows.find((r) => r.repositoryId === repo)!.id
    );
    const others = rows.filter((r) => !prIds.includes(r.id)).map((r) => r.id);
    await db
      .update(notifications)
      .set({ subjectType: "PullRequest", reason: "author" })
      .where(inArray(notifications.id, prIds));
    await db
      .update(notifications)
      .set({ subjectType: "CheckSuite", reason: "ci_activity" })
      .where(inArray(notifications.id, others));

    const { status, body } = await bulk({
      repositoryIds: ["acme--web", "acme--api"],
      action: "done",
      states: ["unread"],
      types: ["pull_request"],
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({ updated: 2, action: "done", repositoryIds: ["acme--web", "acme--api"] });
    for (const id of prIds) expect((await row(id))?.isDone).toBe(1);
    for (const id of others) expect((await row(id))?.isDone).toBe(0);
  });

  test("rejects invalid filter payloads with 400", async () => {
    const { status } = await bulk({
      repositoryId: "acme--api",
      action: "done",
      ages: ["bogus"],
    });
    expect(status).toBe(400);
    const many = await bulk({
      repositoryIds: ["acme--api", "acme--web"],
      action: "done",
      states: ["open"],
    });
    expect(many.status).toBe(400);
  });
});

describe("the read action", () => {
  test("it marks the notification read and tells GitHub", async () => {
    await bulk({ ids: ["n_001"], action: "read" });

    const updated = await row("n_001");
    expect(updated?.isRead).toBe(1);
    expect(updated?.localUnread).toBe(0);
    expect(updated?.isDone).toBe(0);

    await backgroundDrainsSettled();
    const requests = standIn.requests.filter((r) => r.method === "PATCH");
    expect(requests.map((r) => r.path)).toEqual(["/notifications/threads/n_001"]);
  });
});

describe("the unread action", () => {
  test("it marks the notification unread locally and asks nothing of GitHub", async () => {
    const { status, body } = await bulk({ ids: ["n_001"], action: "unread" });
    expect(status).toBe(200);
    expect(body).toEqual({ updated: 1, action: "unread" });

    const updated = await row("n_001");
    expect(updated?.isRead).toBe(0);
    expect(updated?.isDone).toBe(0);
    expect(updated?.localUnread).toBe(1);
    expect(standIn.requests).toHaveLength(0);
  });

  test("done then unread before the push withdraws the push", async () => {
    standIn.setDelay("/notifications/threads/n_001", 300);
    await bulk({ ids: ["n_001", "n_002"], action: "done" });
    await bulk({ ids: ["n_001"], action: "unread" });
    standIn.setDelay("/notifications/threads/n_001", null);

    await backgroundDrainsSettled();
    expect((await row("n_001"))?.isDone).toBe(0);
    expect(await queueRows()).toHaveLength(0);
  });

  test("unread drops queued retries together with the local change", async () => {
    standIn.setScenario("/notifications/threads/n_001", { status: 500 });
    await bulk({ ids: ["n_001"], action: "done" });
    await backgroundDrainsSettled();
    expect(await queueRows()).toHaveLength(1);

    await bulk({ ids: ["n_001"], action: "unread" });
    expect(await queueRows()).toHaveLength(0);
    expect((await row("n_001"))?.localUnread).toBe(1);
  });
});

describe("the unsubscribe action", () => {
  test("it marks the notification done and ignores the subscription", async () => {
    await bulk({ ids: ["n_001"], action: "unsubscribe" });

    expect((await row("n_001"))?.isDone).toBe(1);
    const muted = await db
      .select()
      .from(mutedSubjects)
      .where(eq(mutedSubjects.repositoryId, "acme--web"));
    expect(muted.map((m) => m.subject)).toEqual(["Fix flaky login redirect"]);

    await backgroundDrainsSettled();
    const requests = standIn.requests.filter((r) => r.method === "PUT");
    expect(requests.map((r) => r.path)).toEqual(["/notifications/threads/n_001/subscription"]);
    expect(requests[0]?.body).toBe(JSON.stringify({ ignored: true }));
    expect(await queueRows()).toHaveLength(0);
  });

  test("two repositories produce two remote calls", async () => {
    const { body } = await bulk({ ids: ["n_001", "n_002"], action: "unsubscribe" });
    expect(body.updated).toBe(2);
    await backgroundDrainsSettled();
    const requests = standIn.requests.filter((r) => r.method === "PUT");
    expect(requests.map((r) => r.path).sort()).toEqual([
      "/notifications/threads/n_001/subscription",
      "/notifications/threads/n_002/subscription",
    ]);
  });
});

describe("a push that fails stays queued", () => {
  test("a failing done call keeps the row hidden and the work queued", async () => {
    standIn.setScenario("/notifications/threads/n_001", { status: 500 });
    const { body } = await bulk({ ids: ["n_001"], action: "done" });
    expect(body).toMatchObject({ remote: "background", queued: 1 });
    await backgroundDrainsSettled();

    expect((await row("n_001"))?.isDone).toBe(1);
    const queued = await queueRows();
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      threadId: "n_001",
      action: "done",
      lastError: "unknown",
      attempts: 1,
      createdAt: NOW,
    });
  });

  test("a failing subscription call keeps the unsubscribe queued", async () => {
    standIn.setScenario("/notifications/threads/n_001/subscription", { status: 500 });
    await bulk({ ids: ["n_001"], action: "unsubscribe" });
    await backgroundDrainsSettled();
    const queued = await queueRows();
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ action: "unsubscribe", lastError: "unknown" });
  });

  test("a rejected credential records an auth reason", async () => {
    standIn.setScenario("/notifications/threads/n_001", { status: 401 });
    await bulk({ ids: ["n_001"], action: "done" });
    await backgroundDrainsSettled();
    expect((await row("n_001"))?.isDone).toBe(1);
    expect((await queueRows())[0]?.lastError).toBe("auth");
  });

  test("without a credential nothing reaches GitHub and the work waits", async () => {
    noToken();
    const { status, body } = await bulk({ ids: ["n_001"], action: "done" });
    expect(status).toBe(200);
    expect(body).toEqual({ updated: 1, action: "done", remote: "background", queued: 1 });
    await backgroundDrainsSettled();

    expect(standIn.requests).toHaveLength(0);
    expect((await row("n_001"))?.isDone).toBe(1);
    const queued = await queueRows();
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ threadId: "n_001", action: "done", lastError: "auth" });
    expect(queued[0]?.attempts).toBe(1);
  });

  test("without a credential an unsubscribe waits as well", async () => {
    noToken();
    await bulk({ ids: ["n_001"], action: "unsubscribe" });
    await backgroundDrainsSettled();
    expect(standIn.requests).toHaveLength(0);
    const queued = await queueRows();
    expect(queued).toHaveLength(1);
    expect(queued[0]?.action).toBe("unsubscribe");
  });

  test("without a credential the unread action stays local", async () => {
    noToken();
    const { body } = await bulk({ ids: ["n_001"], action: "unread" });
    expect(body).toEqual({ updated: 1, action: "unread" });
    expect(await queueRows()).toHaveLength(0);
    expect((await row("n_001"))?.localUnread).toBe(1);
  });

  test("only failed pushes count as waiting in the inbox", async () => {
    const { GET } = await import("@/app/api/notifications/route");
    const depth = async () => {
      const res = await GET(new Request("http://localhost/api/notifications"));
      return ((await res.json()) as { queueDepth: number }).queueDepth;
    };

    standIn.setDelay("/notifications/threads/n_001", 300);
    await bulk({ ids: ["n_001"], action: "done" });
    // Still on its way to GitHub: nothing is waiting yet.
    expect(await queueRows()).toHaveLength(1);
    expect(await depth()).toBe(0);
    await backgroundDrainsSettled();
    standIn.setDelay("/notifications/threads/n_001", null);

    standIn.setScenario("/notifications/threads/n_002", { status: 500 });
    await bulk({ ids: ["n_002"], action: "done" });
    await backgroundDrainsSettled();
    expect(await depth()).toBe(1);
  });
});

describe("SQL-scoped bulk candidate resolution and chunked validation", () => {
  function planFor(
    repoIds: string[],
    action: "done" | "read",
    scope: { states?: ("unread" | "done")[]; types?: string[]; ages?: ("24h" | "7d" | "30d" | "older")[] }
  ): string {
    const built = actionableIdsQuery(db, repoIds, action, scope, NOW).toSQL();
    const rows = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${built.sql}`)
      .all(...(built.params as never[])) as Array<{ detail: string }>;
    return rows.map((r) => r.detail).join("\n");
  }

  test("scoped read and done resolve from covering notifications_facets_idx without table lookups", () => {
    for (const action of ["read", "done"] as const) {
      for (const states of [["unread"], ["done"]] as ("unread" | "done")[][]) {
        const detail = planFor(["acme--web", "acme--api"], action, { states });
        expect(detail).toMatch(
          /notifications USING COVERING INDEX notifications_facets_idx \(is_done=\? AND repository_id=\?\)/
        );
        expect(detail).not.toContain("TEMP B-TREE");
      }
    }
    const agedDetail = planFor(["acme--web"], "read", {
      states: ["unread"],
      types: ["pull_request"],
      ages: ["7d"],
    });
    expect(agedDetail).toMatch(
      /notifications USING COVERING INDEX notifications_facets_idx \(is_done=\? AND repository_id=\?\)/
    );
  });

  test("mark repo read under open scope skips historical done-unread rows completely", async () => {
    // Mark all seeded acme--web rows done while keeping is_read = 0, plus add 200 more done-unread rows.
    await db
      .update(notifications)
      .set({ isDone: 1, isRead: 0 })
      .where(eq(notifications.repositoryId, "acme--web"));
    const historical = Array.from({ length: 200 }, (_, i) => ({
      id: `hist_${i}`,
      repositoryId: "acme--web",
      subject: `Old PR ${i}`,
      subjectType: "PullRequest",
      subjectState: "closed",
      reason: "subscribed",
      prMerged: 1,
      createdAt: NOW - (i + 1) * 60_000,
      isRead: 0,
      isDone: 1,
      localUnread: 0,
      sourceUrl: `https://github.com/acme/web/pull/${500 + i}`,
    }));
    await db.insert(notifications).values(historical);

    const { status, body } = await bulk({
      repositoryId: "acme--web",
      action: "read",
      states: ["unread"],
    });
    expect(status).toBe(200);
    expect(body.updated).toBe(0);

    // Every historical done-unread row stays untouched.
    const stillUnread = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(eq(notifications.repositoryId, "acme--web"), eq(notifications.isRead, 0)));
    expect(stillUnread.length).toBeGreaterThanOrEqual(200);
  });

  test("id-list validation chunks lists larger than 250 ids cleanly", async () => {
    const extra = Array.from({ length: 260 }, (_, i) => ({
      id: `chunk_id_${i}`,
      repositoryId: "acme--web",
      subject: `Chunk ${i}`,
      reason: "subscribed",
      createdAt: NOW - i * 1_000,
      isRead: 0,
      isDone: 0,
      localUnread: 0,
      sourceUrl: `https://github.com/acme/web/issues/${900 + i}`,
    }));
    await db.insert(notifications).values(extra);
    const ids = extra.map((item) => item.id);

    const missingRes = await bulk({ ids: [...ids, "does_not_exist"], action: "unread" });
    expect(missingRes.status).toBe(422);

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
    try {
      const okRes = await bulk({ ids, action: "unread" });
      expect(okRes.status).toBe(200);
      expect(okRes.body.updated).toBe(260);
      const begins = events
        .map((e, idx) => (e.kind === "exec" && e.sql === "BEGIN IMMEDIATE" ? idx : -1))
        .filter((idx) => idx >= 0);
      const commits = events
        .map((e, idx) => (e.kind === "exec" && e.sql === "COMMIT" ? idx : -1))
        .filter((idx) => idx >= 0);
      expect(begins).toHaveLength(1);
      expect(commits).toHaveLength(1);
      const insideTx = events
        .slice(begins[0]! + 1, commits[0]!)
        .filter((e) => e.kind === "prepare")
        .map((e) => e.sql);
      const selectChunks = insideTx.filter((sqlText) =>
        sqlText.startsWith('select "id", "repository_id", "subject" from "notifications"')
      );
      expect(selectChunks).toHaveLength(2);
      expect(insideTx.some((sqlText) => sqlText.startsWith('update "notifications"'))).toBe(true);
    } finally {
      execSpy.mockRestore();
      prepareSpy.mockRestore();
    }
  });

  test("scoped bulk action handles 1,050 distinct reason filters without exceeding SQLite expression depth", async () => {
    await db.insert(notifications).values([
      {
        id: "deep_reason_row",
        repositoryId: "acme--web",
        subject: "Deep reason",
        reason: "custom_reason_1048",
        createdAt: NOW - 1_000,
        isRead: 0,
        isDone: 0,
        localUnread: 0,
        sourceUrl: "https://github.com/acme/web/issues/1048",
      },
      {
        id: "deep_merged_row",
        repositoryId: "acme--web",
        subject: "Merged PR",
        reason: "subscribed",
        subjectType: "PullRequest",
        prMerged: 1,
        createdAt: NOW - 2_000,
        isRead: 0,
        isDone: 0,
        localUnread: 0,
        sourceUrl: "https://github.com/acme/web/pull/1049",
      },
    ]);
    const manyTypes = [
      ...Array.from({ length: 1_049 }, (_, i) => `custom_reason_${i}`),
      "merged",
    ];
    const { status, body } = await bulk({
      repositoryId: "acme--web",
      action: "read",
      states: ["unread"],
      types: manyTypes,
    });
    expect(status).toBe(200);
    expect(body.updated).toBe(2);
  });
});

describe("queue change notifications", () => {
  test("bulk enqueue emits a post-commit notification and unread emits only when queued rows are deleted", async () => {
    const { resetQueueEventBus, subscribeQueueChanges } = await import("@/lib/queue-events");

    // Clean unread with no queued row must not emit a queue change notification.
    resetQueueEventBus();
    const onUnreadClean = vi.fn();
    subscribeQueueChanges(onUnreadClean);
    await bulk({ ids: ["n_001"], action: "unread" });
    expect(onUnreadClean).not.toHaveBeenCalled();

    // Bulk done enqueues a row and notifies after commit.
    standIn.setScenario("/notifications/threads/n_001", { status: 500 });
    resetQueueEventBus();
    const onEnqueue = vi.fn();
    subscribeQueueChanges(onEnqueue);
    await bulk({ ids: ["n_001"], action: "done" });
    expect(onEnqueue).toHaveBeenCalled();
    await backgroundDrainsSettled();
    expect(await queueRows()).toHaveLength(1);

    // Marking that queued thread unread deletes its queue row and notifies post-commit.
    resetQueueEventBus();
    const onUnreadClear = vi.fn();
    subscribeQueueChanges(onUnreadClear);
    await bulk({ ids: ["n_001"], action: "unread" });
    expect(await queueRows()).toHaveLength(0);
    expect(onUnreadClear).toHaveBeenCalledTimes(1);
  });
});

describe("woke cleanup on triage", () => {
  test("finishing the last open notification of a woke repo clears its expired snooze", async () => {
    const wokeAt = NOW - 60_000;
    await db
      .update(repositories)
      .set({ snoozedUntil: wokeAt })
      .where(eq(repositories.id, "acme--web"));

    const webIds = (
      await db
        .select({ id: notifications.id })
        .from(notifications)
        .where(eq(notifications.repositoryId, "acme--web"))
    ).map((r) => r.id);

    // Marking a subset done keeps Woke active while open items remain.
    await bulk({ ids: [webIds[0]!], action: "done" });
    const mid = await db.select().from(repositories).where(eq(repositories.id, "acme--web"));
    expect(mid[0]?.snoozedUntil).toBe(wokeAt);

    // Finishing the rest clears the expired snooze so future activity won't revive Woke.
    await bulk({ ids: webIds.slice(1), action: "done" });
    const done = await db.select().from(repositories).where(eq(repositories.id, "acme--web"));
    expect(done[0]?.snoozedUntil).toBeNull();
  });

  test("repo-wide done clears an expired snooze once no open items remain, but leaves future snoozes intact", async () => {
    const wokeAt = NOW - 60_000;
    const future = NOW + 3_600_000;
    await db
      .update(repositories)
      .set({ snoozedUntil: wokeAt })
      .where(eq(repositories.id, "acme--web"));
    await db
      .update(repositories)
      .set({ snoozedUntil: future })
      .where(eq(repositories.id, "acme--api"));

    await bulk({ repositoryIds: ["acme--web", "acme--api"], action: "done" });

    const web = await db.select().from(repositories).where(eq(repositories.id, "acme--web"));
    const api = await db.select().from(repositories).where(eq(repositories.id, "acme--api"));
    expect(web[0]?.snoozedUntil).toBeNull();
    expect(api[0]?.snoozedUntil).toBe(future);
  });
});
