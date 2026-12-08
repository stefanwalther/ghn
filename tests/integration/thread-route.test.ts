import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../support/db-client.node";
import { seedTestDataset } from "../support/fixtures";
import { startGitHubStandIn, type StandIn } from "../support/github-stand-in";
import { withEnv } from "../support/test-env";
import { notifications, syncState } from "@/db/schema";
import { fetchCheckSummary } from "@/lib/github";
import { buildSeedNotifications, seedSubjectPath } from "@/lib/seed-data";

vi.mock("@/db/client", async () => {
  const mod = await import("../support/db-client.node");
  return { db: mod.db };
});

/**
 * `GET /api/thread` and `POST /api/thread/sync`.
 *
 * The drawer shows the subject, the comments and the check summary of one
 * notification. The global fetch is guarded here as well, because the check
 * summary and the workflow runs do not follow `GHN_API_BASE`. The guard is
 * what keeps this file away from the real GitHub service, and the blocked
 * list is asserted so the gap stays visible.
 */

const NOW = Date.parse("2026-01-15T12:00:00Z");
const TOKEN = "test-token";
const SHA = "0123456789abcdef0123456789abcdef01234567";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const blocked: string[] = [];
const realFetch = globalThis.fetch;

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

beforeAll(() => {
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    const url = urlOf(input);
    let host = "";
    try {
      host = new URL(url).hostname;
    } catch {
      host = "";
    }
    if (!LOOPBACK.has(host)) {
      blocked.push(url);
      throw new Error(`network access blocked: ${url}`);
    }
    return realFetch(input, init);
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

let standIn: StandIn;
let restoreEnv: (() => void) | null = null;

interface ThreadPayload {
  title: string;
  body: string | null;
  state: string | null;
  authorLogin: string | null;
  htmlUrl: string;
  draft: boolean | null;
  merged: boolean | null;
  headSha: string | null;
  comments: Array<{ authorLogin: string; body: string; createdAt: number }>;
  checks: { state: string; passing: number; total: number } | null;
  runs: Array<Record<string, unknown>>;
}

async function openThread(id: string): Promise<ThreadPayload> {
  const { GET } = await import("@/app/api/thread/route");
  const res = await GET(new Request(`http://localhost/api/thread?id=${id}`));
  expect(res.status).toBe(200);
  return (await res.json()) as ThreadPayload;
}

async function syncThread(payload: unknown) {
  const { POST } = await import("@/app/api/thread/sync/route");
  const res = await POST(
    new Request("http://localhost/api/thread/sync", {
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
  blocked.length = 0;
  standIn.reset();
  standIn.setSubject("/repos/acme/web/pulls/1", {
    title: "Fix flaky login redirect",
    body: "The redirect races the session load.",
    state: "closed",
    draft: false,
    merged: true,
    user: { login: "octo" },
    html_url: "https://github.com/acme/web/pull/1",
    head: { sha: SHA },
  });
  standIn.setSubject("/repos/acme/api/issues/1", {
    title: "Bump dependency range",
    body: "Bumps the range.",
    state: "open",
    draft: false,
    merged: false,
    user: { login: "octo" },
    html_url: "https://github.com/acme/api/issues/1",
    head: { sha: SHA },
  });
  restoreEnv = withEnv({
    GHN_TOKEN: TOKEN,
    GHN_API_BASE: standIn.url,
    GHN_NOW: String(NOW),
  });
  await db.delete(notifications);
  // The sync state has to be cleared as well, so a check that writes it
  // cannot leak into the next one.
  await db.delete(syncState);
  await seedTestDataset(db, NOW);
});

afterEach(() => {
  restoreEnv?.();
  restoreEnv = null;
});

describe("GET /api/thread", () => {
  test("a missing id is refused", async () => {
    const { GET } = await import("@/app/api/thread/route");
    const res = await GET(new Request("http://localhost/api/thread"));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "missing id" });
  });

  test("an unknown notification is not found", async () => {
    const { GET } = await import("@/app/api/thread/route");
    const res = await GET(new Request("http://localhost/api/thread?id=nope"));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not found" });
  });

  test("without a credential the drawer reports an auth failure", async () => {
    restoreEnv?.();
    restoreEnv = withEnv({
      GHN_TOKEN: "",
      GHN_API_BASE: standIn.url,
      GHN_NOW: String(NOW),
    });
    const { GET } = await import("@/app/api/thread/route");
    const res = await GET(new Request("http://localhost/api/thread?id=n_001"));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "auth" });
    expect(blocked).toEqual([]);
  });

  test("the payload comes from the stand-in", async () => {
    const payload = await openThread("n_001");
    expect(payload.title).toBe("Fix flaky login redirect");
    expect(payload.body).toBe("The redirect races the session load.");
    expect(payload.state).toBe("closed");
    expect(payload.authorLogin).toBe("octo");
    expect(payload.htmlUrl).toBe("https://github.com/acme/web/pull/1");
    expect(payload.draft).toBe(false);
    expect(payload.merged).toBe(true);
    expect(payload.headSha).toBe(SHA);
  });

  test("the comments come from the stand-in", async () => {
    const payload = await openThread("n_001");
    expect(payload.comments).toEqual([
      {
        authorLogin: "octo",
        body: "Looks good to me.",
        createdAt: Date.parse("2026-01-15T10:00:00Z"),
      },
    ]);
  });

  test("an issue has no check summary and needs nothing outside the loopback", async () => {
    const payload = await openThread("n_002");
    expect(payload.title).toBe("Bump dependency range");
    expect(payload.state).toBe("open");
    expect(payload.checks).toBeNull();
    expect(blocked).toEqual([]);
  });

  test("a pull request asks for a check summary outside the api base", async () => {
    // The check summary probes the commit status and the check runs, and
    // both of them use the base the rest of the application uses.
    const payload = await openThread("n_001");
    expect(payload.checks).toEqual({ state: "success", passing: 2, total: 2 });
    expect(blocked).toEqual([]);
  });

  test("the check summary reads the stand-in when the caller names the base", async () => {
    const summary = await fetchCheckSummary(TOKEN, {
      owner: "acme",
      repo: "web",
      sha: SHA,
      apiBase: standIn.url,
    });
    expect(summary).toEqual({ state: "success", passing: 2, total: 2 });
    expect(blocked).toEqual([]);
  });

  test("a check suite lists the workflow runs", async () => {
    await db.insert(notifications).values({
      id: "cs_001",
      repositoryId: "acme--web",
      subject: "CI workflow run failed for main branch",
      subjectType: "CheckSuite",
      subjectState: null,
      reason: "ci_failed",
      createdAt: NOW - 3600 * 1000,
      githubUpdatedAt: null,
      isRead: 0,
      isDone: 0,
      localUnread: 0,
      sourceUrl: "https://github.com/acme/web",
    });
    const { GET } = await import("@/app/api/thread/route");
    const res = await GET(new Request("http://localhost/api/thread?id=cs_001"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      content: null;
      comments: unknown[];
      checks: null;
      runs: unknown[];
    };
    expect(body.content).toBeNull();
    expect(body.comments).toEqual([]);
    expect(body.checks).toBeNull();
    // The workflow runs are read from the same base as everything else.
    expect(body.runs).toEqual([
      {
        name: "CI",
        htmlUrl: "https://github.com/acme/web/actions/runs/1",
        status: "completed",
        conclusion: "success",
        branch: "main",
        createdAt: Date.parse("2026-01-15T09:00:00Z"),
      },
    ]);
    expect(blocked).toEqual([]);
  });
});

describe("GET /api/thread speed", () => {
  const SUBJECT = "/repos/acme/web/pulls/1";
  const COMMENTS = "/repos/acme/web/issues/1/comments";
  const reads = (path: string) => standIn.requests.filter((r) => r.path === path);

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test("the subject and its comments are read at the same time", async () => {
    standIn.setDelay(SUBJECT, 150);
    standIn.setDelay(COMMENTS, 150);
    const payload = await openThread("n_001");
    expect(payload.title).toBe("Fix flaky login redirect");
    expect(payload.comments).toHaveLength(1);

    const [subject] = reads(SUBJECT);
    const [comments] = reads(COMMENTS);
    expect(subject && comments).toBeTruthy();
    // Each read started before the other one answered.
    expect(comments!.startedAt).toBeLessThan(subject!.finishedAt);
    expect(subject!.startedAt).toBeLessThan(comments!.finishedAt);
    // The checks need the head commit, so they follow the subject.
    const status = standIn.requests.find((r) => r.path.endsWith(`/commits/${SHA}/status`));
    expect(status!.startedAt).toBeGreaterThanOrEqual(subject!.finishedAt);
  });

  test("a missing subject is a fetch failure even when the comments load", async () => {
    standIn.setScenario(SUBJECT, { status: 404 });
    const { GET } = await import("@/app/api/thread/route");
    const res = await GET(new Request("http://localhost/api/thread?id=n_001"));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "fetch_failed" });
  });

  test("a second open within a minute is served from the cache", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    await openThread("n_001");
    const first = standIn.requests.length;
    expect(first).toBeGreaterThan(0);

    vi.setSystemTime(start + 59_999);
    const again = await openThread("n_001");
    expect(again.title).toBe("Fix flaky login redirect");
    expect(standIn.requests).toHaveLength(first);

    vi.setSystemTime(start + 60_000);
    await openThread("n_001");
    expect(standIn.requests.length).toBeGreaterThan(first);
  });

  test("a failed preview is not cached", async () => {
    standIn.setScenario(SUBJECT, { status: 500 });
    const { GET } = await import("@/app/api/thread/route");
    const failed = await GET(new Request("http://localhost/api/thread?id=n_001"));
    expect(failed.status).toBe(502);

    standIn.setScenario(SUBJECT, null);
    const payload = await openThread("n_001");
    expect(payload.title).toBe("Fix flaky login redirect");
  });

  test("a read that times out is a fetch failure", async () => {
    // Every read's timeout has already fired.
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort());
    const { GET } = await import("@/app/api/thread/route");
    const res = await GET(new Request("http://localhost/api/thread?id=n_001"));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "fetch_failed" });
  });
});

