import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db, sqlite } from "../support/db-client.node";
import {
  startGitHubStandIn,
  type StandIn,
  type StandInRequest,
  type StandInThread,
} from "../support/github-stand-in";
import { withEnv } from "../support/test-env";
import { notifications, repositories, syncState, writebackQueue } from "@/db/schema";
import type { GhThread } from "@/lib/github";
import { drainQueue, enqueueWriteback } from "@/lib/queue";
import { applyActiveSubjectUpdates } from "@/lib/subject-states";
import { upsertThreads } from "@/lib/sync";

const ghShell = vi.hoisted(() => ({
  calls: [] as string[],
  token: "test-token",
}));

vi.mock("bun", () => ({
  $: (strings: TemplateStringsArray) => {
    ghShell.calls.push(strings.join(""));
    return {
      quiet() {
        return this;
      },
      nothrow() {
        return this;
      },
      async text() {
        return `${ghShell.token}\n`;
      },
    };
  },
}));

vi.mock("@/db/client", async () => {
  const mod = await import("../support/db-client.node");
  return { db: mod.db, sqlite: mod.sqlite };
});

/**
 * Sync performance contracts at the public `POST /api/sync` + `GET /api/notifications`
 * seam. Uses scripted stand-in latency plus deterministic request-count,
 * overlap, and peak-concurrency assertions so regressions are caught without
 * flaky wall-clock timers.
 */

const NOW = Date.parse("2026-01-15T12:00:00Z");
const TOKEN = "test-token";

let standIn: StandIn;
let restoreEnv: (() => void) | null = null;
let syncPost: (req: Request) => Promise<Response>;
let notificationsGet: (req: Request) => Promise<Response>;

function peakConcurrency(reqs: StandInRequest[]): number {
  const events: Array<{ t: number; delta: number }> = [];
  for (const r of reqs) {
    events.push({ t: r.startedAt, delta: 1 });
    events.push({ t: r.finishedAt, delta: -1 });
  }
  events.sort((a, b) => a.t - b.t || a.delta - b.delta);
  let cur = 0;
  let peak = 0;
  for (const e of events) {
    cur += e.delta;
    if (cur > peak) peak = cur;
  }
  return peak;
}

async function seedSkewedInbox(repoCount: number, totalSubjects: number) {
  const repoRows = Array.from({ length: repoCount }, (_, r) => ({
    id: `org--repo-${r}`,
    fullName: `org/repo-${r}`,
    ownership: "owned" as const,
    rhythm: "immediate" as const,
    lastPromotedAt: null,
    nextDueAt: null,
    snoozedUntil: null,
    pinned: 0,
    unreachable: 0,
    createdAt: NOW - 86_400_000,
  }));
  await db.insert(repositories).values(repoRows);

  // Skew distribution like a real inbox: first 8 repos hold ~18-30 items each,
  // remaining repos hold the tail (2-6 items each).
  const notifRows: Array<typeof notifications.$inferInsert> = [];
  let created = 0;
  for (let r = 0; r < repoCount && created < totalSubjects; r += 1) {
    const remainingRepos = repoCount - r;
    const remainingItems = totalSubjects - created;
    const target =
      remainingRepos === 1
        ? remainingItems
        : r < 8
          ? Math.min(remainingItems - (remainingRepos - 1), 24)
          : Math.ceil(remainingItems / remainingRepos);
    for (let j = 0; j < target && created < totalSubjects; j += 1) {
      const id = `live_${created}`;
      const isIssue = created % 10 === 0;
      const num = j + 1;
      notifRows.push({
        id,
        repositoryId: `org--repo-${r}`,
        subject: `${isIssue ? "Issue" : "PR"} #${num} in repo-${r}`,
        subjectType: isIssue ? "Issue" : "PullRequest",
        subjectState: "open",
        reason: "author",
        prMerged: 0,
        createdAt: NOW - 3_600_000 - created * 1000,
        githubUpdatedAt: NOW - 3_600_000 - created * 1000,
        isRead: 1,
        isDone: 0,
        localUnread: 0,
        sourceUrl: `https://github.com/org/repo-${r}/${isIssue ? "issues" : "pull"}/${num}`,
      });
      created += 1;
    }
  }
  await db.insert(notifications).values(notifRows);
  await db.insert(syncState).values([
    { key: "lastSyncAt", value: String(NOW - 120_000) },
    { key: "lastModified", value: "Thu, 15 Jan 2026 11:58:00 GMT" },
    { key: "pollIntervalSecs", value: "60" },
    { key: "seedReposPruned", value: "1" },
  ]);
  return notifRows;
}

