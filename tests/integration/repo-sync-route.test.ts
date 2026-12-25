import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../support/db-client.node";
import { seedTestDataset } from "../support/fixtures";
import {
  startGitHubStandIn,
  type StandIn,
  type StandInThread,
} from "../support/github-stand-in";
import { withEnv } from "../support/test-env";
import { notifications, repositories, syncState, writebackQueue } from "@/db/schema";
import { clearThreadCache } from "@/lib/thread-preview-cache";

vi.mock("@/db/client", async () => {
  const mod = await import("../support/db-client.node");
  return { db: mod.db };
});

/**
 * `POST /api/repositories/[id]/sync`.
 *
 * Forces a full sync of a single repository directly against GitHub's
 * repository notifications endpoint without waiting on the global poll
 * window or touching unrelated repositories or global sync cursors.
 */

const NOW = Date.parse("2026-01-15T12:00:00Z");
const TOKEN = "test-token";

function buildThreads(baseUrl: string): StandInThread[] {
  return [
    {
      id: "t_web_1",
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
      url: `${baseUrl}/notifications/threads/t_web_1`,
    },
    {
      id: "t_web_2",
      unread: true,
      reason: "mention",
      updated_at: "2026-01-15T10:30:00Z",
      subject: {
        title: "Investigate slow query",
        type: "Issue",
        url: `${baseUrl}/repos/acme/web/issues/12`,
      },
      repository: {
        full_name: "acme/web",
        html_url: "https://github.com/acme/web",
        owner: { login: "acme" },
      },
      url: `${baseUrl}/notifications/threads/t_web_2`,
    },
    {
      id: "t_mine_1",
      unread: true,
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
      url: `${baseUrl}/notifications/threads/t_mine_1`,
    },
  ];
}

let standIn: StandIn;
let restoreEnv: (() => void) | null = null;

