import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  READ_TIMEOUT_MS,
  checkRepoExists,
  fetchCheckSummary,
  fetchDependabotAlert,
  fetchRelease,
  fetchSubjectContent,
  fetchThreadComments,
  fetchWorkflowRuns,
  listNotifications,
  probeConnection,
  resolveSubject,
  type GhThread,
} from "@/lib/github";

/**
 * Every read from GitHub gives up after ten seconds.
 *
 * A stalled connection used to hang a preview, a sync or a status check
 * with no end. Each read now carries a timeout signal, and an aborted read
 * ends as the helper's ordinary failure: a network reason, null or an empty
 * list.
 */

const BASE = "https://api.example.test";
const saved = process.env.GHN_API_BASE;

/** Timeouts the helpers asked for, each with a switch to fire it. */
let timers: Array<{ ms: number; controller: AbortController }>;
/** Requests that are waiting for their signal. */
let hung: string[];

beforeEach(() => {
  process.env.GHN_API_BASE = BASE;
  timers = [];
  hung = [];
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
    const controller = new AbortController();
    timers.push({ ms, controller });
    return controller.signal;
  });
  // GitHub never answers; a request ends only when its signal fires.
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      hung.push(String(input));
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return;
        signal.addEventListener("abort", () =>
          reject(new DOMException("The operation timed out.", "TimeoutError"))
        );
      });
    })
  );
});

afterEach(() => {
  if (saved === undefined) delete process.env.GHN_API_BASE;
  else process.env.GHN_API_BASE = saved;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Waits for the helper's requests, fires their timeouts and returns its result. */
async function timeOut<T>(run: () => Promise<T>, requests = 1): Promise<T> {
  const pending = run();
  await vi.waitFor(() => expect(hung.length).toBeGreaterThanOrEqual(requests));
  expect(timers.length).toBeGreaterThanOrEqual(requests);
  for (const timer of timers) {
    expect(timer.ms).toBe(READ_TIMEOUT_MS);
    timer.controller.abort();
  }
  return pending;
}

const thread: GhThread = {
  id: "1",
  unread: true,
  reason: "mention",
  updatedAt: 0,
  subjectTitle: "Fix",
  subjectType: "PullRequest",
  subjectApiUrl: `${BASE}/repos/acme/web/pulls/1`,
  repoFullName: "acme/web",
  repoOwnerLogin: "acme",
  repoHtmlUrl: "https://github.com/acme/web",
  threadUrl: `${BASE}/notifications/threads/1`,
};

describe("reads that time out", () => {
  test("the limit is ten seconds", () => {
    expect(READ_TIMEOUT_MS).toBe(10_000);
  });

  test("the connection check reports a network failure", async () => {
    await expect(timeOut(() => probeConnection("token", { fresh: true }))).resolves.toEqual({
      connected: false,
      viewerLogin: null,
      reason: "network",
    });
  });

  test("listing notifications reports a network failure", async () => {
    await expect(timeOut(() => listNotifications("token", { full: true }))).resolves.toEqual({
      ok: false,
      reason: "network",
    });
  });

  test("the repository check cannot tell", async () => {
    await expect(timeOut(() => checkRepoExists("token", "acme/web"))).resolves.toBeNull();
  });

  test("preview reads come back empty", async () => {
    await expect(
      timeOut(() => fetchDependabotAlert("token", `${BASE}/repos/acme/web/dependabot/alerts/1`))
    ).resolves.toBeNull();
    timers = [];
    hung = [];
    await expect(
      timeOut(() => fetchRelease("token", `${BASE}/repos/acme/web/releases/tags/v1`))
    ).resolves.toBeNull();
    timers = [];
    hung = [];
    await expect(
      timeOut(() => fetchSubjectContent("token", `${BASE}/repos/acme/web/pulls/1`))
    ).resolves.toBeNull();
    timers = [];
    hung = [];
    await expect(
      timeOut(() =>
        fetchThreadComments("token", "https://github.com/acme/web/pull/1")
      )
    ).resolves.toEqual([]);
    timers = [];
    hung = [];
    await expect(
      timeOut(() =>
        fetchWorkflowRuns("token", { owner: "acme", repo: "web", branch: "main" })
      )
    ).resolves.toEqual([]);
  });

  test("both check reads give up together", async () => {
    await expect(
      timeOut(() => fetchCheckSummary("token", { owner: "acme", repo: "web", sha: "abc" }), 2)
    ).resolves.toBeNull();
  });

  test("resolving a subject falls back to the thread's own link", async () => {
    const result = await timeOut(() => resolveSubject("token", thread));
    expect(result.ok).toBe(false);
    expect(result.url).toContain("github.com/acme/web");
  });
});