async function postSync(payload: Record<string, unknown> = {}) {
  const res = await syncPost(
    new Request("http://localhost/api/sync", {
      method: "POST",
      body: JSON.stringify(payload),
    })
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

async function getNotifications(query = "") {
  const res = await notificationsGet(
    new Request(`http://localhost/api/notifications${query}`)
  );
  expect(res.status).toBe(200);
  return (await res.json()) as {
    mainFlow: Array<{ id: string; prMerged: boolean; subjectState: string | null; isRead: number }>;
    facets: { types: Array<{ value: string; count: number }> };
  };
}

beforeAll(async () => {
  standIn = await startGitHubStandIn({ token: TOKEN });
  syncPost = (await import("@/app/api/sync/route")).POST;
  notificationsGet = (await import("@/app/api/notifications/route")).GET;
});

afterAll(async () => {
  await standIn.close();
});

beforeEach(async () => {
  standIn.reset();
  ghShell.calls.length = 0;
  ghShell.token = TOKEN;
  restoreEnv = withEnv({
    GHN_TOKEN: TOKEN,
    GHN_API_BASE: standIn.url,
    GHN_NOW: String(NOW),
  });
  await db.delete(writebackQueue);
  await db.delete(syncState);
  await db.delete(notifications);
  await db.delete(repositories);
});

afterEach(() => {
  restoreEnv?.();
  restoreEnv = null;
});

describe("sync performance at realistic inbox scale", () => {
  test("450 active PRs/Issues across 64 repos refresh in <=6 balanced concurrent GraphQL calls with zero thread REST fan-out when unchanged", async () => {
    await seedSkewedInbox(64, 450);
    // Mark 2 PRs from different repos merged on GitHub while /notifications returns 304.
    standIn.setSubject("/repos/org/repo-0/pulls/2", {
      state: "closed",
      merged: true,
      html_url: "https://github.com/org/repo-0/pull/2",
    });
    standIn.setSubject("/repos/org/repo-40/pulls/1", {
      state: "closed",
      merged: true,
      html_url: "https://github.com/org/repo-40/pull/1",
    });
    standIn.setScenario("/notifications", { status: 304 });
    standIn.setDelay("/graphql", 80);

    const t0 = performance.now();
    const body = await postSync();
    const elapsedMs = performance.now() - t0;

    expect(body.fresh).toBe(true);
    const gqlReqs = standIn.requests.filter((r) => r.path === "/graphql");
    const threadReqs = standIn.requests.filter((r) => r.path.startsWith("/notifications/threads/"));

    expect(gqlReqs.length).toBeLessThanOrEqual(6);
    expect(peakConcurrency(gqlReqs)).toBeGreaterThanOrEqual(5);
    expect(threadReqs).toHaveLength(0);
    // Smoke bound: single wave of 80ms batches should finish well under 1.5s.
    expect(elapsedMs).toBeLessThan(1500);

    const inbox = await getNotifications("?type=merged");
    expect(inbox.facets.types.find((t) => t.value === "merged")?.count).toBe(2);
    expect(inbox.mainFlow.map((i) => i.prMerged)).toEqual([true, true]);
  });

  test("incremental sync overlaps /notifications and GraphQL subject fetches in parallel, discarding prefetched states if /notifications fails", async () => {
    await seedSkewedInbox(12, 120);
    standIn.setSubject("/repos/org/repo-0/pulls/2", {
      state: "closed",
      merged: true,
      html_url: "https://github.com/org/repo-0/pull/2",
    });
    standIn.setDelay("/notifications", 120);
    standIn.setDelay("/graphql", 120);
    standIn.setScenario("/notifications", { status: 304 });

    const okBody = await postSync();
    expect(okBody.fresh).toBe(true);

    const notifReq = standIn.requests.find((r) => r.path === "/notifications")!;
    const gqlReqs = standIn.requests.filter((r) => r.path === "/graphql");
    expect(gqlReqs.length).toBeGreaterThan(0);
    // GraphQL must begin before /notifications finishes, proving both legs overlap.
    const firstGqlStart = Math.min(...gqlReqs.map((r) => r.startedAt));
    expect(firstGqlStart).toBeLessThan(notifReq.finishedAt);

    // Safety check: when /notifications fails, prefetched GraphQL state changes must not be persisted.
    standIn.setSubject("/repos/org/repo-1/pulls/1", {
      state: "closed",
      merged: true,
      html_url: "https://github.com/org/repo-1/pull/1",
    });
    standIn.setScenario("/notifications", { status: 500 });
    process.env.GHN_NOW = String(NOW + 120_000);
    const errBody = await postSync();
    expect(errBody.fresh).toBe(false);

    const inbox = await getNotifications("?type=merged");
    // Only the PR merged during the successful sync is persisted, not repo-1/pull/1.
    expect(inbox.facets.types.find((t) => t.value === "merged")?.count).toBe(1);
  });

  test("mass merge caps per-thread REST reconciliation at 12 concurrent calls while preserving localUnread and handling 404/403", async () => {
    const seeded = await seedSkewedInbox(1, 30);
    // Keep all 30 seeded rows unread PullRequests (replace the 3 Issue rows for a uniform 30-PR batch).
    for (let i = 0; i < seeded.length; i += 1) {
      const row = seeded[i]!;
      const num = i + 1;
      await db
        .update(notifications)
        .set({
          subjectType: "PullRequest",
          isRead: 0,
          localUnread: i === 0 ? 1 : 0,
          sourceUrl: `https://github.com/org/repo-0/pull/${num}`,
        })
        .where(eq(notifications.id, row.id));
      standIn.setSubject(`/repos/org/repo-0/pulls/${num}`, {
        state: "closed",
        merged: true,
        html_url: `https://github.com/org/repo-0/pull/${num}`,
      });
    }

    // Thread 1 (live_1) is gone (404), thread 2 (live_2) returns 403, threads 3..29 are read on GitHub.
    const threads: StandInThread[] = seeded
      .filter((_, i) => i !== 1)
      .map((row, idx) => ({
        id: row.id,
        unread: false,
        reason: "author",
        updated_at: new Date(NOW - 30_000).toISOString(),
        subject: {
          title: row.subject,
          type: "PullRequest",
          url: `${standIn.url}/repos/org/repo-0/pulls/${idx + 1}`,
        },
        repository: {
          full_name: "org/repo-0",
          html_url: "https://github.com/org/repo-0",
          owner: { login: "org" },
        },
        url: `${standIn.url}/notifications/threads/${row.id}`,
      }));
    standIn.setThreads(threads);
    standIn.setScenario("/notifications/threads/live_2", { status: 403 });
    standIn.setScenario("/notifications", { status: 304 });
    standIn.setDelay("/notifications/threads/*", 60);

    const body = await postSync();
    expect(body.fresh).toBe(true);

    const threadReqs = standIn.requests.filter((r) => r.path.startsWith("/notifications/threads/"));
    expect(threadReqs.length).toBeLessThanOrEqual(12);
    expect(peakConcurrency(threadReqs)).toBeGreaterThanOrEqual(4);
    // localUnread row (live_0) is never fetched or cleared.
    expect(threadReqs.some((r) => r.path.endsWith("/live_0"))).toBe(false);

    const allMerged = await getNotifications("?type=merged&state=all");
    expect(allMerged.mainFlow).toHaveLength(30);
    expect(allMerged.mainFlow.find((i) => i.id === "live_0")?.isRead).toBe(0);
    expect(allMerged.mainFlow.find((i) => i.id === "live_2")?.prMerged).toBe(true);

    const doneOnly = await getNotifications("?state=done");
    expect(doneOnly.mainFlow.map((i) => i.id)).toEqual(["live_1"]);
  });

  test("POST /api/sync invokes the gh credential helper at most once per sync", async () => {
    await seedSkewedInbox(2, 10);
    standIn.setScenario("/notifications", { status: 304 });
    restoreEnv?.();
    restoreEnv = withEnv({
      GHN_TOKEN: undefined,
      GH_TOKEN: undefined,
      GITHUB_TOKEN: undefined,
      GHN_API_BASE: standIn.url,
      GHN_NOW: String(NOW),
    });

    const body = await postSync();
    expect(body.fresh).toBe(true);
    expect(ghShell.calls).toEqual(["gh auth token"]);
  });

  test("full sync avoids N+1 repository lookups when upserting 500 threads across 25 repos", async () => {
    const threads: StandInThread[] = Array.from({ length: 500 }, (_, i) => {
      const repoIdx = i % 25;
      const num = Math.floor(i / 25) + 1;
      return {
        id: `bulk_${i}`,
        unread: i % 2 === 0,
        reason: "subscribed",
        updated_at: new Date(NOW - 3_600_000 - i * 1000).toISOString(),
        subject: {
          title: `PR #${num}`,
          type: "PullRequest",
          url: `${standIn.url}/repos/org/repo-${repoIdx}/pulls/${num}`,
        },
        repository: {
          full_name: `org/repo-${repoIdx}`,
          html_url: `https://github.com/org/repo-${repoIdx}`,
          owner: { login: "org" },
        },
        url: `${standIn.url}/notifications/threads/bulk_${i}`,
      };
    });
    standIn.setThreads(threads);

    // First sync seeds the 500 threads; measure the subsequent full re-upsert.
    await postSync({ full: true });

    let repoSelectCount = 0;
    const origPrepare = sqlite.prepare.bind(sqlite);
    const spy = vi.spyOn(sqlite, "prepare").mockImplementation((sqlText: string) => {
      if (/^\s*select\b/i.test(sqlText) && /\bfrom\s+"?repositories"?/i.test(sqlText)) {
        repoSelectCount += 1;
      }
      return origPrepare(sqlText);
    });
    try {
      const t0 = performance.now();
      const res = await postSync({ full: true });
      const elapsedMs = performance.now() - t0;
      expect(res.fresh).toBe(true);
      expect(res.upserted).toBe(500);
      // Preloaded repo map means O(1) repository SELECTs (backfill + preload), not 500+.
      expect(repoSelectCount).toBeLessThanOrEqual(5);
      expect(elapsedMs).toBeLessThan(1500);
    } finally {
      spy.mockRestore();
    }
  });
});

/**
 * The sync's database write.
 *
 * A full sync of a large inbox used to read every notification row and
 * write one statement at a time, so a 10,000-row sync held the database for
 * most of a second in many small writes. The upsert now reads only the rows
 * the listing names, finishes every GitHub call first, and commits all of
 * its writes in one short transaction.
 */
describe("the sync's database write", () => {
  const T = NOW - 60_000;

  function ghThread(i: number, overrides: Partial<GhThread> = {}): GhThread {
    const repo = i % 40;
    return {
      id: `w_${i}`,
      unread: i % 3 !== 0,
      reason: "subscribed",
      updatedAt: T - i * 1000,
      subjectTitle: `Change ${i}`,
      subjectType: "PullRequest",
      subjectApiUrl: `https://api.github.com/repos/org/w-${repo}/pulls/${i}`,
      repoFullName: `org/w-${repo}`,
      repoOwnerLogin: "org",
      repoHtmlUrl: `https://github.com/org/w-${repo}`,
      threadUrl: `https://api.github.com/notifications/threads/w_${i}`,
      ...overrides,
    };
  }

  const resolved = async (thread: GhThread) => ({
    ok: true as const,
    url: `https://github.com/${thread.repoFullName}/pull/${thread.id}`,
    state: "open",
    merged: false,
  });

  /** Records every statement and transaction boundary, in order. */
  function trace() {
    const events: Array<{ kind: "sql" | "begin" | "commit" | "rollback"; text: string; at: number }> = [];
    const prepare = sqlite.prepare.bind(sqlite);
    const exec = sqlite.exec.bind(sqlite);
    const prepareSpy = vi.spyOn(sqlite, "prepare").mockImplementation((text: string) => {
      events.push({ kind: "sql", text, at: performance.now() });
      return prepare(text);
    });
    const execSpy = vi.spyOn(sqlite, "exec").mockImplementation((text: string) => {
      const kind = /^BEGIN/i.test(text)
        ? "begin"
        : /^COMMIT/i.test(text)
          ? "commit"
          : /^ROLLBACK/i.test(text)
            ? "rollback"
            : "sql";
      events.push({ kind, text, at: performance.now() });
      return exec(text);
    });
    return {
      events,
      restore() {
        prepareSpy.mockRestore();
        execSpy.mockRestore();
      },
    };
  }

  const isWrite = (text: string) => /^\s*(insert|update|delete)\b/i.test(text);

  test("only the listed rows are read, and every write commits in one transaction", async () => {
    const threads = Array.from({ length: 450 }, (_, i) => ghThread(i));
    await upsertThreads(db, threads.slice(0, 300), "org", NOW, resolved);

    const t = trace();
    try {
      const summary = await upsertThreads(db, threads, "org", NOW, resolved);
      expect(summary.upserted).toBe(450);
    } finally {
      t.restore();
    }
    const notificationReads = t.events.filter(
      (e) => e.kind === "sql" && /^\s*select\b/i.test(e.text) && /from "notifications"/i.test(e.text)
    );
    expect(notificationReads.length).toBeGreaterThan(0);
    for (const read of notificationReads) {
      expect(read.text).toMatch(/where "notifications"\."id" in \(/i);
    }
    expect(t.events.filter((e) => e.kind === "begin")).toHaveLength(1);
    expect(t.events.filter((e) => e.kind === "commit")).toHaveLength(1);
    const begin = t.events.findIndex((e) => e.kind === "begin");
    const commit = t.events.findIndex((e) => e.kind === "commit");
    const writes = t.events
      .map((e, index) => ({ ...e, index }))
      .filter((e) => e.kind === "sql" && isWrite(e.text));
    expect(writes.length).toBeGreaterThan(0);
    for (const write of writes) {
      expect(write.index).toBeGreaterThan(begin);
      expect(write.index).toBeLessThan(commit);
    }
  });

  test("GitHub is asked before the transaction starts", async () => {
    let inTransaction = false;
    const exec = sqlite.exec.bind(sqlite);
    const spy = vi.spyOn(sqlite, "exec").mockImplementation((text: string) => {
      if (/^BEGIN/i.test(text)) inTransaction = true;
      if (/^(COMMIT|ROLLBACK)/i.test(text)) inTransaction = false;
      return exec(text);
    });
    const askedDuringTransaction: string[] = [];
    try {
      await upsertThreads(
        db,
        Array.from({ length: 20 }, (_, i) => ghThread(i)),
        "org",
        NOW,
        async (thread) => {
          if (inTransaction) askedDuringTransaction.push(thread.id);
          return resolved(thread);
        }
      );
    } finally {
      spy.mockRestore();
    }
    expect(inTransaction).toBe(false);
    expect(askedDuringTransaction).toEqual([]);
  });

  test("a failed write leaves the inbox as it was", async () => {
    await upsertThreads(db, [ghThread(0)], "org", NOW, resolved);
    const before = await db.select().from(notifications);
    const reposBefore = await db.select().from(repositories);

    const prepare = sqlite.prepare.bind(sqlite);
    let updates = 0;
    const spy = vi.spyOn(sqlite, "prepare").mockImplementation((text: string) => {
      if (/^\s*update "notifications"/i.test(text) && ++updates >= 1) {
        throw new Error("disk I/O error");
      }
      return prepare(text);
    });
    try {
      await expect(
        upsertThreads(
          db,
          [ghThread(0, { subjectTitle: "Renamed", updatedAt: T + 5_000 }), ghThread(1), ghThread(2)],
          "org",
          NOW,
          resolved
        )
      ).rejects.toThrow(/disk I\/O error/);
    } finally {
      spy.mockRestore();
    }
    expect(await db.select().from(notifications)).toEqual(before);
    expect(await db.select().from(repositories)).toEqual(reposBefore);
  });

  test("a row marked done while GitHub answered stays done and untouched", async () => {
    await upsertThreads(db, [ghThread(0)], "org", NOW, resolved);
    await upsertThreads(
      db,
      [ghThread(0, { subjectTitle: "Renamed", updatedAt: T + 5_000 })],
      "org",
      NOW,
      async (thread) => {
        await db.update(notifications).set({ isDone: 1 }).where(eq(notifications.id, "w_0"));
        return resolved(thread);
      }
    );
    const [row] = await db.select().from(notifications).where(eq(notifications.id, "w_0"));
    expect(row).toMatchObject({ isDone: 1, subject: "Change 0" });
  });

  test("a row marked unread while GitHub answered stays unread", async () => {
    await upsertThreads(db, [ghThread(0, { unread: false })], "org", NOW, resolved);
    await upsertThreads(
      db,
      [ghThread(0, { unread: false, updatedAt: T + 5_000 })],
      "org",
      NOW,
      async (thread) => {
        await db
          .update(notifications)
          .set({ isRead: 0, localUnread: 1 })
          .where(eq(notifications.id, "w_0"));
        return resolved(thread);
      }
    );
    const [row] = await db.select().from(notifications).where(eq(notifications.id, "w_0"));
    expect(row).toMatchObject({ isRead: 0, localUnread: 1 });
  });

  test("a failed lookup's retry is recorded in the same transaction", async () => {
    const t = trace();
    try {
      await upsertThreads(db, [ghThread(0)], "org", NOW, async (thread) => ({
        ok: false as const,
        url: `https://github.com/${thread.repoFullName}/pull/0`,
        state: null,
        merged: null,
      }));
    } finally {
      t.restore();
    }
    const [retry] = await db.select().from(syncState);
    expect(retry?.key).toBe("subjectRetry:w_0");
    const begin = t.events.findIndex((e) => e.kind === "begin");
    const commit = t.events.findIndex((e) => e.kind === "commit");
    const retryWrite = t.events.findIndex(
      (e) => e.kind === "sql" && /^\s*insert into "sync_state"/i.test(e.text)
    );
    expect(retryWrite).toBeGreaterThan(begin);
    expect(retryWrite).toBeLessThan(commit);
  });

  test("2,000 changed rows commit in under 100 ms", async () => {
    const threads = Array.from({ length: 2_000 }, (_, i) => ghThread(i));
    await upsertThreads(db, threads, "org", NOW, resolved);
    const changed = threads.map((thread) => ({ ...thread, updatedAt: thread.updatedAt + 30_000 }));

    const t = trace();
    try {
      await upsertThreads(db, changed, "org", NOW, resolved);
    } finally {
      t.restore();
    }
    const begin = t.events.find((e) => e.kind === "begin")!;
    const commit = t.events.find((e) => e.kind === "commit")!;
    expect(commit.at - begin.at).toBeLessThan(100);
  });

  test("a first sync of 2,000 new rows commits in under 100 ms with one insert statement", async () => {
    const threads = Array.from({ length: 2_000 }, (_, i) => ghThread(i));
    const t = trace();
    try {
      await upsertThreads(db, threads, "org", NOW, resolved);
    } finally {
      t.restore();
    }
    const begin = t.events.find((e) => e.kind === "begin")!;
    const commit = t.events.find((e) => e.kind === "commit")!;
    expect(commit.at - begin.at).toBeLessThan(100);
    // One prepared statement runs per row; the SQL is not rebuilt per batch.
    const inserts = t.events.filter(
      (e) => e.kind === "sql" && /^\s*insert into "notifications"/i.test(e.text)
    );
    expect(inserts).toHaveLength(1);
    expect(await db.$count(notifications)).toBe(2_000);
  });
});

/**
 * The other sync writes that used to commit statement by statement: the
 * queue drain's results and the subject states. GitHub answers first; the
 * writes then commit together.
 */
describe("the drain and subject refresh writes", () => {
  /** Every write statement and transaction boundary, in order. */
  function traceWrites() {
    const events: string[] = [];
    const prepare = sqlite.prepare.bind(sqlite);
    const exec = sqlite.exec.bind(sqlite);
    const prepareSpy = vi.spyOn(sqlite, "prepare").mockImplementation((text: string) => {
      if (/^\s*(insert|update|delete)\b/i.test(text)) events.push(text);
      return prepare(text);
    });
    const execSpy = vi.spyOn(sqlite, "exec").mockImplementation((text: string) => {
      if (/^(BEGIN|COMMIT|ROLLBACK)/i.test(text)) events.push(text.split(" ")[0]!.toUpperCase());
      return exec(text);
    });
    return {
      events,
      restore() {
        prepareSpy.mockRestore();
        execSpy.mockRestore();
      },
      /** Writes that ran outside any transaction. */
      outside() {
        let open = false;
        const loose: string[] = [];
        for (const event of events) {
          if (event === "BEGIN") open = true;
          else if (event === "COMMIT" || event === "ROLLBACK") open = false;
          else if (!open) loose.push(event);
        }
        return loose;
      },
    };
  }

  async function seedPulls(count: number) {
    await db.insert(repositories).values({
      id: "acme--web",
      fullName: "acme/web",
      ownership: "owned",
      rhythm: "immediate",
      createdAt: NOW,
    });
    await db.insert(notifications).values(
      Array.from({ length: count }, (_, i) => ({
        id: `p_${i}`,
        repositoryId: "acme--web",
        subject: `PR ${i}`,
        subjectType: "PullRequest",
        subjectState: "open",
        reason: "author",
        createdAt: NOW - i,
        githubUpdatedAt: NOW - i,
        isRead: 0,
        sourceUrl: `https://github.com/acme/web/pull/${i + 1}`,
      }))
    );
  }

  test("a drain commits its results in one transaction", async () => {
    await seedPulls(6);
    for (let i = 0; i < 6; i += 1) await enqueueWriteback(db, `p_${i}`, "done", null, NOW);
    const t = traceWrites();
    let result;
    try {
      result = await drainQueue(db, async (threadId) =>
        Number(threadId.slice(2)) % 2 === 0
          ? { ok: true as const, data: undefined }
          : { ok: false as const, reason: "network", status: 500 }
      );
    } finally {
      t.restore();
    }
    expect(result).toMatchObject({ processed: 6, succeeded: 3, failed: 3 });
    expect(t.events.filter((e) => e === "BEGIN")).toHaveLength(1);
    expect(t.outside()).toEqual([]);
    const left = await db.select().from(writebackQueue);
    expect(left.map((r) => r.threadId).sort()).toEqual(["p_1", "p_3", "p_5"]);
    expect(left.every((r) => r.attempts === 1 && r.lastError === "network")).toBe(true);
  });

  test("a push withdrawn while GitHub answered is not reported as done", async () => {
    await seedPulls(2);
    await enqueueWriteback(db, "p_0", "done", null, NOW);
    await enqueueWriteback(db, "p_1", "done", null, NOW);
    const result = await drainQueue(db, async (threadId) => {
      // Marking the item unread drops its queued push.
      if (threadId === "p_1") await db.delete(writebackQueue).where(eq(writebackQueue.threadId, "p_1"));
      return { ok: true as const, data: undefined };
    });
    expect(result.succeededItems).toEqual([{ threadId: "p_0", action: "done" }]);
  });

  test("subject state changes and thread checks commit in transactions", async () => {
    await seedPulls(4);
    const rowsById = new Map(
      Array.from({ length: 4 }, (_, i) => [
        `p_${i}`,
        {
          id: `p_${i}`,
          subjectType: "PullRequest",
          subjectState: "open",
          prMerged: 0,
          isRead: 0,
          localUnread: 0,
          sourceUrl: `https://github.com/acme/web/pull/${i + 1}`,
        },
      ])
    );
    const states = new Map(
      [...rowsById.keys()].map((id) => [id, { state: "closed" as const, merged: true }])
    );
    const t = traceWrites();
    let result;
    try {
      result = await applyActiveSubjectUpdates(
        db,
        TOKEN,
        { rowsById, states, checked: 4 },
        { now: NOW, maxThreadChecks: 2 }
      );
    } finally {
      t.restore();
    }
    expect(result.updated).toBe(4);
    expect(t.outside()).toEqual([]);
    expect(t.events.filter((e) => e === "BEGIN").length).toBeLessThanOrEqual(2);
    const rows = await db.select().from(notifications);
    expect(rows.every((r) => r.prMerged === 1 && r.subjectState === "closed")).toBe(true);
    // Two checks ran against the stand-in, two wait for the next sync.
    const waiting = (await db.select().from(syncState)).filter((r) => r.key.startsWith("threadCheck:"));
    expect(waiting.map((r) => r.key).sort()).toEqual(["threadCheck:p_2", "threadCheck:p_3"]);
  });
});
