import { describe, expect, test } from "vitest";
import { serve } from "../support/http-stub";
import {
  fetchCheckSummary,
  fetchDependabotAlert,
  fetchSubjectContent,
  fetchThreadComments,
  fetchWorkflowRuns,
  findPinnedRun,
  formatRunAge,
  parseBranchFromTitle,
  parseDependabotAlertCoords,
  parseDependabotAlertCoordsFromApi,
  parseDependabotAlertCoordsFromHtml,
  parsePullCoords,
  resolveSubject,
  type GhThread,
  parseRepoCoords,
  parseWorkflowNameFromTitle,
  subjectApiUrlFromHtml,
  subjectCommentsUrlFromHtml,
} from "@/lib/github";

describe("fetchThread", () => {
  test("returns a single parsed thread from fixture", async () => {
    const server = await serve({
      fetch: () =>
        new Response(
          JSON.stringify({
            id: "1001",
            unread: false,
            reason: "subscribed",
            updated_at: "2026-10-18T10:00:00Z",
            subject: {
              title: "Fix it",
              type: "PullRequest",
              url: "https://api.github.com/repos/acme/web/pulls/12",
            },
            repository: {
              full_name: "acme/web",
              html_url: "https://github.com/acme/web",
              owner: { login: "acme" },
            },
            url: "https://api.github.com/notifications/threads/1001",
          }),
          { headers: { "Content-Type": "application/json" } }
        ),
    });
    const prior = process.env.GHN_API_BASE;
    process.env.GHN_API_BASE = `${server.url}`;
    try {
      const { fetchThread } = await import("@/lib/github");
      const result = await fetchThread("token", "1001");
      expect(result.ok).toBe(true);
      expect(result.data?.id).toBe("1001");
      expect(result.data?.subjectTitle).toBe("Fix it");
      expect(result.data?.unread).toBe(false);
    } finally {
      if (prior === undefined) delete process.env.GHN_API_BASE;
      else process.env.GHN_API_BASE = prior;
      await server.stop(true);
    }
  });

  test("surfaces the status when the thread is gone", async () => {
    const server = await serve({
      fetch: () => new Response("{}", { status: 404 }),
    });
    const prior = process.env.GHN_API_BASE;
    process.env.GHN_API_BASE = `${server.url}`;
    try {
      const { fetchThread } = await import("@/lib/github");
      const result = await fetchThread("token", "missing");
      expect(result.ok).toBe(false);
      expect(result.status).toBe(404);
    } finally {
      if (prior === undefined) delete process.env.GHN_API_BASE;
      else process.env.GHN_API_BASE = prior;
      await server.stop(true);
    }
  });
});

describe("subjectApiUrlFromHtml", () => {
  test("pull and issue pages map to api urls", () => {
    expect(subjectApiUrlFromHtml("https://github.com/acme/web/pull/12")).toBe(
      "https://api.github.com/repos/acme/web/pulls/12"
    );
    expect(subjectApiUrlFromHtml("https://github.com/acme/web/issues/34")).toBe(
      "https://api.github.com/repos/acme/web/issues/34"
    );
  });

  test("dependabot html maps to alerts api url", () => {
    expect(subjectApiUrlFromHtml("https://github.com/acme/web/security/dependabot/34")).toBe(
      "https://api.github.com/repos/acme/web/dependabot/alerts/34"
    );
  });

  test("unknown shapes return null", () => {
    expect(subjectApiUrlFromHtml("https://github.com/acme/web")).toBeNull();
    expect(subjectApiUrlFromHtml("not a url")).toBeNull();
  });
});

