import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db, sqlite } from "../support/db-client.node";
import { seedTestDataset } from "../support/fixtures";
import {
  startGitHubStandIn,
  type StandIn,
  type StandInThread,
} from "../support/github-stand-in";
import { withEnv } from "../support/test-env";
import { notifications, repositories, syncState, writebackQueue } from "@/db/schema";
import { readSyncStatus } from "@/lib/sync";
import { readSubjectRetries, retryPendingSubjects } from "@/lib/subject-retries";
import { applyActiveSubjectUpdates } from "@/lib/subject-states";

vi.mock("@/db/client", async () => {
  const mod = await import("../support/db-client.node");
  return { db: mod.db, sqlite: mod.sqlite };
});

/**
 * `POST /api/sync`.
 *
 * The sync is the only path that writes into the database from the outside
 * world, so it is where the credential handling, the repository discovery,
 * the thread upsert and the write-back queue all come together.
 */

const NOW = Date.parse("2026-01-15T12:00:00Z");
const TOKEN = "test-token";

function buildThreads(baseUrl: string): StandInThread[] {
  return [
    {
      id: "t_001",
      unread: true,
      reason: "review_requested",
      updated_at: "2026-01-15T11:00:00Z",
      subject: {
        title: "Fix flaky login redirect",
        type: "PullRequest",
        url: `${baseUrl}/repos/acme/web/pulls/11`,
      },
      repository: {
        full_name: "acme/web",
        html_url: "https://github.com/acme/web",
        owner: { login: "acme" },
      },
      url: `${baseUrl}/notifications/threads/t_001`,
    },
    {
      id: "t_002",
      unread: false,
      reason: "subscribed",
      updated_at: "2026-01-15T10:00:00Z",
      subject: {
        title: "Bump dependency range",
        type: "Issue",
        url: `${baseUrl}/repos/test-user/mine/issues/3`,
      },
      repository: {
        full_name: "test-user/mine",
        html_url: "https://github.com/test-user/mine",
        owner: { login: "test-user" },
      },
      url: `${baseUrl}/notifications/threads/t_002`,
    },
  ];
}

let standIn: StandIn;
let restoreEnv: (() => void) | null = null;