describe("GET /api/thread Dependabot URL repair", () => {
  test("repairs a legacy repository URL through the subject snapshot", async () => {
    const id = "alert_legacy";
    const path = "/repos/acme/web/dependabot/alerts/34";
    const htmlUrl = "https://github.com/acme/web/security/dependabot/34";
    await db.insert(notifications).values({
      id,
      repositoryId: "acme--web",
      subject: "Upgrade vulnerable dependency",
      subjectType: "RepositoryDependabotAlertsThread",
      subjectState: null,
      reason: "security_alert",
      createdAt: NOW,
      isRead: 0,
      isDone: 0,
      sourceUrl: "https://github.com/acme/web",
    });
    standIn.setThreads([{
      id,
      unread: true,
      reason: "security_alert",
      updated_at: new Date(NOW).toISOString(),
      subject: {
        title: "Upgrade vulnerable dependency",
        type: "RepositoryDependabotAlertsThread",
        url: `${standIn.url}${path}`,
      },
      repository: {
        full_name: "acme/web",
        html_url: "https://github.com/acme/web",
        owner: { login: "acme" },
      },
      url: `${standIn.url}/notifications/threads/${id}`,
    }]);
    standIn.setScenario(path, {
      status: 200,
      body: {
        number: 34,
        state: "open",
        html_url: htmlUrl,
        dependency: { package: { ecosystem: "npm", name: "example-package" } },
      },
    });

    const { GET } = await import("@/app/api/thread/route");
    const response = await GET(new Request(`http://localhost/api/thread?id=${id}`));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      content: null,
      alert: { number: 34, state: "open", htmlUrl, packageName: "example-package" },
    });
    const rows = await db.select().from(notifications).where(eq(notifications.id, id));
    expect(rows[0]).toMatchObject({ sourceUrl: htmlUrl, subjectState: null, prMerged: 0 });
    expect(standIn.requests.map((request) => request.path)).toEqual([
      `/notifications/threads/${id}`,
      path,
      path,
    ]);

    // A subsequent open uses the repaired URL without fetching the thread.
    const nextResponse = await GET(new Request(`http://localhost/api/thread?id=${id}`));
    expect(nextResponse.status).toBe(200);
    expect(standIn.requests.filter((request) => request.path === `/notifications/threads/${id}`)).toHaveLength(1);
    expect(blocked).toEqual([]);
  });
});