describe("parseDependabotAlertCoords", () => {
  test("parses api and html shapes", () => {
    expect(
      parseDependabotAlertCoordsFromApi("https://api.github.com/repos/acme/web/dependabot/alerts/34")
    ).toEqual({ owner: "acme", repo: "web", number: 34 });
    expect(
      parseDependabotAlertCoordsFromHtml("https://github.com/acme/web/security/dependabot/34")
    ).toEqual({ owner: "acme", repo: "web", number: 34 });
    expect(parseDependabotAlertCoords("https://github.com/acme/web/security/dependabot/34")).toEqual({
      owner: "acme",
      repo: "web",
      number: 34,
    });
  });

  test("rejects non-alert urls", () => {
    expect(parseDependabotAlertCoords("https://github.com/acme/web/pull/12")).toBeNull();
    expect(parseDependabotAlertCoords("not a url")).toBeNull();
  });
});

describe("fetchDependabotAlert", () => {
  test("maps advisory, package, and timeline from fixture", async () => {
    const server = await serve(() =>
      new Response(
        JSON.stringify({
          number: 34,
          state: "fixed",
          html_url: "https://github.com/acme/web/security/dependabot/34",
          dependency: {
            package: { ecosystem: "npm", name: "sharp" },
            manifest_path: "docs-site/package-lock.json",
            scope: "runtime",
          },
          security_advisory: {
            summary: "sharp RCE",
            description: "Upgrade ASAP",
            severity: "high",
            cve_id: null,
            ghsa_id: "GHSA-wq5f-xc86-pv6w",
          },
          security_vulnerability: {
            vulnerable_version_range: "< 0.35.5",
            first_patched_version: { identifier: "0.35.5" },
          },
          created_at: "2026-10-14T11:35:08Z",
          fixed_at: "2026-10-14T11:51:33Z",
          dismissed_at: null,
          dismissed_reason: null,
        }),
        { headers: { "Content-Type": "application/json" } }
      )
    );
    try {
      const alert = await fetchDependabotAlert(
        "token",
        `${server.url}/repos/acme/web/dependabot/alerts/34`
      );
      expect(alert).toEqual({
        number: 34,
        state: "fixed",
        htmlUrl: "https://github.com/acme/web/security/dependabot/34",
        packageName: "sharp",
        ecosystem: "npm",
        manifestPath: "docs-site/package-lock.json",
        scope: "runtime",
        severity: "high",
        summary: "sharp RCE",
        description: "Upgrade ASAP",
        cveId: null,
        ghsaId: "GHSA-wq5f-xc86-pv6w",
        vulnerableRange: "< 0.35.5",
        patchedVersion: "0.35.5",
        createdAt: Date.parse("2026-10-14T11:35:08Z"),
        fixedAt: Date.parse("2026-10-14T11:51:33Z"),
        dismissedAt: null,
        dismissedReason: null,
      });
    } finally {
      await server.stop(true);
    }
  });

  test("tolerates missing optional fields", async () => {
    const server = await serve(() =>
      new Response(
        JSON.stringify({
          number: 101,
          html_url: "https://github.com/acme/web/security/dependabot/101",
        }),
        { headers: { "Content-Type": "application/json" } }
      )
    );
    try {
      const alert = await fetchDependabotAlert(
        "token",
        `${server.url}/repos/acme/web/dependabot/alerts/101`
      );
      expect(alert?.number).toBe(101);
      expect(alert?.packageName).toBeNull();
      expect(alert?.severity).toBeNull();
      expect(alert?.description).toBeNull();
    } finally {
      await server.stop(true);
    }
  });

  test("returns null on non-ok or malformed payload", async () => {
    const server = await serve(() => new Response("{}", { status: 404 }));
    try {
      const alert = await fetchDependabotAlert(
        "token",
        `${server.url}/repos/acme/web/dependabot/alerts/999`
      );
      expect(alert).toBeNull();
    } finally {
      await server.stop(true);
    }
  });
});