async function globalSync(payload: Record<string, unknown> = {}) {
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

async function repoForceSync(id: string) {
  const { POST } = await import("@/app/api/repositories/[id]/sync/route");
  const res = await POST(
    new Request(`http://localhost/api/repositories/${id}/sync`, { method: "POST" }),
    { params: Promise.resolve({ id }) }
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function row(id: string) {
  const rows = await db.select().from(notifications).where(eq(notifications.id, id));
  return rows[0];
}

async function syncStateValue(key: string): Promise<string | null> {
  const rows = await db.select().from(syncState).where(eq(syncState.key, key));
  return rows[0]?.value ?? null;
}

beforeAll(async () => {
  // Two threads per page so pagination on the repo endpoint is exercised too.
  standIn = await startGitHubStandIn({ token: TOKEN, perPage: 2 });
});

afterAll(async () => {
  await standIn.close();
});

beforeEach(async () => {
  standIn.reset();
  clearThreadCache();
  standIn.setThreads(buildThreads(standIn.url));
  standIn.setSubject("/repos/acme/web/pulls/11", {
    title: "Fix flaky login redirect",
    body: "Details.",
    state: "open",
    draft: false,
    merged: false,
    user: { login: "octo" },
    html_url: "https://github.com/acme/web/pull/11",
    head: { sha: "0123456789abcdef0123456789abcdef01234567" },
  });
  standIn.setSubject("/repos/acme/web/issues/12", {
    title: "Investigate slow query",
    body: "Details.",
    state: "open",
    draft: false,
    merged: false,
    user: { login: "octo" },
    html_url: "https://github.com/acme/web/issues/12",
    head: { sha: "0123456789abcdef0123456789abcdef01234567" },
  });
  standIn.setSubject("/repos/test-user/mine/issues/3", {
    title: "Bump dependency range",
    body: "Details.",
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

describe("POST /api/repositories/[id]/sync", () => {
  test("returns 404 for an unknown repository", async () => {
    const { status, body } = await repoForceSync("does--not--exist");
    expect(status).toBe(404);
    expect(body).toEqual({ error: "unknown repository" });
  });

  test("reports auth failure without calling GitHub when no token is configured", async () => {
    restoreEnv?.();
    restoreEnv = withEnv({
      GHN_TOKEN: "",
      GHN_API_BASE: standIn.url,
      GHN_NOW: String(NOW),
    });
    const { status, body } = await repoForceSync("acme--web");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      repositoryId: "acme--web",
      fullName: "acme/web",
      fresh: false,
      reason: "auth",
      retryable: true,
    });
    expect(standIn.requests).toHaveLength(0);
  });

  test("reports auth, rate_limited, and network errors cleanly", async () => {
    standIn.setScenario("/repos/acme/web/notifications", { status: 401 });
    expect((await repoForceSync("acme--web")).body).toMatchObject({
      fresh: false,
      reason: "auth",
      retryable: true,
    });

    standIn.setScenario("/repos/acme/web/notifications", {
      status: 403,
      rateLimitRemaining: 0,
    });
    expect((await repoForceSync("acme--web")).body).toMatchObject({
      fresh: false,
      reason: "rate_limited",
      retryable: true,
    });

    standIn.setScenario("/repos/acme/web/notifications", null);
    restoreEnv?.();
    restoreEnv = withEnv({
      GHN_TOKEN: TOKEN,
      GHN_API_BASE: "http://127.0.0.1:1",
      GHN_NOW: String(NOW),
    });
    expect((await repoForceSync("acme--web")).body).toMatchObject({
      fresh: false,
      reason: "network",
      retryable: true,
    });
  });

  test("bypasses the global poll window, reconciles only the target repo, and leaves global sync state untouched", async () => {
    await globalSync();
    expect(await syncStateValue("lastSyncAt")).toBe(String(NOW));
    expect(await syncStateValue("lastModified")).toBe("Fri, 16 Oct 2026 15:33:32 GMT");

    // Advance only 5s (well inside the 60s poll window). Remove t_web_2 and
    // t_mine_1 from GitHub, mark t_web_1 read, and add a new acme/web thread.
    process.env.GHN_NOW = String(NOW + 5_000);
    standIn.setThreads([
      {
        ...buildThreads(standIn.url)[0]!,
        unread: false,
        updated_at: "2026-01-15T12:00:02Z",
      },
      {
        id: "t_web_3",
        unread: true,
        reason: "assign",
        updated_at: "2026-01-15T12:00:04Z",
        subject: {
          title: "New web issue",
          type: "Issue",
          url: `${standIn.url}/repos/acme/web/issues/99`,
        },
        repository: {
          full_name: "acme/web",
          html_url: "https://github.com/acme/web",
          owner: { login: "acme" },
        },
        url: `${standIn.url}/notifications/threads/t_web_3`,
      },
    ]);
    standIn.setSubject("/repos/acme/web/issues/99", {
      title: "New web issue",
      body: "Fresh.",
      state: "open",
      draft: false,
      merged: false,
      user: { login: "octo" },
      html_url: "https://github.com/acme/web/issues/99",
    });

    const beforeReqs = standIn.requests.length;
    const { status, body } = await repoForceSync("acme--web");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      repositoryId: "acme--web",
      fullName: "acme/web",
      fresh: true,
      upserted: 2,
      markedDone: 1,
      unreachable: false,
    });

    // Hit the repo-scoped endpoint, not global /notifications.
    const paths = standIn.requests.slice(beforeReqs).map((r) => r.path);
    expect(paths).toContain("/repos/acme/web/notifications");
    expect(paths).not.toContain("/notifications");

    // Global sync cursors remain untouched so the next incremental sync won't miss other repos.
    expect(await syncStateValue("lastSyncAt")).toBe(String(NOW));
    expect(await syncStateValue("lastModified")).toBe("Fri, 16 Oct 2026 15:33:32 GMT");

    // Target repo reconciled: t_web_1 updated, t_web_2 marked done, t_web_3 inserted.
    expect(await row("t_web_1")).toMatchObject({ isRead: 1, isDone: 0 });
    expect(await row("t_web_2")).toMatchObject({ isDone: 1 });
    expect(await row("t_web_3")).toMatchObject({
      repositoryId: "acme--web",
      subject: "New web issue",
      isRead: 0,
      isDone: 0,
      sourceUrl: "https://github.com/acme/web/issues/99",
    });
    // Unrelated repository stayed completely untouched even though t_mine_1 was removed from stand-in.
    expect(await row("t_mine_1")).toMatchObject({ isDone: 0, isRead: 0 });
  });

  test("refreshes live PR merged and issue closed states for the target repository only", async () => {
    await globalSync();
    expect(await row("t_web_1")).toMatchObject({ subjectState: "open", prMerged: 0 });
    expect(await row("t_mine_1")).toMatchObject({ subjectState: "open" });

    // Merge acme/web PR #11 and close test-user/mine issue #3 without bumping updated_at.
    standIn.setSubject("/repos/acme/web/pulls/11", {
      title: "Fix flaky login redirect",
      body: "Merged.",
      state: "closed",
      draft: false,
      merged: true,
      user: { login: "octo" },
      html_url: "https://github.com/acme/web/pull/11",
    });
    standIn.setSubject("/repos/test-user/mine/issues/3", {
      title: "Bump dependency range",
      body: "Closed.",
      state: "closed",
      draft: false,
      merged: false,
      user: { login: "octo" },
      html_url: "https://github.com/test-user/mine/issues/3",
    });

    const { body } = await repoForceSync("acme--web");
    expect(body).toMatchObject({ fresh: true, subjectStatesUpdated: 1 });
    expect(await row("t_web_1")).toMatchObject({ subjectState: "closed", prMerged: 1 });
    // Other repo's subject was not queried or changed.
    expect(await row("t_mine_1")).toMatchObject({ subjectState: "open" });
  });

  test("preserves locally done and localUnread rows (invariants G2 and P2)", async () => {
    await globalSync();
    await db
      .update(notifications)
      .set({ isDone: 1 })
      .where(eq(notifications.id, "t_web_1"));
    await db
      .update(notifications)
      .set({ isDone: 0, isRead: 0, localUnread: 1 })
      .where(eq(notifications.id, "t_web_2"));

    // t_web_1 is still listed on GitHub; t_web_2 is absent from GitHub.
    standIn.setThreads([buildThreads(standIn.url)[0]!]);

    const { body } = await repoForceSync("acme--web");
    expect(body).toMatchObject({ fresh: true, markedDone: 0 });
    expect(await row("t_web_1")).toMatchObject({ isDone: 1 });
    expect(await row("t_web_2")).toMatchObject({ isDone: 0, isRead: 0, localUnread: 1 });
  });

  test("drains queued writebacks only for the target repository and protects failed read retries", async () => {
    await globalSync();
    await db.insert(writebackQueue).values([
      { threadId: "t_web_1", action: "done", attempts: 0, lastError: null, createdAt: NOW },
      { threadId: "t_web_2", action: "read", attempts: 0, lastError: null, createdAt: NOW },
      { threadId: "t_mine_1", action: "done", attempts: 0, lastError: null, createdAt: NOW },
    ]);
    await db.update(notifications).set({ isDone: 1 }).where(eq(notifications.id, "t_web_1"));
    await db.update(notifications).set({ isRead: 1 }).where(eq(notifications.id, "t_web_2"));

    // Fail the PATCH for t_web_2 so its read writeback stays queued.
    standIn.setScenario("/notifications/threads/t_web_2", { status: 500 });

    const { body } = await repoForceSync("acme--web");
    expect(body).toMatchObject({ fresh: true });

    const remaining = await db.select().from(writebackQueue);
    // t_web_1 drained; t_web_2 failed and stayed queued; t_mine_1 was untouched.
    expect(remaining.map((r) => r.threadId).sort()).toEqual(["t_mine_1", "t_web_2"]);
    // Local read on t_web_2 was re-applied despite GitHub still reporting unread: true.
    expect(await row("t_web_2")).toMatchObject({ isRead: 1 });
  });

  test("probes GitHub before draining queued writebacks so expired auth or offline errors do not burn retry attempts", async () => {
    await globalSync();
    await db.insert(writebackQueue).values({
      threadId: "t_web_1",
      action: "done",
      attempts: 0,
      lastError: null,
      createdAt: NOW,
    });
    await db.update(notifications).set({ isDone: 1 }).where(eq(notifications.id, "t_web_1"));

    // Expired credential fails the connection probe before any writeback runs.
    standIn.setScenario("/user", { status: 401 });
    const beforeAuth = standIn.requests.length;
    const authRes = await repoForceSync("acme--web");
    expect(authRes.body).toMatchObject({ fresh: false, reason: "auth", retryable: true });
    const authPaths = standIn.requests.slice(beforeAuth).map((r) => r.path);
    expect(authPaths).toEqual(["/user"]);
    const afterAuthQueue = await db.select().from(writebackQueue);
    expect(afterAuthQueue).toHaveLength(1);
    expect(afterAuthQueue[0]).toMatchObject({ threadId: "t_web_1", attempts: 0, lastError: null });

    // Unreachable GitHub also stops at the probe without burning retry attempts.
    standIn.setScenario("/user", null);
    restoreEnv?.();
    restoreEnv = withEnv({
      GHN_TOKEN: TOKEN,
      GHN_API_BASE: "http://127.0.0.1:1",
      GHN_NOW: String(NOW),
    });
    const netRes = await repoForceSync("acme--web");
    expect(netRes.body).toMatchObject({ fresh: false, reason: "network", retryable: true });
    const afterNetQueue = await db.select().from(writebackQueue);
    expect(afterNetQueue).toHaveLength(1);
    expect(afterNetQueue[0]).toMatchObject({ threadId: "t_web_1", attempts: 0, lastError: null });
  });

  test("marks the repository unreachable on 404 without wiping cached unread items, and revives it when reachable again", async () => {
    await globalSync();
    standIn.setScenario("/repos/acme/web/notifications", { status: 404 });
    standIn.setScenario("/repos/acme/web", { status: 404 });

    const failed = await repoForceSync("acme--web");
    expect(failed.status).toBe(200);
    expect(failed.body).toMatchObject({
      fresh: false,
      reason: "not_found",
      unreachable: true,
      retryable: false,
    });
    const [after404] = await db
      .select()
      .from(repositories)
      .where(eq(repositories.id, "acme--web"));
    expect(after404?.unreachable).toBe(1);
    // Cached notifications stay untouched until the user triages or runs a full sync.
    expect(await row("t_web_1")).toMatchObject({ isDone: 0 });

    // Once GitHub serves the repository again (even with 0 active threads), unreachable clears.
    standIn.setScenario("/repos/acme/web/notifications", null);
    standIn.setScenario("/repos/acme/web", null);
    standIn.setThreads([buildThreads(standIn.url)[2]!]);

    const recovered = await repoForceSync("acme--web");
    expect(recovered.body).toMatchObject({
      fresh: true,
      unreachable: false,
      markedDone: 2,
    });
    const [afterRecover] = await db
      .select()
      .from(repositories)
      .where(eq(repositories.id, "acme--web"));
    expect(afterRecover?.unreachable).toBe(0);
  });

  test("drops cached thread previews for the synced repository", async () => {
    await globalSync();
    const { GET } = await import("@/app/api/thread/route");
    const firstOpen = await GET(new Request("http://localhost/api/thread?id=t_web_1"));
    expect(firstOpen.status).toBe(200);
    const subjectReads = () =>
      standIn.requests.filter((r) => r.path === "/repos/acme/web/pulls/11").length;
    const countAfterFirst = subjectReads();

    // Cached preview avoids a second subject read.
    await GET(new Request("http://localhost/api/thread?id=t_web_1"));
    expect(subjectReads()).toBe(countAfterFirst);

    // Force sync drops the cached preview so the next open reads GitHub again.
    await repoForceSync("acme--web");
    await GET(new Request("http://localhost/api/thread?id=t_web_1"));
    expect(subjectReads()).toBeGreaterThan(countAfterFirst);
  });

  test("paginates across multiple pages on the repository notifications endpoint", async () => {
    await globalSync();
    const threeWebThreads: StandInThread[] = [1, 2, 3].map((num) => ({
      id: `t_page_${num}`,
      unread: true,
      reason: "subscribed",
      updated_at: `2026-01-15T11:0${num}:00Z`,
      subject: {
        title: `Paged issue #${num}`,
        type: "Issue",
        url: `${standIn.url}/repos/acme/web/issues/${100 + num}`,
      },
      repository: {
        full_name: "acme/web",
        html_url: "https://github.com/acme/web",
        owner: { login: "acme" },
      },
      url: `${standIn.url}/notifications/threads/t_page_${num}`,
    }));
    standIn.setThreads(threeWebThreads);
    const before = standIn.requests.length;
    const { body } = await repoForceSync("acme--web");
    expect(body).toMatchObject({ fresh: true, upserted: 3 });
    const repoRequests = standIn.requests
      .slice(before)
      .filter((r) => r.path === "/repos/acme/web/notifications");
    expect(repoRequests).toHaveLength(2);
    expect(await row("t_page_3")).toMatchObject({ subject: "Paged issue #3", isDone: 0 });
  });
});