async function sync(payload: Record<string, unknown> = {}) {
  const { POST } = await import("@/app/api/sync/route");
  const res = await POST(
    new Request("http://localhost/api/sync", {
      method: "POST",
      body: JSON.stringify(payload),
    })
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

async function syncStateValue(key: string): Promise<string | null> {
  const rows = await db.select().from(syncState).where(eq(syncState.key, key));
  return rows[0]?.value ?? null;
}

beforeAll(async () => {
  // Two threads per page, so the listing has to follow the pagination link.
  standIn = await startGitHubStandIn({ token: TOKEN, perPage: 2 });
});

afterAll(async () => {
  await standIn.close();
});

beforeEach(async () => {
  standIn.reset();
  standIn.setThreads(buildThreads(standIn.url));
  standIn.setSubject("/repos/acme/web/pulls/11", {
    title: "Fix flaky login redirect",
    body: "The redirect races the session load.",
    state: "closed",
    draft: false,
    merged: true,
    user: { login: "octo" },
    html_url: "https://github.com/acme/web/pull/11",
    head: { sha: "0123456789abcdef0123456789abcdef01234567" },
  });
  standIn.setSubject("/repos/test-user/mine/issues/3", {
    title: "Bump dependency range",
    body: "Bumps the range.",
    state: "open",
    draft: false,
    merged: false,
    user: { login: "octo" },
    html_url: "https://github.com/test-user/mine/issues/3",
    head: { sha: "fedcba9876543210fedcba9876543210fedcba98" },
  });
  restoreEnv = withEnv({
    GHN_TOKEN: TOKEN,
    GHN_API_BASE: standIn.url,
    GHN_NOW: String(NOW),
  });
  await db.delete(writebackQueue);
  await db.delete(syncState);
  await db.delete(notifications);
  await db.delete(repositories);
  await seedTestDataset(db, NOW);
});

afterEach(() => {
  restoreEnv?.();
  restoreEnv = null;
});

describe("the unauthorized path", () => {
  test("without a credential the sync reports an auth failure", async () => {
    restoreEnv?.();
    restoreEnv = withEnv({
      GHN_TOKEN: "",
      GHN_API_BASE: standIn.url,
      GHN_NOW: String(NOW),
    });
    const body = await sync();
    expect(body).toMatchObject({
      now: NOW,
      lastSyncAt: null,
      fresh: false,
      reason: "auth",
      retryable: true,
      queueDepth: 0,
    });
    expect(standIn.requests).toHaveLength(0);
  });

  test("a rejected credential reports an auth failure", async () => {
    standIn.setScenario("/user", { status: 401 });
    const body = await sync();
    expect(body).toMatchObject({ fresh: false, reason: "auth", retryable: true });
  });

  test("an unreachable GitHub reports a network failure", async () => {
    restoreEnv?.();
    restoreEnv = withEnv({
      GHN_TOKEN: TOKEN,
      GHN_API_BASE: "http://127.0.0.1:1",
      GHN_NOW: String(NOW),
    });
    const body = await sync();
    expect(body).toMatchObject({ fresh: false, reason: "network", retryable: true });
  });

  test("a rate limited listing reports the rate limit", async () => {
    standIn.setScenario("/notifications", { status: 403, rateLimitRemaining: 0 });
    const body = await sync();
    expect(body).toMatchObject({
      fresh: false,
      reason: "rate_limited",
      retryable: true,
    });
  });

  test("a rejected listing reports the auth failure", async () => {
    standIn.setScenario("/notifications", { status: 401 });
    const body = await sync();
    expect(body).toMatchObject({ fresh: false, reason: "auth" });
  });
});

describe("the first sync", () => {
  test("it discovers the repositories and upserts the threads", async () => {
    const body = await sync();
    expect(body).toMatchObject({
      now: NOW,
      lastSyncAt: NOW,
      fresh: true,
      pollIntervalSecs: 60,
      upserted: 2,
      markedDone: 0,
      discoveredRepos: 2,
      queueDepth: 0,
    });

    const rows = await db.select().from(notifications);
    expect(rows.map((r) => r.id).sort()).toEqual(["t_001", "t_002"]);
    const thread = rows.find((r) => r.id === "t_001");
    expect(thread?.subject).toBe("Fix flaky login redirect");
    expect(thread?.subjectType).toBe("PullRequest");
    expect(thread?.subjectState).toBe("closed");
    expect(thread?.prMerged).toBe(1);
    expect(thread?.reason).toBe("review_requested");
    expect(thread?.isRead).toBe(0);
    expect(thread?.isDone).toBe(0);
    expect(thread?.createdAt).toBe(Date.parse("2026-01-15T11:00:00Z"));
    expect(thread?.sourceUrl).toBe("https://github.com/acme/web/pull/11");

    const read = rows.find((r) => r.id === "t_002");
    expect(read?.isRead).toBe(1);
    expect(read?.subjectState).toBe("open");
    expect(read?.prMerged).toBe(0);
  });

  test("it records the repository of every thread", async () => {
    await sync();
    const repos = await db.select().from(repositories);
    const watched = repos.find((r) => r.fullName === "acme/web");
    expect(watched?.id).toBe("acme--web");
    expect(watched?.ownership).toBe("watched");
    expect(watched?.rhythm).toBe("weekly");
    expect(watched?.nextDueAt).toBe(NOW + 7 * 24 * 60 * 60 * 1000);

    const owned = repos.find((r) => r.fullName === "test-user/mine");
    expect(owned?.ownership).toBe("owned");
    expect(owned?.rhythm).toBe("immediate");
    expect(owned?.nextDueAt).toBeNull();
  });

  test("it stores the sync state it needs for the next run", async () => {
    await sync();
    expect(await syncStateValue("lastSyncAt")).toBe(String(NOW));
    expect(await syncStateValue("pollIntervalSecs")).toBe("60");
    expect(await syncStateValue("lastModified")).toBe(
      "Fri, 16 Oct 2026 15:33:32 GMT"
    );
    expect(await syncStateValue("viewerLogin")).toBe("test-user");
  });

  test("the seeded rows are migrated away", async () => {
    await sync();
    const rows = await db.select().from(notifications);
    expect(rows.some((r) => r.id.startsWith("n_"))).toBe(false);
  });

  test("a thread that is gone from GitHub is marked done", async () => {
    await db.insert(notifications).values({
      id: "live_001",
      repositoryId: "acme--web",
      subject: "An item that vanished",
      subjectType: "Issue",
      subjectState: "open",
      reason: "mention",
      createdAt: NOW - 3600 * 1000,
      githubUpdatedAt: null,
      isRead: 0,
      isDone: 0,
      localUnread: 0,
      sourceUrl: "https://github.com/acme/web/issues/9",
    });
    const body = await sync();
    expect(body.markedDone).toBe(1);
    const rows = await db
      .select()
      .from(notifications)
      .where(eq(notifications.id, "live_001"));
    expect(rows[0]?.isDone).toBe(1);
  });

  test("the listing is paged through the stand-in", async () => {
    standIn.setThreads([
      ...buildThreads(standIn.url),
      {
        id: "t_003",
        unread: true,
        reason: "mention",
        updated_at: "2026-01-15T09:00:00Z",
        subject: {
          title: "Add empty state for inbox",
          type: "Issue",
          url: `${standIn.url}/repos/acme/web/issues/12`,
        },
        repository: {
          full_name: "acme/web",
          html_url: "https://github.com/acme/web",
          owner: { login: "acme" },
        },
        url: `${standIn.url}/notifications/threads/t_003`,
      },
    ]);
    const body = await sync();
    expect(body.upserted).toBe(3);
    const listings = standIn.requests.filter((r) => r.path === "/notifications");
    expect(listings).toHaveLength(2);
    const rows = await db.select().from(notifications);
    expect(rows.map((r) => r.id).sort()).toEqual(["t_001", "t_002", "t_003"]);
  });
});

describe("the queue drain", () => {
  test("the queued work is sent before the listing and the queue is emptied", async () => {
    await db.insert(writebackQueue).values({
      threadId: "t_001",
      action: "done",
      attempts: 0,
      lastError: "auth",
      createdAt: NOW,
    });
    const body = await sync();
    expect(body.queueDepth).toBe(0);
    const queued = await db.select().from(writebackQueue);
    expect(queued).toHaveLength(0);
    const deletes = standIn.requests.filter((r) => r.method === "DELETE");
    expect(deletes.map((r) => r.path)).toEqual([
      "/notifications/threads/t_001",
    ]);
  });

  test("a queued write is sent as a patch", async () => {
    await db.insert(writebackQueue).values({
      threadId: "t_002",
      action: "read",
      attempts: 0,
      lastError: "auth",
      createdAt: NOW,
    });
    await sync();
    const patches = standIn.requests.filter((r) => r.method === "PATCH");
    expect(patches.map((r) => r.path)).toEqual([
      "/notifications/threads/t_002",
    ]);
  });

  test("a queued unsubscribe is sent to the subscription endpoint", async () => {
    await db.insert(writebackQueue).values({
      threadId: "t_002",
      action: "unsubscribe",
      attempts: 0,
      lastError: "auth",
      createdAt: NOW,
    });
    await sync();
    const puts = standIn.requests.filter((r) => r.method === "PUT");
    expect(puts.map((r) => r.path)).toEqual([
      "/notifications/threads/t_002/subscription",
    ]);
  });

  test("a failing drain keeps the work and counts the attempt", async () => {
    await db.insert(writebackQueue).values({
      threadId: "t_001",
      action: "done",
      attempts: 0,
      lastError: "auth",
      createdAt: NOW,
    });
    standIn.setScenario("/notifications/threads/t_001", { status: 500 });
    const body = await sync();
    expect(body.queueDepth).toBe(1);
    const queued = await db.select().from(writebackQueue);
    expect(queued).toHaveLength(1);
    expect(queued[0]?.attempts).toBe(1);
    expect(queued[0]?.lastError).toBe("unknown");
  });

  test("a deleted thread drops from the queue while good work drains", async () => {
    await db.insert(writebackQueue).values([
      {
        threadId: "t_001",
        action: "done",
        attempts: 0,
        lastError: "auth",
        createdAt: NOW,
      },
      {
        threadId: "t_gone",
        action: "done",
        attempts: 0,
        lastError: "unknown",
        createdAt: NOW,
      },
    ]);
    standIn.setScenario("/notifications/threads/t_gone", { status: 404 });
    const body = await sync();
    expect(body.queueDepth).toBe(0);
    expect(await db.select().from(writebackQueue)).toHaveLength(0);
    const deletes = standIn.requests.filter((r) => r.method === "DELETE");
    expect(deletes.map((r) => r.path).sort()).toEqual([
      "/notifications/threads/t_001",
      "/notifications/threads/t_gone",
    ]);
  });

  test("the sync response reports queue age and failure mix", async () => {
    await db.insert(writebackQueue).values([
      {
        threadId: "t_h1",
        action: "done",
        attempts: 0,
        lastError: "auth",
        createdAt: NOW - 60_000,
      },
      {
        threadId: "t_h2",
        action: "read",
        attempts: 0,
        lastError: "auth",
        createdAt: NOW - 10_000,
      },
    ]);
    standIn.setScenario("/notifications/threads/t_h1", { status: 500 });
    standIn.setScenario("/notifications/threads/t_h2", { status: 500 });
    const body = await sync();
    expect(body.queueDepth).toBe(2);
    expect(body.queueOldestAgeMs).toBeGreaterThanOrEqual(60_000);
    expect(body.queueReasonBreakdown).toEqual({ unknown: 2 });
  });
});

describe("dirty local beats sync", () => {
  test("a failed push keeps the done row hidden until the retry succeeds", async () => {
    await db.insert(notifications).values({
      id: "live_001",
      repositoryId: "acme--web",
      subject: "An item done offline",
      subjectType: "Issue",
      subjectState: "open",
      reason: "mention",
      createdAt: NOW - 3600 * 1000,
      githubUpdatedAt: null,
      isRead: 0,
      isDone: 1,
      localUnread: 0,
      sourceUrl: "https://github.com/acme/web/issues/9",
    });
    await db.insert(writebackQueue).values({
      threadId: "live_001",
      action: "done",
      attempts: 0,
      lastError: "network",
      createdAt: NOW,
    });
    standIn.setScenario("/notifications/threads/live_001", { status: 500 });

    const failing = await sync();
    expect(failing.queueDepth).toBe(1);
    const kept = await db
      .select()
      .from(notifications)
      .where(eq(notifications.id, "live_001"));
    expect(kept[0]?.isDone).toBe(1);

    standIn.reset();
    standIn.setThreads(buildThreads(standIn.url));
    const recovered = await sync({ full: true });
    expect(recovered.queueDepth).toBe(0);
    const retries = standIn.requests.filter((r) => r.method === "DELETE");
    expect(retries.map((r) => r.path)).toEqual([
      "/notifications/threads/live_001",
    ]);
    const still = await db
      .select()
      .from(notifications)
      .where(eq(notifications.id, "live_001"));
    expect(still[0]?.isDone).toBe(1);
  });

  test("a revived row missing from GitHub survives a full sync", async () => {
    await db.insert(notifications).values({
      id: "live_002",
      repositoryId: "acme--web",
      subject: "An item brought back",
      subjectType: "Issue",
      subjectState: "open",
      reason: "mention",
      createdAt: NOW - 3600 * 1000,
      githubUpdatedAt: null,
      isRead: 0,
      isDone: 0,
      localUnread: 1,
      sourceUrl: "https://github.com/acme/web/issues/10",
    });
    const body = await sync();
    expect(body.markedDone).toBe(0);
    const rows = await db
      .select()
      .from(notifications)
      .where(eq(notifications.id, "live_002"));
    expect(rows[0]?.isDone).toBe(0);
    expect(rows[0]?.localUnread).toBe(1);
  });
});

describe("a repeated sync", () => {
  test("inside the poll interval nothing is fetched again", async () => {
    await sync();
    const requestsAfterFirst = standIn.requests.length;
    const body = await sync();
    expect(body).toMatchObject({
      fresh: true,
      upserted: 0,
      markedDone: 0,
      discoveredRepos: 0,
      notModified: true,
    });
    const paths = standIn.requests
      .slice(requestsAfterFirst)
      .map((r) => r.path);
    expect(paths).toEqual(["/user"]);
  });

  test("a forced sync fetches the listing again", async () => {
    await sync();
    const requestsAfterFirst = standIn.requests.length;
    const body = await sync({ full: true });
    expect(body.upserted).toBe(2);
    const paths = standIn.requests.slice(requestsAfterFirst).map((r) => r.path);
    expect(paths).toContain("/notifications");
  });
});

describe("US2 subject freshness in one server process (SC-006)", () => {
  function advanceThreads(pass: number) {
    standIn.setThreads(buildThreads(standIn.url).map((thread) => ({
      ...thread, updated_at: new Date(NOW + pass * 120_000).toISOString(),
    })));
    process.env.GHN_NOW = String(NOW + pass * 120_000);
  }

  async function row(id: string) {
    return (await db.select().from(notifications).where(eq(notifications.id, id)))[0];
  }

  test.each([200, 304])("a failed subject recovers when the next listing returns %s without that thread", async (listingStatus) => {
    const path = "/repos/acme/web/pulls/11";
    await sync();
    standIn.setScenario(path, { status: 500 });
    advanceThreads(1);
    await sync();
    expect(await row("t_001")).toMatchObject({ subjectState: "closed", prMerged: 1 });

    standIn.setScenario(path, null);
    standIn.setSubject(path, { html_url: "https://github.com/acme/web/pull/11#reopened", state: "open", merged: false });
    standIn.setScenario("/notifications", { status: listingStatus, body: [] });
    process.env.GHN_NOW = String(NOW + 240_000);
    await sync();
    expect(await row("t_001")).toMatchObject({
      subjectState: "open", prMerged: 0, sourceUrl: "https://github.com/acme/web/pull/11#reopened",
      githubUpdatedAt: NOW + 120_000,
    });
    expect(standIn.requests.filter((r) => r.path === path)).toHaveLength(3);

    process.env.GHN_NOW = String(NOW + 360_000);
    await sync();
    expect(standIn.requests.filter((r) => r.path === path)).toHaveLength(3);
  });

  test("failed new subjects retry at most twelve per poll and back off even when listed again", async () => {
    const template = buildThreads(standIn.url)[0]!;
    standIn.setThreads(Array.from({ length: 13 }, (_, i) => ({
      ...template, id: `retry_${i}`,
      subject: { ...template.subject, url: `${standIn.url}/repos/acme/web/pulls/${100 + i}` },
    })));
    standIn.setScenario("/repos/acme/web/pulls/*", { status: 500 });
    const attempts = () => standIn.requests.filter((r) => r.path.startsWith("/repos/acme/web/pulls/")).length;
    await sync();
    expect(attempts()).toBe(13);
    expect((await db.select().from(notifications)).every((r) => r.githubUpdatedAt === null)).toBe(true);
    const expectedAttempts = [25, 26, 38, 39, 39];
    for (let poll = 1; poll <= expectedAttempts.length; poll += 1) {
      process.env.GHN_NOW = String(NOW + poll * 60_000);
      await sync();
      expect(attempts()).toBe(expectedAttempts[poll - 1]);
    }

    standIn.setScenario("/repos/acme/web/pulls/*", null);
    standIn.setScenario("/notifications", { status: 304 });
    process.env.GHN_NOW = String(NOW + 7 * 60_000);
    await sync();
    const rows = await db.select().from(notifications);
    expect(rows.filter((r) => r.githubUpdatedAt !== null)).toHaveLength(12);
    process.env.GHN_NOW = String(NOW + 8 * 60_000);
    await sync();
    expect((await db.select().from(notifications)).every((r) => r.githubUpdatedAt !== null)).toBe(true);
  });

  test.each(["done", "deleted", "newer"])("a queued retry is discarded after the item is %s", async (change) => {
    const path = "/repos/acme/web/pulls/11";
    standIn.setScenario(path, { status: 500 });
    await sync();
    if (change === "deleted") {
      await db.delete(notifications).where(eq(notifications.id, "t_001"));
    } else {
      await db.update(notifications).set(change === "done"
        ? { isDone: 1 }
        : { githubUpdatedAt: NOW, subjectState: "closed", prMerged: 1 })
        .where(eq(notifications.id, "t_001"));
    }
    standIn.setScenario(path, null);
    standIn.setScenario("/notifications", { status: 304 });
    process.env.GHN_NOW = String(NOW + 60_000);
    await sync();
    expect(standIn.requests.filter((r) => r.path === path)).toHaveLength(1);
    if (change !== "deleted") {
      // Reviving a row later must not revive its discarded retry record.
      await db.update(notifications).set({ isDone: 0, githubUpdatedAt: null })
        .where(eq(notifications.id, "t_001"));
      process.env.GHN_NOW = String(NOW + 120_000);
      await sync();
      expect(standIn.requests.filter((r) => r.path === path)).toHaveLength(1);
    }
  });

  test("an in-flight retry cannot replace a newer successful snapshot", async () => {
    const path = "/repos/acme/web/pulls/11";
    standIn.setScenario(path, { status: 500 });
    await sync();
    standIn.setScenario(path, null);
    standIn.setScenario("/notifications", { status: 304 });
    standIn.setSubject(path, { html_url: "https://github.com/acme/web/pull/11#old", state: "open", merged: false });
    process.env.GHN_NOW = String(NOW + 60_000);
    const originalFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const response = await originalFetch(input, init);
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `${standIn.url}${path}`) {
        await db.update(notifications).set({
          subjectState: "closed", prMerged: 1, sourceUrl: "https://github.com/acme/web/pull/11#newer",
          githubUpdatedAt: NOW, localUnread: 1, isRead: 0,
        }).where(eq(notifications.id, "t_001"));
      }
      return response;
    });
    try {
      await sync();
      expect(await row("t_001")).toMatchObject({
        subjectState: "closed", prMerged: 1, sourceUrl: "https://github.com/acme/web/pull/11#newer",
        githubUpdatedAt: NOW, localUnread: 1, isRead: 0,
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("overlapping polls attempt a queued subject only once", async () => {
    const path = "/repos/acme/web/pulls/11";
    standIn.setScenario(path, { status: 500 });
    await sync();
    standIn.setScenario("/notifications", { status: 304 });
    standIn.setScenario(path, { status: 500, delayMs: 30 });
    process.env.GHN_NOW = String(NOW + 60_000);
    await Promise.all([sync(), sync()]);
    expect(standIn.requests.filter((r) => r.path === path)).toHaveLength(2);
  });

  test("repeated subject failures eventually retry hourly without waiting longer", async () => {
    const path = "/repos/acme/web/pulls/11";
    standIn.setScenario(path, { status: 500 });
    await sync();
    standIn.setScenario("/notifications", { status: 304 });
    for (const minute of [1, 3, 7, 15, 31, 63, 123]) {
      process.env.GHN_NOW = String(NOW + minute * 60_000);
      await sync();
    }
    expect(standIn.requests.filter((r) => r.path === path)).toHaveLength(8);
    process.env.GHN_NOW = String(NOW + 124 * 60_000);
    await sync();
    expect(standIn.requests.filter((r) => r.path === path)).toHaveLength(8);
    standIn.setScenario(path, null);
    process.env.GHN_NOW = String(NOW + 183 * 60_000);
    await sync();
    expect(standIn.requests.filter((r) => r.path === path)).toHaveLength(9);
    expect(await row("t_001")).toMatchObject({ subjectState: "closed", prMerged: 1 });
  });

  test("a tracked PR becomes merged on the next incremental sync", async () => {
    const path = "/repos/acme/web/pulls/11";
    standIn.setSubject(path, { html_url: "https://github.com/acme/web/pull/11", state: "open", merged: false });
    await sync();
    expect(await row("t_001")).toMatchObject({ subjectState: "open", prMerged: 0 });
    standIn.setSubject(path, { html_url: "https://github.com/acme/web/pull/11", state: "closed", merged: true });
    advanceThreads(1);
    expect(await sync()).toMatchObject({ fresh: true, upserted: 2 });
    expect(await row("t_001")).toMatchObject({ subjectState: "closed", prMerged: 1 });
    expect(standIn.requests.filter((r) => r.path === path)).toHaveLength(2);

    // Keep this repository in the main flow so its Merged facet is visible.
    await db.update(repositories).set({ rhythm: "immediate", nextDueAt: null }).where(eq(repositories.id, "acme--web"));
    const { GET } = await import("@/app/api/notifications/route");
    const response = await GET(new Request("http://localhost/api/notifications?type=merged&state=all"));
    const body = await response.json();
    expect(body.facets.types.find((t: { value: string }) => t.value === "merged").count).toBe(1);
    expect(body.mainFlow).toEqual(expect.arrayContaining([expect.objectContaining({ id: "t_001", prMerged: true, subjectState: "closed" })]));
  });

  test("a closed issue becomes open on the next incremental sync", async () => {
    const path = "/repos/test-user/mine/issues/3";
    standIn.setSubject(path, { html_url: "https://github.com/test-user/mine/issues/3", state: "closed" });
    await sync();
    expect(await row("t_002")).toMatchObject({ subjectState: "closed", prMerged: 0 });
    standIn.setSubject(path, { html_url: "https://github.com/test-user/mine/issues/3", state: "open" });
    advanceThreads(1);
    expect(await sync()).toMatchObject({ fresh: true, upserted: 2 });
    expect(await row("t_002")).toMatchObject({ subjectState: "open", prMerged: 0 });
    expect(standIn.requests.filter((r) => r.path === path)).toHaveLength(2);
  });

  test("a failed subject fetch keeps known values and retries on a later update", async () => {
    const path = "/repos/acme/web/pulls/11";
    await sync();
    expect(await row("t_001")).toMatchObject({ subjectState: "closed", prMerged: 1 });
    standIn.setSubject(path, { html_url: "https://github.com/acme/web/pull/11-new", state: "open", merged: false });
    standIn.setScenario(path, { status: 500 });
    advanceThreads(1);
    expect(await sync()).toMatchObject({ fresh: true, upserted: 2 });
    expect(await row("t_001")).toMatchObject({
      subjectState: "closed", prMerged: 1, sourceUrl: "https://github.com/acme/web/pull/11",
    });
    expect(standIn.requests.filter((r) => r.path === path)).toHaveLength(2);
    standIn.setScenario(path, null);
    advanceThreads(2);
    expect(await sync()).toMatchObject({ fresh: true, upserted: 2 });
    expect(await row("t_001")).toMatchObject({
      subjectState: "open", prMerged: 0, sourceUrl: "https://github.com/acme/web/pull/11-new",
    });
    expect(standIn.requests.filter((r) => r.path === path)).toHaveLength(3);
  });

  test.each([304, 200])(
    "global sync updates a self-merged PR even when /notifications returns %s without that thread",
    async (listingStatus) => {
      const prPath = "/repos/acme/web/pulls/11";
      standIn.setSubject(prPath, {
        html_url: "https://github.com/acme/web/pull/11",
        state: "open",
        merged: false,
      });
      await sync();
      expect(await row("t_001")).toMatchObject({
        subjectState: "open",
        prMerged: 0,
        isRead: 0,
      });

      // Simulate the user merging the PR on GitHub: the PR is now merged and
      // the thread was marked read, but incremental /notifications?since=
      // returns 304 (or 200 []) without listing the thread.
      const mergedAt = NOW + 90_000;
      standIn.setSubject(prPath, {
        html_url: "https://github.com/acme/web/pull/11",
        state: "closed",
        merged: true,
      });
      standIn.setThreads(
        buildThreads(standIn.url).map((t) =>
          t.id === "t_001"
            ? { ...t, unread: false, updated_at: new Date(mergedAt).toISOString() }
            : t
        )
      );
      standIn.setScenario("/notifications", { status: listingStatus, body: [] });
      process.env.GHN_NOW = String(NOW + 120_000);

      const res = await sync();
      expect(res.fresh).toBe(true);
      expect(await row("t_001")).toMatchObject({
        subjectState: "closed",
        prMerged: 1,
        isRead: 1,
        createdAt: mergedAt,
        githubUpdatedAt: mergedAt,
      });
    }
  );

  test("global sync updates a reopened issue even when /notifications returns 304", async () => {
    const issuePath = "/repos/test-user/mine/issues/3";
    standIn.setSubject(issuePath, {
      html_url: "https://github.com/test-user/mine/issues/3",
      state: "closed",
    });
    await sync();
    expect(await row("t_002")).toMatchObject({ subjectState: "closed", prMerged: 0 });

    standIn.setSubject(issuePath, {
      html_url: "https://github.com/test-user/mine/issues/3",
      state: "open",
    });
    standIn.setScenario("/notifications", { status: 304 });
    process.env.GHN_NOW = String(NOW + 120_000);

    await sync();
    expect(await row("t_002")).toMatchObject({ subjectState: "open", prMerged: 0 });
  });

  test("CheckSuite notifications without a subject URL do not queue infinite subject retries", async () => {
    standIn.setThreads([
      ...buildThreads(standIn.url),
      {
        id: "cs_001",
        unread: true,
        reason: "ci_activity",
        updated_at: "2026-01-15T11:30:00Z",
        subject: {
          title: "CI workflow run failed for main branch",
          type: "CheckSuite",
          url: "",
        },
        repository: {
          full_name: "acme/web",
          html_url: "https://github.com/acme/web",
          owner: { login: "acme" },
        },
        url: `${standIn.url}/notifications/threads/cs_001`,
      },
    ]);
    await sync();
    expect(await row("cs_001")).toMatchObject({
      subjectType: "CheckSuite",
      subjectState: null,
      prMerged: 0,
      sourceUrl: "https://github.com/acme/web",
      githubUpdatedAt: Date.parse("2026-01-15T11:30:00Z"),
    });
    expect(await syncStateValue("subjectRetry:cs_001")).toBeNull();
  });

  test("legacy CheckSuite subject retries are pruned and backfilled on the next poll", async () => {
    await sync();
    const ts = NOW - 60_000;
    await db.insert(notifications).values({
      id: "cs_legacy",
      repositoryId: "acme--web",
      subject: "CI workflow run failed for main branch",
      subjectType: "CheckSuite",
      subjectState: null,
      reason: "ci_activity",
      prMerged: 0,
      createdAt: ts,
      githubUpdatedAt: null,
      isRead: 0,
      isDone: 0,
      localUnread: 0,
      sourceUrl: "https://github.com/acme/web",
    });
    await db.insert(syncState).values({
      key: "subjectRetry:cs_legacy",
      value: JSON.stringify({
        thread: {
          id: "cs_legacy",
          unread: true,
          reason: "ci_activity",
          updatedAt: ts,
          subjectTitle: "CI workflow run failed for main branch",
          subjectType: "CheckSuite",
          subjectApiUrl: "",
          repoFullName: "acme/web",
          repoOwnerLogin: "acme",
          repoHtmlUrl: "https://github.com/acme/web",
          threadUrl: `${standIn.url}/notifications/threads/cs_legacy`,
        },
        attempts: 3,
        nextAttemptAt: NOW + 600_000,
      }),
    });
    standIn.setScenario("/notifications", { status: 304 });
    process.env.GHN_NOW = String(NOW + 120_000);
    await sync();
    expect(await syncStateValue("subjectRetry:cs_legacy")).toBeNull();
    expect((await row("cs_legacy"))?.githubUpdatedAt).toBe(ts);
  });

  test("GraphQL partial repo errors and HTTP 500 preserve stored states without failing sync", async () => {
    const prPath = "/repos/acme/web/pulls/11";
    const issuePath = "/repos/test-user/mine/issues/3";
    standIn.setSubject(prPath, { html_url: "https://github.com/acme/web/pull/11", state: "open", merged: false });
    standIn.setSubject(issuePath, { html_url: "https://github.com/test-user/mine/issues/3", state: "open" });
    await sync();

    // Missing repo for test-user/mine while acme/web PR merged: acme/web updates, test-user/mine stays open.
    standIn.setSubject(prPath, { html_url: "https://github.com/acme/web/pull/11", state: "closed", merged: true });
    standIn.setScenario("/repos/test-user/mine", { status: 404 });
    standIn.setScenario("/notifications", { status: 304 });
    process.env.GHN_NOW = String(NOW + 120_000);
    const partial = await sync();
    expect(partial.fresh).toBe(true);
    expect(await row("t_001")).toMatchObject({ subjectState: "closed", prMerged: 1 });
    expect(await row("t_002")).toMatchObject({ subjectState: "open", prMerged: 0 });

    // GraphQL HTTP 500 still keeps sync fresh and preserves stored state.
    standIn.setScenario("/repos/test-user/mine", null);
    standIn.setSubject(issuePath, { html_url: "https://github.com/test-user/mine/issues/3", state: "closed" });
    standIn.setScenario("/graphql", { status: 500 });
    process.env.GHN_NOW = String(NOW + 240_000);
    const failed = await sync();
    expect(failed.fresh).toBe(true);
    expect(await row("t_002")).toMatchObject({ subjectState: "open", prMerged: 0 });
  });

  test("full sync unreachable check skips repositories that only have done notifications", async () => {
    await sync();
    await db.insert(repositories).values({
      id: "old--done",
      fullName: "old/done",
      ownership: "watched",
      rhythm: "weekly",
      lastPromotedAt: null,
      nextDueAt: NOW + 1000,
      snoozedUntil: null,
      unreachable: 0,
      createdAt: NOW,
    });
    await db.insert(notifications).values({
      id: "done_only_1",
      repositoryId: "old--done",
      subject: "Old finished notification",
      subjectType: "Issue",
      subjectState: "closed",
      reason: "subscribed",
      prMerged: 0,
      createdAt: NOW - 10_000,
      githubUpdatedAt: NOW - 10_000,
      isRead: 1,
      isDone: 1,
      localUnread: 0,
      sourceUrl: "https://github.com/old/done/issues/1",
    });
    const before = standIn.requests.length;
    await sync({ full: true });
    const repoChecks = standIn.requests
      .slice(before)
      .filter((r) => r.path === "/repos/old/done");
    expect(repoChecks).toHaveLength(0);
  });

  test("full sync marks a repository unreachable when its active notifications disappear and GitHub returns 404", async () => {
    await sync();
    expect(await row("t_001")).toMatchObject({ isDone: 0 });

    // Remove acme/web's active thread from the full listing and return 404 for the repo.
    standIn.setThreads(buildThreads(standIn.url).filter((t) => t.id !== "t_001"));
    standIn.setScenario("/repos/acme/web", { status: 404 });

    const res = await sync({ full: true });
    expect(res.fresh).toBe(true);
    expect(res.markedDone).toBe(1);
    expect(await row("t_001")).toMatchObject({ isDone: 1 });
    const repoRows = await db
      .select()
      .from(repositories)
      .where(eq(repositories.id, "acme--web"));
    expect(repoRows[0]?.unreachable).toBe(1);
  });

  test("overflow and transiently failed thread checks persist across incremental syncs even after PRs are merged", async () => {
    // Seed 15 unread open PRs across one repository.
    const prThreads = Array.from({ length: 15 }, (_, i) => {
      const num = i + 1;
      return {
        id: `m_${String(num).padStart(2, "0")}`,
        unread: true,
        reason: "author",
        updated_at: "2026-01-15T11:00:00Z",
        subject: {
          title: `PR #${num}`,
          type: "PullRequest",
          url: `${standIn.url}/repos/acme/web/pulls/${num}`,
        },
        repository: {
          full_name: "acme/web",
          html_url: "https://github.com/acme/web",
          owner: { login: "acme" },
        },
        url: `${standIn.url}/notifications/threads/m_${String(num).padStart(2, "0")}`,
      };
    });
    standIn.setThreads(prThreads);
    for (let num = 1; num <= 15; num += 1) {
      standIn.setSubject(`/repos/acme/web/pulls/${num}`, {
        html_url: `https://github.com/acme/web/pull/${num}`,
        state: "open",
        merged: false,
      });
    }
    await sync();

    // All 15 PRs merge and become read on GitHub while /notifications returns 304.
    // Thread m_02 fails transiently with 500 on the first pass.
    const mergedAt = NOW + 90_000;
    standIn.setThreads(
      prThreads.map((t) => ({
        ...t,
        unread: false,
        updated_at: new Date(mergedAt).toISOString(),
      }))
    );
    for (let num = 1; num <= 15; num += 1) {
      standIn.setSubject(`/repos/acme/web/pulls/${num}`, {
        html_url: `https://github.com/acme/web/pull/${num}`,
        state: "closed",
        merged: true,
      });
    }
    standIn.setScenario("/notifications", { status: 304 });
    standIn.setScenario("/notifications/threads/m_02", { status: 500 });
    process.env.GHN_NOW = String(NOW + 120_000);

    const beforeFirst = standIn.requests.length;
    await sync();
    const firstThreadChecks = standIn.requests
      .slice(beforeFirst)
      .filter((r) => r.path.startsWith("/notifications/threads/"));
    expect(firstThreadChecks).toHaveLength(12);

    // All 15 PRs already flipped to prMerged = 1; 11 succeeded, m_02 failed, m_13..m_15 overflowed.
    const afterFirst = await db.select().from(notifications);
    expect(afterFirst.every((n) => n.prMerged === 1)).toBe(true);
    expect(await row("m_02")).toMatchObject({ isRead: 0 });
    expect(await row("m_13")).toMatchObject({ isRead: 0 });
    expect(await syncStateValue("threadCheck:m_02")).not.toBeNull();
    expect(await syncStateValue("threadCheck:m_13")).not.toBeNull();
    expect(await syncStateValue("threadCheck:m_14")).not.toBeNull();
    expect(await syncStateValue("threadCheck:m_15")).not.toBeNull();

    // Also seed one corrupt threadCheck entry and mark m_15 done locally to verify pruning.
    await db.insert(syncState).values({ key: "threadCheck:bad", value: "{not-json" });
    await db.update(notifications).set({ isDone: 1 }).where(eq(notifications.id, "m_15"));

    // Next incremental sync (after backoff window): GraphQL sees 0 non-merged PRs,
    // yet m_13, m_14, and recovered m_02 still drain and become isRead = 1.
    standIn.setScenario("/notifications/threads/m_02", null);
    process.env.GHN_NOW = String(NOW + 240_000);

    const beforeSecond = standIn.requests.length;
    await sync();
    const secondGql = standIn.requests.slice(beforeSecond).filter((r) => r.path === "/graphql");
    const secondThreadChecks = standIn.requests
      .slice(beforeSecond)
      .filter((r) => r.path.startsWith("/notifications/threads/"))
      .map((r) => r.path)
      .sort();
    expect(secondGql).toHaveLength(0);
    expect(secondThreadChecks).toEqual([
      "/notifications/threads/m_02",
      "/notifications/threads/m_13",
      "/notifications/threads/m_14",
    ]);

    expect(await row("m_02")).toMatchObject({ isRead: 1 });
    expect(await row("m_13")).toMatchObject({ isRead: 1 });
    expect(await row("m_14")).toMatchObject({ isRead: 1 });
    expect(await syncStateValue("threadCheck:m_02")).toBeNull();
    expect(await syncStateValue("threadCheck:m_13")).toBeNull();
    expect(await syncStateValue("threadCheck:m_14")).toBeNull();
    expect(await syncStateValue("threadCheck:m_15")).toBeNull();
    expect(await syncStateValue("threadCheck:bad")).toBeNull();
  });

  test("permanently failing thread checks stop retrying after max attempts", async () => {
    const prPath = "/repos/acme/web/pulls/11";
    standIn.setSubject(prPath, {
      html_url: "https://github.com/acme/web/pull/11",
      state: "open",
      merged: false,
    });
    await sync();

    standIn.setSubject(prPath, {
      html_url: "https://github.com/acme/web/pull/11",
      state: "closed",
      merged: true,
    });
    standIn.setScenario("/notifications", { status: 304 });
    standIn.setScenario("/notifications/threads/t_001", { status: 403 });

    // Advance well past exponential backoff on each poll across 5 failed attempts.
    let clock = NOW;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      clock += 7_200_000;
      process.env.GHN_NOW = String(clock);
      await sync();
    }

    expect(await syncStateValue("threadCheck:t_001")).toBeNull();
    const beforeSixth = standIn.requests.length;
    clock += 7_200_000;
    process.env.GHN_NOW = String(clock);
    await sync();
    const sixthChecks = standIn.requests
      .slice(beforeSixth)
      .filter((r) => r.path === "/notifications/threads/t_001");
    expect(sixthChecks).toHaveLength(0);
  });

  test("automatic syncs reuse the cached connection probe and throttle GraphQL on 304", async () => {
    // Initial full sync warms lastSyncAt, lastModified, lastSubjectRefreshAt, and probe cache
    // (beforeEach seeds an open issue subject so GraphQL runs whenever unthrottled).
    await sync();

    standIn.setScenario("/notifications", { status: 304 });

    // 5 minutes later (within the 15-minute GraphQL throttle window): an automatic
    // 304 sync skips both /user (if probe cache is warm) and /graphql.
    const tAuto1 = NOW + 5 * 60_000;
    process.env.GHN_NOW = String(tAuto1);
    const { GET: getConnection } = await import("@/app/api/connection/route");
    await getConnection(new Request("http://localhost/api/connection?fresh=1"));

    const beforeAuto1 = standIn.requests.length;
    const auto1 = await sync({ auto: true });
    expect(auto1).toMatchObject({ fresh: true, notModified: true, lastSyncAt: tAuto1 });
    const auto1Paths = standIn.requests.slice(beforeAuto1).map((r) => r.path);
    expect(auto1Paths).toEqual(["/notifications"]);

    // Manual sync inside the 15-minute window still probes /user fresh and runs GraphQL.
    const tManual = tAuto1 + 2 * 60_000;
    process.env.GHN_NOW = String(tManual);
    const beforeManual = standIn.requests.length;
    await sync();
    const manualPaths = standIn.requests.slice(beforeManual).map((r) => r.path);
    expect(manualPaths).toContain("/user");
    expect(manualPaths).toContain("/graphql");

    // Once 15 minutes pass since lastSubjectRefreshAt, an automatic 304 sync runs GraphQL again.
    const tAuto2 = tManual + 15 * 60_000;
    process.env.GHN_NOW = String(tAuto2);
    const beforeAuto2 = standIn.requests.length;
    await sync({ auto: true });
    const auto2Paths = standIn.requests.slice(beforeAuto2).map((r) => r.path);
    expect(auto2Paths).toContain("/graphql");
  });

  test("throttled automatic 304 syncs still drain due pending thread checks without GraphQL", async () => {
    await sync();
    expect(await row("t_001")).toMatchObject({ isRead: 0 });
    expect(await syncStateValue("lastSubjectRefreshAt")).toBe(String(NOW));

    // Queue a retryable REST thread check due after 1 minute, and mark the remote thread read.
    await db.insert(syncState).values({
      key: "threadCheck:t_001",
      value: JSON.stringify({ id: "t_001", attempts: 1, nextAttemptAt: NOW + 60_000 }),
    });
    standIn.setThreads(
      buildThreads(standIn.url).map((t) => (t.id === "t_001" ? { ...t, unread: false } : t))
    );
    standIn.setScenario("/notifications", { status: 304 });

    const tAuto = NOW + 5 * 60_000;
    process.env.GHN_NOW = String(tAuto);
    const beforeAuto = standIn.requests.length;
    await sync({ auto: true });

    const autoPaths = standIn.requests.slice(beforeAuto).map((r) => r.path);
    expect(autoPaths).not.toContain("/graphql");
    expect(autoPaths).toContain("/notifications/threads/t_001");
    expect(await row("t_001")).toMatchObject({ isRead: 1 });
    expect(await syncStateValue("threadCheck:t_001")).toBeNull();
    // Draining pending REST checks does not bump the GraphQL throttle timestamp.
    expect(await syncStateValue("lastSubjectRefreshAt")).toBe(String(NOW));
  });
});

describe("sync storage and query-plan optimizations (US5)", () => {
  test("readSubjectRetries and readPendingThreadChecks use PK range GLOB scans on sync_state", async () => {
    const syncStateSelects: Array<{ sql: string; prefix: string }> = [];
    const origPrepare = sqlite.prepare.bind(sqlite);
    const spy = vi.spyOn(sqlite, "prepare").mockImplementation((text: string) => {
      if (/from\s+"sync_state"/i.test(text) && /where/i.test(text)) {
        syncStateSelects.push({ sql: text, prefix: "" });
      }
      return origPrepare(text);
    });
    try {
      await readSubjectRetries(db);
      await applyActiveSubjectUpdates(
        db,
        TOKEN,
        { rowsById: new Map(), states: new Map(), checked: 0 },
        { now: NOW }
      );
    } finally {
      spy.mockRestore();
    }

    const prefixSelects = syncStateSelects.filter((entry) =>
      /\b(glob|like)\b/i.test(entry.sql)
    );
    expect(prefixSelects).toHaveLength(2);
    for (const [idx, entry] of prefixSelects.entries()) {
      const param = idx === 0 ? "subjectRetry:*" : "threadCheck:*";
      const plan = (
        sqlite.prepare(`EXPLAIN QUERY PLAN ${entry.sql}`).all(param) as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join("\n");
      expect(plan).toMatch(
        /SEARCH sync_state USING INDEX sqlite_autoindex_sync_state_1 \(key>\? AND key<\?\)/
      );
      expect(plan).not.toContain("SCAN sync_state");
    }
  });

  test("retryPendingSubjects batches notification lookups and stale deletes without N+1 queries", async () => {
    const staleRetries = Array.from({ length: 25 }, (_, i) => {
      const id = `stale_retry_${i}`;
      return {
        key: `subjectRetry:${id}`,
        value: JSON.stringify({
          thread: {
            id,
            unread: true,
            reason: "mention",
            updatedAt: NOW - 10_000,
            subjectTitle: `Stale ${i}`,
            subjectType: "PullRequest",
            subjectApiUrl: `https://api.github.com/repos/acme/web/pulls/${i + 1}`,
            repoFullName: "acme/web",
            repoOwnerLogin: "acme",
            repoHtmlUrl: "https://github.com/acme/web",
            threadUrl: `https://api.github.com/notifications/threads/${id}`,
          },
          attempts: 1,
          nextAttemptAt: NOW - 1_000,
        }),
      };
    });
    await db.insert(syncState).values(staleRetries);

    const notificationSelects: string[] = [];
    const execCalls: string[] = [];
    const origPrepare = sqlite.prepare.bind(sqlite);
    const origExec = sqlite.exec.bind(sqlite);
    const prepareSpy = vi.spyOn(sqlite, "prepare").mockImplementation((text: string) => {
      if (/from\s+"notifications"/i.test(text)) notificationSelects.push(text);
      return origPrepare(text);
    });
    const execSpy = vi.spyOn(sqlite, "exec").mockImplementation((text: string) => {
      execCalls.push(text);
      return origExec(text);
    });
    try {
      const res = await retryPendingSubjects(db, NOW, async () => ({
        ok: true,
        url: "https://github.com/acme/web/pull/1",
        state: "open",
        merged: false,
      }));
      expect(res.attempted).toBe(0);
    } finally {
      prepareSpy.mockRestore();
      execSpy.mockRestore();
    }

    expect(notificationSelects.length).toBeLessThanOrEqual(2);
    expect(execCalls.filter((s) => /^BEGIN/i.test(s))).toHaveLength(1);
    expect((await readSubjectRetries(db)).size).toBe(0);
  });

  test("readSyncStatus runs one sync_state query", async () => {
    await db.insert(syncState).values([
      { key: "lastSyncAt", value: String(NOW - 30_000) },
      { key: "pollIntervalSecs", value: "60" },
    ]);
    const syncStateSelects: string[] = [];
    const origPrepare = sqlite.prepare.bind(sqlite);
    const spy = vi.spyOn(sqlite, "prepare").mockImplementation((text: string) => {
      if (/from\s+"sync_state"/i.test(text)) syncStateSelects.push(text);
      return origPrepare(text);
    });
    try {
      const status = await readSyncStatus(db, NOW);
      expect(status.lastSyncAt).toBe(NOW - 30_000);
      expect(status.pollIntervalSecs).toBe(60);
      expect(status.stale).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(syncStateSelects).toHaveLength(1);
  });

  test("refreshUnreachableFlags queries DISTINCT repository_id without pulling every open notification", async () => {
    await db.insert(repositories).values({
      id: "gone--repo",
      fullName: "gone/repo",
      ownership: "watched",
      rhythm: "weekly",
      lastPromotedAt: null,
      nextDueAt: NOW + 86_400_000,
      unreachable: 0,
      createdAt: NOW - 10_000,
    });
    await db.insert(notifications).values({
      id: "live_gone_1",
      repositoryId: "gone--repo",
      subject: "Old issue",
      reason: "mention",
      createdAt: NOW - 5_000,
      isRead: 0,
      isDone: 0,
      localUnread: 0,
      prMerged: 0,
      sourceUrl: "https://github.com/gone/repo/issues/1",
    });

    const distinctSelects: string[] = [];
    const origPrepare = sqlite.prepare.bind(sqlite);
    const spy = vi.spyOn(sqlite, "prepare").mockImplementation((text: string) => {
      if (/select\s+distinct/i.test(text) && /"repository_id"/i.test(text) && /from\s+"notifications"/i.test(text)) {
        distinctSelects.push(text);
      }
      return origPrepare(text);
    });
    try {
      await sync({ full: true });
    } finally {
      spy.mockRestore();
    }
    expect(distinctSelects).toHaveLength(1);
  });

  test("post-drain healing chunks >250 succeeded queue IDs inside one write transaction", async () => {
    await db
      .insert(repositories)
      .values({
        id: "acme--web",
        fullName: "acme/web",
        ownership: "owned",
        rhythm: "immediate",
        lastPromotedAt: null,
        nextDueAt: null,
        unreachable: 0,
        createdAt: NOW - 10_000,
      })
      .onConflictDoNothing();
    await db.delete(notifications);
    const ids = Array.from({ length: 260 }, (_, i) => `heal_${String(i).padStart(3, "0")}`);
    await db.insert(notifications).values(
      ids.map((id, i) => ({
        id,
        repositoryId: "acme--web",
        subject: `Heal ${i}`,
        reason: "mention",
        createdAt: NOW - 10_000 - i,
        isRead: 0,
        isDone: 0,
        localUnread: 0,
        prMerged: 0,
        sourceUrl: "https://github.com/acme/web/issues/1",
      }))
    );
    await db.insert(writebackQueue).values(
      ids.map((threadId, i) => ({
        threadId,
        action: "done" as const,
        attempts: 0,
        createdAt: NOW - 5_000 + i,
      }))
    );
    // Pin lastSyncAt recent so POST /api/sync returns right after queue drain + heal.
    await db.insert(syncState).values([
      { key: "lastSyncAt", value: String(NOW - 5_000) },
      { key: "pollIntervalSecs", value: "60" },
    ]);

    const healUpdates: string[] = [];
    const origPrepare = sqlite.prepare.bind(sqlite);
    const spy = vi.spyOn(sqlite, "prepare").mockImplementation((text: string) => {
      if (/^\s*update\s+"notifications"\s+set\s+"is_done"/i.test(text)) {
        healUpdates.push(text);
      }
      return origPrepare(text);
    });
    try {
      await sync();
    } finally {
      spy.mockRestore();
    }

    expect(healUpdates).toHaveLength(2);
    const remainingOpen = (await db.select().from(notifications)).filter((r) => r.isDone === 0);
    expect(remainingOpen).toHaveLength(0);
  });
});