describe("fetchSubjectContent", () => {
  test("returns title body state author from fixture", async () => {
    const server = await serve({
      fetch: () =>
        new Response(
          JSON.stringify({
            title: "Fix it",
            body: "Details here",
            state: "open",
            user: { login: "octo" },
            html_url: "https://github.com/acme/web/pull/12",
          }),
          { headers: { "Content-Type": "application/json" } }
        ),
    });
    try {
      const content = await fetchSubjectContent(
        "token",
        `${server.url}/repos/acme/web/pulls/12`
      );
      expect(content?.title).toBe("Fix it");
      expect(content?.body).toBe("Details here");
      expect(content?.state).toBe("open");
      expect(content?.authorLogin).toBe("octo");
    } finally {
      await server.stop(true);
    }
  });

  test("returns null on missing subject", async () => {
    const server = await serve({
      fetch: () => new Response("{}", { headers: { "Content-Type": "application/json" } }),
    });
    try {
      const content = await fetchSubjectContent(
        "token",
        `${server.url}/repos/acme/web/pulls/99`
      );
      expect(content).toBeNull();
    } finally {
      await server.stop(true);
    }
  });

  test("pull payload carries draft and merged flags", async () => {
    const server = await serve({
      fetch: () =>
        new Response(
          JSON.stringify({
            title: "WIP thing",
            body: null,
            state: "open",
            draft: true,
            merged: false,
            user: { login: "octo" },
            html_url: "https://github.com/acme/web/pull/12",
          }),
          { headers: { "Content-Type": "application/json" } }
        ),
    });
    try {
      const content = await fetchSubjectContent(
        "token",
        `${server.url}/repos/acme/web/pulls/12`
      );
      expect(content?.draft).toBe(true);
      expect(content?.merged).toBe(false);
    } finally {
      await server.stop(true);
    }
  });
});

describe("subjectCommentsUrlFromHtml", () => {
  test("pull and issue pages map to the issue-comments endpoint", () => {
    expect(subjectCommentsUrlFromHtml("https://github.com/acme/web/pull/12")).toBe(
      "https://api.github.com/repos/acme/web/issues/12/comments"
    );
    expect(subjectCommentsUrlFromHtml("https://github.com/acme/web/issues/34")).toBe(
      "https://api.github.com/repos/acme/web/issues/34/comments"
    );
  });

  test("unknown shapes return null", () => {
    expect(subjectCommentsUrlFromHtml("https://github.com/acme/web")).toBeNull();
  });
});

describe("parseRepoCoords", () => {
  test("repo page url maps to owner and repo", () => {
    expect(parseRepoCoords("https://github.com/acme/web")).toEqual({
      owner: "acme",
      repo: "web",
    });
    expect(parseRepoCoords("https://github.com/acme/web/")).toEqual({
      owner: "acme",
      repo: "web",
    });
  });

  test("non-repo urls return null", () => {
    expect(parseRepoCoords("https://github.com/acme/web/pull/12")).toBeNull();
    expect(parseRepoCoords("not a url")).toBeNull();
  });
});

describe("parseBranchFromTitle", () => {
  test("picks the branch out of failure titles", () => {
    expect(parseBranchFromTitle("CI workflow run failed for main branch")).toBe("main");
    expect(parseBranchFromTitle("CI workflow run failed for t3/slack-sync branch")).toBe(
      "t3/slack-sync"
    );
  });

  test("returns null without a branch phrase", () => {
    expect(parseBranchFromTitle("Weekly digest")).toBeNull();
    expect(parseBranchFromTitle("")).toBeNull();
  });
});

describe("parseWorkflowNameFromTitle", () => {
  test("picks the workflow out of failure titles", () => {
    expect(parseWorkflowNameFromTitle("Release Please workflow run failed for main branch")).toBe(
      "Release Please"
    );
    expect(parseWorkflowNameFromTitle("tracing workflow run failed for t3/specify-recall-7843 branch")).toBe(
      "tracing"
    );
  });

  test("returns null without a workflow phrase", () => {
    expect(parseWorkflowNameFromTitle("Weekly digest")).toBeNull();
    expect(parseWorkflowNameFromTitle("")).toBeNull();
  });
});

