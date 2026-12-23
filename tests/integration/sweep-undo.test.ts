import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { db } from "../support/db-client.node";
import { seedTestDataset } from "../support/fixtures";
import { startGitHubStandIn, type StandIn } from "../support/github-stand-in";
import { withEnv } from "../support/test-env";
import { mutedSubjects, notifications, syncState, writebackQueue } from "@/db/schema";
import {
  backgroundDrainsSettled,
  cancelAllDelayedDrains,
  flushDelayedDrains,
} from "@/lib/background-drain";
import { resolvedCategoryOf } from "@/lib/filters";

vi.mock("@/db/client", async () => {
  const mod = await import("../support/db-client.node");
  return { db: mod.db, sqlite: mod.sqlite };
});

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
  await db.delete(syncState);
  await seedTestDataset(db, NOW);
});

afterEach(async () => {
  cancelAllDelayedDrains();
  await backgroundDrainsSettled();
  restoreEnv?.();
  restoreEnv = null;
});

describe("sweep and lossless undo on POST /api/notifications/bulk", () => {
  test("sweeps matching main-flow resolved items, leaves quiet repos untouched, and waits before pushing", async () => {
    const { status, body } = await bulk({
      sweep: true,
      categories: ["release", "merged", "closed"],
      repos: ["acme--web"],
      delayMs: 10_000,
    });
    expect(status).toBe(200);
    // In the seeded dataset, all 10 acme/web notifications are PullRequests (merged or closed).
    expect(body.updated).toBe(10);
    expect(body.action).toBe("done");
    expect(body.undoWindowMs).toBe(10_000);
    const sweptIds = body.ids as string[];
    expect(sweptIds).toHaveLength(10);

    // Local rows are done and queued, but GitHub has NOT been called during the undo window.
    const rows = await db
      .select({ id: notifications.id, isDone: notifications.isDone })
      .from(notifications)
      .where(inArray(notifications.id, sweptIds));
    expect(rows.every((r) => r.isDone === 1)).toBe(true);
    expect(await db.select().from(writebackQueue)).toHaveLength(10);
    expect(standIn.requests).toHaveLength(0);

    // Flushing the delayed drain sends all 10 DELETEs to GitHub.
    flushDelayedDrains();
    await backgroundDrainsSettled();
    expect(standIn.requests.filter((r) => r.method === "DELETE")).toHaveLength(10);
    expect(await db.select().from(writebackQueue)).toHaveLength(0);
  });

  test("honors category filter and excludeIds when sweeping", async () => {
    const allMain = await db
      .select()
      .from(notifications)
      .where(inArray(notifications.repositoryId, ["acme--web", "acme--api", "acme--mobile"]));
    const expectedReleases = allMain
      .filter((n) => resolvedCategoryOf({ ...n, prMerged: n.prMerged === 1 }) === "release")
      .map((n) => n.id);
    expect(expectedReleases.length).toBeGreaterThan(1);
    const kept = expectedReleases[0]!;

    const { status, body } = await bulk({
      sweep: true,
      categories: ["release"],
      excludeIds: [kept],
      delayMs: 10_000,
    });
    expect(status).toBe(200);
    expect((body.ids as string[]).sort()).toEqual(expectedReleases.slice(1).sort());

    const keptRow = (await db.select().from(notifications).where(eq(notifications.id, kept)))[0];
    expect(keptRow?.isDone).toBe(0);

    // Quiet repo rows stay untouched even with repos: []
    const quietRows = await db
      .select({ isDone: notifications.isDone })
      .from(notifications)
      .where(eq(notifications.repositoryId, "vendor--slow-dep"));
    expect(quietRows.every((r) => r.isDone === 0)).toBe(true);
  });

  test("undo within the delay window withdraws queued writebacks cleanly without touching GitHub or setting localUnread", async () => {
    // Capture original isRead states before sweep.
    const beforeRows = await db
      .select({ id: notifications.id, isRead: notifications.isRead })
      .from(notifications)
      .where(eq(notifications.repositoryId, "acme--web"));
    const readById = new Map(beforeRows.map((r) => [r.id, r.isRead]));

    const sweep = await bulk({
      sweep: true,
      categories: ["release", "merged", "closed"],
      repos: ["acme--web"],
      delayMs: 10_000,
    });
    const ids = sweep.body.ids as string[];
    expect(ids).toHaveLength(10);

    // Undo before the delay elapses.
    const undone = await bulk({ ids, action: "undo" });
    expect(undone.status).toBe(200);
    expect(undone.body).toEqual({ updated: 10, action: "undo", lossless: true });

    // Rows are open again with original isRead intact and localUnread = 0.
    const afterRows = await db
      .select({
        id: notifications.id,
        isDone: notifications.isDone,
        isRead: notifications.isRead,
        localUnread: notifications.localUnread,
      })
      .from(notifications)
      .where(inArray(notifications.id, ids));
    for (const r of afterRows) {
      expect(r.isDone).toBe(0);
      expect(r.localUnread).toBe(0);
      expect(r.isRead).toBe(readById.get(r.id));
    }
    expect(await db.select().from(writebackQueue)).toHaveLength(0);

    // Even flushing delayed drains sends zero requests to GitHub.
    flushDelayedDrains();
    await backgroundDrainsSettled();
    expect(standIn.requests).toHaveLength(0);
  });

  test("undo after drain already pushed falls back to localUnread so rows still return locally", async () => {
    const sweep = await bulk({
      sweep: true,
      categories: ["release"],
      repos: ["acme--api"],
      delayMs: 0,
    });
    const ids = sweep.body.ids as string[];
    expect(ids.length).toBeGreaterThan(0);

    await backgroundDrainsSettled();
    expect(standIn.requests.filter((r) => r.method === "DELETE")).toHaveLength(ids.length);

    const undone = await bulk({ ids, action: "undo" });
    expect(undone.status).toBe(200);
    expect(undone.body).toEqual({ updated: ids.length, action: "undo", lossless: false });

    const afterRows = await db
      .select({ isDone: notifications.isDone, localUnread: notifications.localUnread })
      .from(notifications)
      .where(inArray(notifications.id, ids));
    expect(afterRows.every((r) => r.isDone === 0 && r.localUnread === 1)).toBe(true);
  });

  test("global sync and repo sync skip delayed sweep writebacks during the undo window", async () => {
    // Mark initial seed migration done so POST /api/sync runs incremental and
    // per-repo syncs without wiping the seeded fixture rows.
    await db
      .insert(syncState)
      .values([
        { key: "lastSyncAt", value: String(NOW - 30_000) },
        { key: "seedReposPruned", value: "1" },
      ])
      .onConflictDoNothing();

    const sweep = await bulk({
      sweep: true,
      categories: ["release", "merged", "closed"],
      repos: ["acme--web"],
      delayMs: 10_000,
    });
    const ids = sweep.body.ids as string[];
    expect(ids).toHaveLength(10);

    // Global sync (both auto inside the poll window and forced full) plus
    // per-repo force sync must NOT push delayed sweep writebacks to GitHub
    // before the undo window ends.
    const { POST: postSync } = await import("@/app/api/sync/route");
    const syncRes = await postSync(
      new Request("http://localhost/api/sync", {
        method: "POST",
        body: JSON.stringify({ auto: true }),
      })
    );
    expect(syncRes.status).toBe(200);

    const { POST: postRepoSync } = await import("@/app/api/repositories/[id]/sync/route");
    const repoSyncRes = await postRepoSync(
      new Request("http://localhost/api/repositories/acme--web/sync", { method: "POST" }),
      { params: Promise.resolve({ id: "acme--web" }) }
    );
    expect(repoSyncRes.status).toBe(200);

    expect(standIn.requests.filter((r) => r.method === "DELETE")).toHaveLength(0);
    expect(await db.select().from(writebackQueue)).toHaveLength(10);

    // Lossless undo still succeeds with zero DELETEs sent to GitHub.
    const undone = await bulk({ ids, action: "undo" });
    expect(undone.status).toBe(200);
    expect(undone.body).toEqual({ updated: 10, action: "undo", lossless: true });
    expect(standIn.requests.filter((r) => r.method === "DELETE")).toHaveLength(0);
  });

  test("undo while a sweep drain is already in flight falls back to localUnread so future syncs keep rows open", async () => {
    const sweep = await bulk({
      sweep: true,
      categories: ["release"],
      repos: ["acme--api"],
      delayMs: 10_000,
    });
    const ids = sweep.body.ids as string[];
    expect(ids.length).toBeGreaterThan(0);

    // Hold GitHub DELETEs open so writeback_queue still has attempts=0, lastError=null
    // when undo arrives mid-flight.
    standIn.setDelay("/notifications/threads/*", 120);
    flushDelayedDrains();
    // Let the background drain enter drainWritebacks and issue the HTTP DELETE.
    await new Promise((resolve) => setTimeout(resolve, 25));

    const undone = await bulk({ ids, action: "undo" });
    expect(undone.status).toBe(200);
    expect(undone.body).toEqual({ updated: ids.length, action: "undo", lossless: false });

    await backgroundDrainsSettled();

    const afterRows = await db
      .select({ isDone: notifications.isDone, localUnread: notifications.localUnread })
      .from(notifications)
      .where(inArray(notifications.id, ids));
    expect(afterRows.every((r) => r.isDone === 0 && r.localUnread === 1)).toBe(true);
  });

  test("rejects invalid sweep payloads with 400", async () => {
    for (const bad of [
      { sweep: true, categories: [] },
      { sweep: true, categories: ["bogus"] },
      { sweep: true, categories: ["release"], repos: [""] },
      { sweep: true, categories: ["release"], excludeIds: [123] },
    ]) {
      const { status } = await bulk(bad);
      expect(status).toBe(400);
    }
  });
});