describe("GET /api/thread for releases", () => {
  const RELEASE_PAYLOAD = {
    tag_name: "v9.9.9",
    name: "Release v9.9.9",
    body: "The redirect races the session load.",
    draft: false,
    prerelease: true,
    author: { login: "github-actions" },
    html_url: "https://github.com/acme/web/releases/tag/v9.9.9",
    published_at: "2026-01-14T12:00:00Z",
    created_at: "2026-01-14T11:00:00Z",
    target_commitish: "4cb6945",
    assets: [
      {
        name: "nightly-mac.yml",
        size: 786,
        browser_download_url:
          "https://github.com/acme/web/releases/download/v9.9.9/nightly-mac.yml",
      },
    ],
  };

  async function insertReleaseRow(
    id: string,
    sourceUrl: string,
    subject = "Release v9.9.9"
  ) {
    await db.insert(notifications).values({
      id,
      repositoryId: "acme--web",
      subject,
      subjectType: "Release",
      subjectState: null,
      reason: "subscribed",
      createdAt: NOW - 3600 * 1000,
      githubUpdatedAt: null,
      isRead: 0,
      isDone: 0,
      localUnread: 0,
      sourceUrl,
    });
  }

  test("a release resolves through the stored tag url", async () => {
    await insertReleaseRow("rel_001", "https://github.com/acme/web/releases/tag/v9.9.9");
    standIn.setSubject("/repos/acme/web/releases/tags/v9.9.9", RELEASE_PAYLOAD);
    const { GET } = await import("@/app/api/thread/route");
    const res = await GET(new Request("http://localhost/api/thread?id=rel_001"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      content: null;
      comments: unknown[];
      checks: null;
      runs: unknown[];
      release: Record<string, unknown>;
    };
    expect(body.content).toBeNull();
    expect(body.comments).toEqual([]);
    expect(body.checks).toBeNull();
    expect(body.runs).toEqual([]);
    expect(body.release).toEqual({
      name: "Release v9.9.9",
      tagName: "v9.9.9",
      body: "The redirect races the session load.",
      draft: false,
      prerelease: true,
      authorLogin: "github-actions",
      publishedAt: Date.parse("2026-01-14T12:00:00Z"),
      htmlUrl: "https://github.com/acme/web/releases/tag/v9.9.9",
      targetRef: "4cb6945",
      assets: [
        {
          name: "nightly-mac.yml",
          size: 786,
          downloadUrl:
            "https://github.com/acme/web/releases/download/v9.9.9/nightly-mac.yml",
        },
      ],
    });
    expect(blocked).toEqual([]);
  });

  test("the live thread url wins over the stored tag url", async () => {
    await insertReleaseRow("rel_002", "https://github.com/acme/web/releases/tag/v1.0.0");
    standIn.setSubject("/repos/acme/web/releases/tags/v1.0.0", {
      ...RELEASE_PAYLOAD,
      tag_name: "v1.0.0",
    });
    standIn.setSubject("/repos/acme/web/releases/777", {
      ...RELEASE_PAYLOAD,
      tag_name: "v2.0.0",
    });
    standIn.setThreads([
      {
        id: "rel_002",
        unread: true,
        reason: "subscribed",
        updated_at: new Date(NOW - 3600 * 1000).toISOString(),
        subject: {
          title: "Release v2.0.0",
          type: "Release",
          url: `${standIn.url}/repos/acme/web/releases/777`,
        },
        repository: {
          full_name: "acme/web",
          html_url: "https://github.com/acme/web",
          owner: { login: "acme" },
        },
        url: `${standIn.url}/notifications/threads/rel_002`,
      },
    ]);
    const { GET } = await import("@/app/api/thread/route");
    const res = await GET(new Request("http://localhost/api/thread?id=rel_002"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { release: { tagName: string } };
    expect(body.release.tagName).toBe("v2.0.0");
    expect(blocked).toEqual([]);
  });

  test("the tag read is reused when the live thread names the same release", async () => {
    await insertReleaseRow("rel_006", "https://github.com/acme/web/releases/tag/v9.9.9");
    standIn.setSubject("/repos/acme/web/releases/tags/v9.9.9", {
      ...RELEASE_PAYLOAD,
      url: `${standIn.url}/repos/acme/web/releases/555`,
    });
    standIn.setThreads([
      {
        id: "rel_006",
        unread: true,
        reason: "subscribed",
        updated_at: new Date(NOW - 3600 * 1000).toISOString(),
        subject: {
          title: "Release v9.9.9",
          type: "Release",
          url: `${standIn.url}/repos/acme/web/releases/555`,
        },
        repository: {
          full_name: "acme/web",
          html_url: "https://github.com/acme/web",
          owner: { login: "acme" },
        },
        url: `${standIn.url}/notifications/threads/rel_006`,
      },
    ]);
    standIn.setDelay("/notifications/threads/rel_006", 150);
    standIn.setDelay("/repos/acme/web/releases/tags/v9.9.9", 150);
    const { GET } = await import("@/app/api/thread/route");
    const res = await GET(new Request("http://localhost/api/thread?id=rel_006"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { release: { tagName: string } };
    expect(body.release.tagName).toBe("v9.9.9");
    // The thread and the tag were read together; the by-id read was skipped.
    const thread = standIn.requests.find((r) => r.path === "/notifications/threads/rel_006");
    const byTag = standIn.requests.find((r) => r.path === "/repos/acme/web/releases/tags/v9.9.9");
    expect(byTag!.startedAt).toBeLessThan(thread!.finishedAt);
    expect(standIn.requests.some((r) => r.path === "/repos/acme/web/releases/555")).toBe(false);
  });

  test("a release without any address is unavailable", async () => {
    await insertReleaseRow("rel_003", "https://github.com/acme/web/releases");
    const { GET } = await import("@/app/api/thread/route");
    const res = await GET(new Request("http://localhost/api/thread?id=rel_003"));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "preview_unavailable" });
    expect(blocked).toEqual([]);
  });

  test("a deleted release reports a fetch failure", async () => {
    await insertReleaseRow("rel_004", "https://github.com/acme/web/releases/tag/v9.9.9");
    standIn.setScenario("/repos/acme/web/releases/tags/v9.9.9", { status: 404 });
    const { GET } = await import("@/app/api/thread/route");
    const res = await GET(new Request("http://localhost/api/thread?id=rel_004"));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "fetch_failed" });
    expect(blocked).toEqual([]);
  });

  test("draft and final releases project their flags and refs", async () => {
    await insertReleaseRow("rel_005", "https://github.com/acme/web/releases/tag/v1.0.0-draft");
    standIn.setSubject("/repos/acme/web/releases/tags/v1.0.0-draft", {
      ...RELEASE_PAYLOAD,
      tag_name: "v1.0.0-draft",
      name: "Draft v1.0.0",
      draft: true,
      prerelease: false,
      target_commitish: "main",
    });
    await insertReleaseRow("rel_006", "https://github.com/acme/web/releases/tag/v1.0.0");
    standIn.setSubject("/repos/acme/web/releases/tags/v1.0.0", {
      ...RELEASE_PAYLOAD,
      tag_name: "v1.0.0",
      name: "",
      draft: false,
      prerelease: false,
      author: null,
      published_at: null,
      created_at: "not a date",
      target_commitish: null,
    });
    const { GET } = await import("@/app/api/thread/route");
    const draftRes = await GET(new Request("http://localhost/api/thread?id=rel_005"));
    expect(draftRes.status).toBe(200);
    const draftBody = (await draftRes.json()) as { release: Record<string, unknown> };
    expect(draftBody.release.draft).toBe(true);
    expect(draftBody.release.prerelease).toBe(false);
    expect(draftBody.release.targetRef).toBe("main");
    const finalRes = await GET(new Request("http://localhost/api/thread?id=rel_006"));
    expect(finalRes.status).toBe(200);
    const finalBody = (await finalRes.json()) as { release: Record<string, unknown> };
    expect(finalBody.release.draft).toBe(false);
    expect(finalBody.release.prerelease).toBe(false);
    expect(finalBody.release.name).toBeNull();
    expect(finalBody.release.authorLogin).toBeNull();
    expect(finalBody.release.publishedAt).toBeNull();
    expect(finalBody.release.targetRef).toBeNull();
    expect(blocked).toEqual([]);
  });

  test("assets project name, size and download url, and empty stays empty", async () => {
    await insertReleaseRow("rel_007", "https://github.com/acme/web/releases/tag/v3.0.0");
    standIn.setSubject("/repos/acme/web/releases/tags/v3.0.0", {
      ...RELEASE_PAYLOAD,
      tag_name: "v3.0.0",
      assets: [
        {
          name: "full.bin",
          size: 2048,
          browser_download_url: "https://github.com/acme/web/releases/download/v3.0.0/full.bin",
        },
        { name: "nosize.bin" },
      ],
    });
    await insertReleaseRow("rel_008", "https://github.com/acme/web/releases/tag/v4.0.0");
    standIn.setSubject("/repos/acme/web/releases/tags/v4.0.0", {
      ...RELEASE_PAYLOAD,
      tag_name: "v4.0.0",
      assets: [],
    });
    const { GET } = await import("@/app/api/thread/route");
    const fullRes = await GET(new Request("http://localhost/api/thread?id=rel_007"));
    expect(fullRes.status).toBe(200);
    const fullBody = (await fullRes.json()) as { release: { assets: unknown[] } };
    expect(fullBody.release.assets).toEqual([
      {
        name: "full.bin",
        size: 2048,
        downloadUrl: "https://github.com/acme/web/releases/download/v3.0.0/full.bin",
      },
      { name: "nosize.bin", size: null, downloadUrl: null },
    ]);
    const emptyRes = await GET(new Request("http://localhost/api/thread?id=rel_008"));
    expect(emptyRes.status).toBe(200);
    const emptyBody = (await emptyRes.json()) as { release: { assets: unknown[] } };
    expect(emptyBody.release.assets).toEqual([]);
    expect(blocked).toEqual([]);
  });
});

describe("the seeded subject paths", () => {
  test("the subject path of a seeded row matches its source url", async () => {
    // The stand-in keys its per-item payload by the subject path, and the
    // drawer addresses the row by its source url. The two have to agree, or
    // the drawer reads the payload of a different item.
    const rows = await db
      .select()
      .from(notifications)
      .where(eq(notifications.id, "n_001"));
    const sourceUrl = rows[0]?.sourceUrl ?? "";
    const numberInSourceUrl = Number(sourceUrl.split("/").pop());
    const item = buildSeedNotifications(NOW).find((n) => n.id === "n_001");
    if (!item) throw new Error("the seed has no item n_001");
    expect(item.number).toBe(numberInSourceUrl);
    expect(seedSubjectPath(item)).toBe("/repos/acme/web/pulls/1");
  });

  test("a seeded row is read through its own payload", async () => {
    const item = buildSeedNotifications(NOW).find((n) => n.id === "n_003");
    if (!item) throw new Error("the seed has no item n_003");
    standIn.setSubject(seedSubjectPath(item), {
      title: item.subject,
      body: "The redirect races the session load.",
      state: item.subjectState,
      draft: false,
      merged: item.prMerged,
      user: { login: "octo" },
      html_url: item.sourceUrl,
      head: { sha: SHA },
    });

    const rows = await db
      .select()
      .from(notifications)
      .where(eq(notifications.id, "n_003"));
    expect(rows[0]?.subject).toBe("Add empty state for inbox");

    const payload = await openThread("n_003");
    expect(payload.title).toBe("Add empty state for inbox");
    expect(payload.title).toBe(item.subject);
  });
});

describe("POST /api/thread/sync", () => {
  test("a missing id is refused", async () => {
    const { status, body } = await syncThread({});
    expect(status).toBe(400);
    expect(body.error).toBe("missing id");
  });

  test("an id that is not a string is refused", async () => {
    const { status } = await syncThread({ id: 42 });
    expect(status).toBe(400);
  });

  test("an unknown notification is not found", async () => {
    const { status, body } = await syncThread({ id: "nope" });
    expect(status).toBe(404);
    expect(body.error).toBe("not found");
  });

  test("without a credential the sync reports an auth failure", async () => {
    restoreEnv?.();
    restoreEnv = withEnv({
      GHN_TOKEN: "",
      GHN_API_BASE: standIn.url,
      GHN_NOW: String(NOW),
    });
    const { status, body } = await syncThread({ id: "n_001" });
    expect(status).toBe(503);
    expect(body).toEqual({ error: "auth", retryable: true });
  });

  test("a thread that is gone from GitHub is marked done", async () => {
    const { status, body } = await syncThread({ id: "n_001" });
    expect(status).toBe(200);
    expect(body).toEqual({ gone: true, id: "n_001" });
    const rows = await db
      .select()
      .from(notifications)
      .where(eq(notifications.id, "n_001"));
    expect(rows[0]?.isDone).toBe(1);
  });

  test("a sync drops the cached preview so the next open reads GitHub", async () => {
    await openThread("n_001");
    const subjectReads = () =>
      standIn.requests.filter((r) => r.path === "/repos/acme/web/pulls/1").length;
    expect(subjectReads()).toBe(1);
    await openThread("n_001");
    expect(subjectReads()).toBe(1);

    // The stand-in has no such thread, so the sync reports it gone; the
    // cached preview goes with it.
    await syncThread({ id: "n_001" });
    await openThread("n_001");
    expect(subjectReads()).toBe(2);
  });

  test("a thread that is still there updates the notification", async () => {
    standIn.setThreads([
      {
        id: "n_001",
        unread: true,
        reason: "review_requested",
        updated_at: "2026-01-15T11:30:00Z",
        subject: {
          title: "Fix flaky login redirect",
          type: "PullRequest",
          url: `${standIn.url}/repos/acme/web/pulls/1`,
        },
        repository: {
          full_name: "acme/web",
          html_url: "https://github.com/acme/web",
          owner: { login: "acme" },
        },
        url: `${standIn.url}/notifications/threads/n_001`,
      },
    ]);
    const { status, body } = await syncThread({ id: "n_001" });
    expect(status).toBe(200);
    expect(body.gone).toBe(false);
    expect(body.item).toEqual({
      id: "n_001",
      subject: "Fix flaky login redirect",
      subjectType: "PullRequest",
      subjectState: "closed",
      reason: "review_requested",
      prMerged: true,
      createdAt: Date.parse("2026-01-15T11:30:00Z"),
      isRead: 0,
      sourceUrl: "https://github.com/acme/web/pull/1",
    });

    const rows = await db
      .select()
      .from(notifications)
      .where(eq(notifications.id, "n_001"));
    expect(rows[0]?.subject).toBe("Fix flaky login redirect");
    expect(rows[0]?.subjectState).toBe("closed");
    expect(rows[0]?.prMerged).toBe(1);
    expect(rows[0]?.reason).toBe("review_requested");
    expect(rows[0]?.createdAt).toBe(Date.parse("2026-01-15T11:30:00Z"));
    expect(rows[0]?.githubUpdatedAt).toBe(Date.parse("2026-01-15T11:30:00Z"));
    expect(rows[0]?.isRead).toBe(0);
    expect(rows[0]?.isDone).toBe(0);
    expect(blocked).toEqual([]);
  });

  test("a failed subject refresh preserves its timestamp and recovers on an unchanged global poll", async () => {
    standIn.setThreads([{
      id: "n_001",
      unread: false,
      reason: "review_requested",
      updated_at: "2026-01-15T11:30:00Z",
      subject: {
        title: "Fix flaky login redirect",
        type: "PullRequest",
        url: `${standIn.url}/repos/acme/web/pulls/1`,
      },
      repository: {
        full_name: "acme/web",
        html_url: "https://github.com/acme/web",
        owner: { login: "acme" },
      },
      url: `${standIn.url}/notifications/threads/n_001`,
    }]);
    const htmlUrl = "https://github.com/acme/web/pull/1#discussion";
    standIn.setSubject("/repos/acme/web/pulls/1", {
      html_url: htmlUrl, state: "closed", merged: true,
    });
    expect((await syncThread({ id: "n_001" })).status).toBe(200);

    standIn.setScenario("/repos/acme/web/pulls/1", { status: 500 });
    standIn.setThreads([{
      id: "n_001",
      unread: false,
      reason: "review_requested",
      updated_at: "2026-01-15T11:45:00Z",
      subject: {
        title: "Fix flaky login redirect",
        type: "PullRequest",
        url: `${standIn.url}/repos/acme/web/pulls/1`,
      },
      repository: {
        full_name: "acme/web",
        html_url: "https://github.com/acme/web",
        owner: { login: "acme" },
      },
      url: `${standIn.url}/notifications/threads/n_001`,
    }]);
    const refreshed = await syncThread({ id: "n_001" });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.item).toMatchObject({
      subjectState: "closed", prMerged: true, sourceUrl: htmlUrl,
    });
    const rows = await db.select().from(notifications).where(eq(notifications.id, "n_001"));
    expect(rows[0]).toMatchObject({ subjectState: "closed", prMerged: 1, sourceUrl: htmlUrl });
    expect(rows[0]?.githubUpdatedAt).toBe(Date.parse("2026-01-15T11:30:00Z"));

    await db.insert(syncState).values({ key: "lastSyncAt", value: String(NOW) });
    process.env.GHN_NOW = String(NOW + 60_000);
    standIn.setScenario("/notifications", { status: 304 });
    standIn.setScenario("/repos/acme/web/pulls/1", null);
    standIn.setSubject("/repos/acme/web/pulls/1", { html_url: htmlUrl, state: "open", merged: false });
    const { POST } = await import("@/app/api/sync/route");
    const polled = await POST(new Request("http://localhost/api/sync", { method: "POST", body: "{}" }));
    expect(polled.status).toBe(200);
    const recovered = await db.select().from(notifications).where(eq(notifications.id, "n_001"));
    expect(recovered[0]).toMatchObject({
      subjectState: "open", prMerged: 0, sourceUrl: htmlUrl,
      githubUpdatedAt: Date.parse("2026-01-15T11:45:00Z"),
    });
    expect(blocked).toEqual([]);
  });

  test("a successful retry at the same thread timestamp persists the recovered URL", async () => {
    const oldUrl = "https://github.com/acme/web/pull/1";
    const recoveredUrl = "https://github.com/acme/web/pull/1#discussion";
    await db.update(notifications).set({ subjectState: "open", prMerged: 0, sourceUrl: oldUrl })
      .where(eq(notifications.id, "n_001"));
    standIn.setThreads([{
      id: "n_001",
      unread: false,
      reason: "review_requested",
      updated_at: "2026-01-15T11:30:00Z",
      subject: {
        title: "Fix flaky login redirect",
        type: "PullRequest",
        url: `${standIn.url}/repos/acme/web/pulls/1`,
      },
      repository: {
        full_name: "acme/web",
        html_url: "https://github.com/acme/web",
        owner: { login: "acme" },
      },
      url: `${standIn.url}/notifications/threads/n_001`,
    }]);
    standIn.setScenario("/repos/acme/web/pulls/1", { status: 500 });
    const failed = await syncThread({ id: "n_001" });
    expect(failed.status).toBe(200);
    expect(failed.body.item).toMatchObject({
      subjectState: "open", prMerged: false, sourceUrl: oldUrl,
    });

    standIn.setScenario("/repos/acme/web/pulls/1", null);
    standIn.setSubject("/repos/acme/web/pulls/1", {
      html_url: recoveredUrl, state: "closed", merged: true,
    });
    const retried = await syncThread({ id: "n_001" });
    expect(retried.status).toBe(200);
    expect.soft(retried.body.item).toMatchObject({
      subjectState: "closed", prMerged: true, sourceUrl: recoveredUrl,
    });
    const rows = await db.select().from(notifications).where(eq(notifications.id, "n_001"));
    expect(rows[0]).toMatchObject({
      subjectState: "closed", prMerged: 1, sourceUrl: recoveredUrl,
    });
    expect(blocked).toEqual([]);
  });

  test("a failed subject refresh preserves and returns a snapshot updated while fetching", async () => {
    await db.update(notifications).set({ subjectState: "open", prMerged: 0 })
      .where(eq(notifications.id, "n_001"));
    standIn.setThreads([{
      id: "n_001",
      unread: false,
      reason: "review_requested",
      updated_at: "2026-01-15T11:30:00Z",
      subject: {
        title: "Fix flaky login redirect",
        type: "PullRequest",
        url: `${standIn.url}/repos/acme/web/pulls/1`,
      },
      repository: {
        full_name: "acme/web",
        html_url: "https://github.com/acme/web",
        owner: { login: "acme" },
      },
      url: `${standIn.url}/notifications/threads/n_001`,
    }]);
    standIn.setScenario("/repos/acme/web/pulls/1", { status: 500 });
    const guardedFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const response = await guardedFetch(input, init);
      if (urlOf(input) === `${standIn.url}/repos/acme/web/pulls/1`) {
        await db.update(notifications).set({
          subjectState: "closed",
          prMerged: 1,
          sourceUrl: "https://github.com/acme/web/pull/1#merged",
        }).where(eq(notifications.id, "n_001"));
      }
      return response;
    });

    try {
      const refreshed = await syncThread({ id: "n_001" });
      expect(refreshed.status).toBe(200);
      const rows = await db.select().from(notifications).where(eq(notifications.id, "n_001"));
      expect.soft(rows[0]).toMatchObject({
        subjectState: "closed",
        prMerged: 1,
        sourceUrl: "https://github.com/acme/web/pull/1#merged",
      });
      expect(refreshed.body.item).toMatchObject({
        subjectState: "closed",
        prMerged: true,
        sourceUrl: "https://github.com/acme/web/pull/1#merged",
      });
      expect(blocked).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("a locally unread notification stays unread", async () => {
    await db
      .update(notifications)
      .set({ localUnread: 1, isRead: 0 })
      .where(eq(notifications.id, "n_001"));
    standIn.setThreads([
      {
        id: "n_001",
        unread: false,
        reason: "mention",
        updated_at: "2026-01-15T11:30:00Z",
        subject: {
          title: "Fix flaky login redirect",
          type: "PullRequest",
          url: `${standIn.url}/repos/acme/web/pulls/1`,
        },
        repository: {
          full_name: "acme/web",
          html_url: "https://github.com/acme/web",
          owner: { login: "acme" },
        },
        url: `${standIn.url}/notifications/threads/n_001`,
      },
    ]);
    const { body } = await syncThread({ id: "n_001" });
    expect((body.item as { isRead: number }).isRead).toBe(0);
  });

  test("syncing a CheckSuite without a subject URL advances githubUpdatedAt and queues no retry", async () => {
    await db.insert(notifications).values({
      id: "cs_sync_1",
      repositoryId: "acme--web",
      subject: "CI workflow run failed for main branch",
      subjectType: "CheckSuite",
      subjectState: null,
      reason: "ci_activity",
      prMerged: 0,
      createdAt: NOW - 3600 * 1000,
      githubUpdatedAt: null,
      isRead: 0,
      isDone: 0,
      localUnread: 0,
      sourceUrl: "https://github.com/acme/web",
    });
    standIn.setThreads([
      {
        id: "cs_sync_1",
        unread: false,
        reason: "ci_activity",
        updated_at: "2026-01-15T11:40:00Z",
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
        url: `${standIn.url}/notifications/threads/cs_sync_1`,
      },
    ]);
    const { status } = await syncThread({ id: "cs_sync_1" });
    expect(status).toBe(200);
    const rows = await db.select().from(notifications).where(eq(notifications.id, "cs_sync_1"));
    expect(rows[0]?.githubUpdatedAt).toBe(Date.parse("2026-01-15T11:40:00Z"));
    expect(rows[0]?.isRead).toBe(1);
    const retries = await db
      .select()
      .from(syncState)
      .where(eq(syncState.key, "subjectRetry:cs_sync_1"));
    expect(retries).toHaveLength(0);
    expect(blocked).toEqual([]);
  });
});