describe("findPinnedRun", () => {
  const base = {
    htmlUrl: "https://github.com/acme/web/actions/runs/1",
    status: "completed",
    branch: "main",
  };
  test("pins the matching run closest before the notification", () => {
    const runs = [
      { ...base, name: "tracing", conclusion: "success", createdAt: Date.parse("2026-10-19T18:14:22Z") },
      { ...base, name: "tracing", conclusion: "failure", createdAt: Date.parse("2026-10-19T18:10:31Z") },
      { ...base, name: "tracing", conclusion: "failure", createdAt: Date.parse("2026-10-19T18:10:24Z") },
    ];
    const pinned = findPinnedRun(runs, "tracing", Date.parse("2026-10-19T18:11:10Z"));
    expect(pinned?.createdAt).toBe(Date.parse("2026-10-19T18:10:31Z"));
  });

  test("ignores runs created after the notification slack and null workflow", () => {
    const runs = [
      { ...base, name: "tracing", conclusion: "success", createdAt: Date.parse("2026-10-19T18:14:22Z") },
    ];
    expect(findPinnedRun(runs, "tracing", Date.parse("2026-10-19T18:11:10Z"))).toBeNull();
    expect(findPinnedRun(runs, null, Date.parse("2026-10-19T18:11:10Z"))).toBeNull();
  });
});

describe("formatRunAge", () => {
  test("formats minutes hours and days", () => {
    const now = Date.parse("2026-10-19T20:00:00Z");
    expect(formatRunAge(now - 5 * 60000, now)).toBe("5m ago");
    expect(formatRunAge(now - 3 * 3600000, now)).toBe("3h ago");
    expect(formatRunAge(now - 48 * 3600000, now)).toBe("2d ago");
  });
});

describe("fetchWorkflowRuns", () => {
  test("maps recent runs from fixture", async () => {
    let seenUrl = "";
    const server = await serve({
      fetch: (req) => {
        seenUrl = new URL(req.url).pathname + new URL(req.url).search;
        return new Response(
          JSON.stringify({
            total_count: 2,
            workflow_runs: [
              {
                name: "CI",
                html_url: "https://github.com/acme/web/actions/runs/1",
                status: "completed",
                conclusion: "failure",
                head_branch: "main",
                created_at: "2026-10-17T10:00:00Z",
              },
              {
                name: "Lint",
                html_url: "https://github.com/acme/web/actions/runs/2",
                status: "in_progress",
                conclusion: null,
                head_branch: "main",
                created_at: "2026-10-17T11:00:00Z",
              },
            ],
          }),
          { headers: { "Content-Type": "application/json" } }
        );
      },
    });
    try {
      const runs = await fetchWorkflowRuns("token", {
        owner: "acme",
        repo: "web",
        branch: "main",
        apiBase: `${server.url}`,
      });
      expect(runs).toHaveLength(2);
      expect(runs[0]).toEqual({
        name: "CI",
        htmlUrl: "https://github.com/acme/web/actions/runs/1",
        status: "completed",
        conclusion: "failure",
        branch: "main",
        createdAt: Date.parse("2026-10-17T10:00:00Z"),
      });
      expect(runs[1]?.conclusion).toBeNull();
      expect(seenUrl).toContain("branch=main");
    } finally {
      await server.stop(true);
    }
  });

  test("omits the branch param when unknown", async () => {
    let seenUrl = "";
    const server = await serve({
      fetch: (req) => {
        seenUrl = new URL(req.url).pathname + new URL(req.url).search;
        return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), {
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    try {
      const runs = await fetchWorkflowRuns("token", {
        owner: "acme",
        repo: "web",
        branch: null,
        apiBase: `${server.url}`,
      });
      expect(runs).toEqual([]);
      expect(seenUrl).not.toContain("branch=");
    } finally {
      await server.stop(true);
    }
  });
});

describe("fetchThreadComments", () => {  test("returns author body timestamp from fixture", async () => {
    const server = await serve({
      fetch: () =>
        new Response(
          JSON.stringify([
            { user: { login: "octo" }, body: "Looks good", created_at: "2026-10-16T10:00:00Z" },
            { user: { login: null }, body: null, created_at: "bad-date" },
          ]),
          { headers: { "Content-Type": "application/json" } }
        ),
    });
    try {
      const comments = await fetchThreadComments(
        "token",
        `${server.url}/repos/acme/web/issues/12/comments`
      );
      expect(comments).toHaveLength(1);
      expect(comments[0]).toEqual({
        authorLogin: "octo",
        body: "Looks good",
        createdAt: Date.parse("2026-10-16T10:00:00Z"),
      });
    } finally {
      await server.stop(true);
    }
  });
});

describe("parsePullCoords", () => {
  test("pull api url yields owner repo number", () => {
    expect(parsePullCoords("https://api.github.com/repos/acme/web/pulls/12")).toEqual({
      owner: "acme",
      repo: "web",
      number: 12,
    });
  });

  test("non-pull urls return null", () => {
    expect(parsePullCoords("https://api.github.com/repos/acme/web/issues/12")).toBeNull();
    expect(parsePullCoords("not a url")).toBeNull();
  });
});

describe("fetchCheckSummary", () => {
  test("counts passing and failing contexts from fixture", async () => {
    const server = await serve({
      fetch: () =>
        new Response(
          JSON.stringify({
            state: "failure",
            statuses: [
              { state: "success", context: "ci/build" },
              { state: "failure", context: "ci/test" },
              { state: "pending", context: "ci/lint" },
            ],
          }),
          { headers: { "Content-Type": "application/json" } }
        ),
    });
    try {
      const summary = await fetchCheckSummary("token", {
        owner: "acme",
        repo: "web",
        sha: "abc123",
        apiBase: `${server.url}`,
      });
      expect(summary).toEqual({ state: "failure", passing: 1, total: 3 });
    } finally {
      await server.stop(true);
    }
  });

  test("no statuses means no checks", async () => {
    const server = await serve({
      fetch: () =>
        new Response(JSON.stringify({ state: "pending", statuses: [] }), {
          headers: { "Content-Type": "application/json" },
        }),
    });
    try {
      const summary = await fetchCheckSummary("token", {
        owner: "acme",
        repo: "web",
        sha: "abc123",
        apiBase: `${server.url}`,
      });
      expect(summary).toEqual({ state: "pending", passing: 0, total: 0 });
    } finally {
      await server.stop(true);
    }
  });

  test("check runs merge with commit statuses", async () => {
    const server = await serve({
      fetch: (req) => {
        if (req.url.includes("/check-runs")) {
          return new Response(
            JSON.stringify({
              total_count: 2,
              check_runs: [
                { status: "completed", conclusion: "success" },
                { status: "completed", conclusion: "failure" },
              ],
            }),
            { headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(JSON.stringify({ state: "success", statuses: [] }), {
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    try {
      const summary = await fetchCheckSummary("token", {
        owner: "acme",
        repo: "web",
        sha: "abc123",
        apiBase: `${server.url}`,
      });
      expect(summary).toEqual({ state: "failure", passing: 1, total: 2 });
    } finally {
      await server.stop(true);
    }
  });
});

describe("resolveSubject snapshots", () => {
  function thread(url: string, subjectType = "PullRequest"): GhThread {
    return {
      id: "subject-1", unread: true, reason: "subscribed", updatedAt: 1000,
      subjectTitle: "Tracked subject", subjectType, subjectApiUrl: url,
      repoFullName: "acme/web", repoOwnerLogin: "acme",
      repoHtmlUrl: "https://github.com/acme/web", threadUrl: "",
    };
  }

  test.each([
    { subjectType: "PullRequest", state: "closed", merged: true, expectedMerged: true },
    { subjectType: "PullRequest", state: "open", merged: false, expectedMerged: false },
    { subjectType: "Issue", state: "closed", merged: true, expectedMerged: null },
  ])("returns one coherent snapshot for $subjectType $state", async ({ subjectType, state, merged, expectedMerged }) => {
    let calls = 0;
    const server = await serve(() => {
      calls += 1;
      return Response.json({ html_url: "https://github.com/acme/web/pull/12", state, merged });
    });
    try {
      expect(await resolveSubject("token", thread(`${server.url}/repos/acme/web/pulls/12`, subjectType))).toEqual({
        ok: true, url: "https://github.com/acme/web/pull/12", state, merged: expectedMerged,
      });
      expect(calls).toBe(1);
    } finally {
      await server.stop(true);
    }
  });

  test("an issue can reopen between calls without resetting the module", async () => {
    let state = "closed";
    const server = await serve(() => Response.json({ state, merged: true }));
    try {
      const issue = thread(`${server.url}/repos/acme/web/issues/12`, "Issue");
      expect(await resolveSubject("token", issue)).toMatchObject({ ok: true, state: "closed", merged: null });
      state = "open";
      expect(await resolveSubject("token", issue)).toEqual({
        ok: true, url: "https://github.com/acme/web/issues/12", state: "open", merged: null,
      });
    } finally {
      await server.stop(true);
    }
  });

  test.each([
    { body: "{}", status: 500 },
    { body: "not JSON", status: 200 },
    { body: "null", status: 200 },
    { body: "[]", status: 200 },
  ])("returns a failed snapshot for status $status body $body", async ({ body, status }) => {
    const server = await serve(() => new Response(body, { status }));
    try {
      expect(await resolveSubject("token", thread(`${server.url}/repos/acme/web/pulls/12`))).toEqual({
        ok: false, url: "https://github.com/acme/web/pull/12", state: null, merged: null,
      });
    } finally {
      await server.stop(true);
    }
  });
});

describe("listRepoNotifications", () => {
  test("lists every page for one repository without conditional headers or since", async () => {
    const seen: Array<{ path: string; search: string; ifModifiedSince: string | null }> = [];
    const server = await serve((req) => {
      const url = new URL(req.url);
      seen.push({
        path: url.pathname,
        search: url.search,
        ifModifiedSince: req.headers.get("if-modified-since"),
      });
      const page = url.searchParams.get("page") ?? "1";
      if (page === "1") {
        return new Response(
          JSON.stringify([
            {
              id: "r_1",
              unread: true,
              reason: "mention",
              updated_at: "2026-10-18T10:00:00Z",
              subject: { title: "First", type: "Issue", url: "" },
              repository: { full_name: "acme/web", html_url: "https://github.com/acme/web", owner: { login: "acme" } },
              url: "",
            },
          ]),
          {
            headers: {
              "Content-Type": "application/json",
              Link: `<${server.url}/repos/acme/web/notifications?all=true&per_page=50&page=2>; rel="next"`,
            },
          }
        );
      }
      return Response.json([
        {
          id: "r_2",
          unread: false,
          reason: "subscribed",
          updated_at: "2026-10-18T09:00:00Z",
          subject: { title: "Second", type: "PullRequest", url: "" },
          repository: { full_name: "acme/web", html_url: "https://github.com/acme/web", owner: { login: "acme" } },
          url: "",
        },
      ]);
    });
    const prior = process.env.GHN_API_BASE;
    process.env.GHN_API_BASE = server.url;
    try {
      const { listRepoNotifications } = await import("@/lib/github");
      const result = await listRepoNotifications("token", "acme/web");
      expect(result.ok).toBe(true);
      expect(result.data?.threads.map((t) => t.id)).toEqual(["r_1", "r_2"]);
      expect(seen).toEqual([
        { path: "/repos/acme/web/notifications", search: "?all=true&per_page=50", ifModifiedSince: null },
        { path: "/repos/acme/web/notifications", search: "?all=true&per_page=50&page=2", ifModifiedSince: null },
      ]);
    } finally {
      if (prior === undefined) delete process.env.GHN_API_BASE;
      else process.env.GHN_API_BASE = prior;
      await server.stop(true);
    }
  });

  test("rejects a malformed repository name without calling the network", async () => {
    const { listRepoNotifications } = await import("@/lib/github");
    const result = await listRepoNotifications("token", "not-a-repo");
    expect(result).toEqual({ ok: false, reason: "unknown", status: 400 });
  });
});
