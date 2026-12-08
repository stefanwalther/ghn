import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithQuery } from "./support/render-with-query";
import { resetUIStore, useUIStore } from "@/lib/ui-store";
import { queryKeys } from "@/lib/query-keys";
import InboxPage from "@/app/page";
import { AppShell } from "@/components/app-shell";
import type { InboxItem } from "@/components/inbox/notification-list";
import { setInboxUrlWriter } from "@/lib/url-sync";

/**
 * The inbox screen reads the route and writes filters back to it.
 *
 * `useSearchParams` returns the query the screen is currently on, and
 * `replaceInboxUrl` (the history API, no server round trip) is how a filter
 * change reaches the URL bar. The writer hook below feeds those writes into
 * `nav.replace`, which stands in for the App Router's own history sync.
 */
const nav = vi.hoisted(() => {
  const state = {
    params: new URLSearchParams(""),
    /**
     * Off by default: most checks assert on the exact `replace` calls and
     * rely on the route staying put. Selection gestures read the current
     * filter back from the route, so `withLiveRoute` turns this on and each
     * `replace` lands in the route and re-renders, as the real router does.
     */
    live: false,
    listeners: new Set<() => void>(),
    replace: undefined as unknown as ReturnType<typeof vi.fn<(url: string) => void>>,
    push: vi.fn(),
    back: vi.fn(),
  };
  state.replace = vi.fn((url: string) => {
    if (!state.live) return;
    state.params = new URLSearchParams(url.split("?")[1] ?? "");
    for (const listener of state.listeners) listener();
  });
  return state;
});

vi.mock("next/navigation", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useRouter: () => ({ replace: nav.replace, push: nav.push, back: nav.back }),
    useSearchParams: () =>
      useSyncExternalStore(
        (onChange: () => void) => {
          nav.listeners.add(onChange);
          return () => nav.listeners.delete(onChange);
        },
        () => nav.params
      ),
    usePathname: () => "/",
  };
});

beforeEach(() => {
  setInboxUrlWriter((url) => nav.replace(url));
});

afterEach(() => {
  setInboxUrlWriter(null);
});

/** Runs selection gestures against a route that applies each `replace`. */
function withLiveRoute(gestures: () => void) {
  nav.live = true;
  try {
    gestures();
  } finally {
    nav.live = false;
  }
}

/**
 * Selects repositories the way a user would (click, then Cmd+click) and
 * waits for the filtered view to load, since selecting filters the inbox.
 * The previous rows stay on screen while it loads, so the wait is on the
 * refetch: the refresh button stays disabled until the list settles.
 */
async function selectRepos(...names: string[]) {
  withLiveRoute(() => {
    names.forEach((name, i) => {
      act(() => {
        fireEvent.click(
          screen.getByRole("button", { name: `Filter by ${name}` }),
          i === 0 ? {} : { metaKey: true }
        );
      });
    });
  });
  await waitForSettledList();
  expect(screen.getAllByText("Fix flaky login redirect").length).toBeGreaterThan(0);
}

/**
 * Waits for the current view's own data. The previous view's rows stay on
 * screen while a filter change loads, and the refresh button stays disabled
 * until the new view lands.
 */
async function waitForSettledList() {
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Refresh inbox from GitHub" })).toBeEnabled()
  );
}

const firstItem: InboxItem = {
  id: "n_001",
  repositoryId: "acme--web",
  repositoryName: "acme/web",
  subject: "Fix flaky login redirect",
  subjectType: "PullRequest",
  subjectState: "closed",
  reason: "mention",
  prMerged: false,
  createdAt: Date.parse("2026-01-15T10:00:00Z"),
  isRead: 0,
  isDone: 0,
  sourceUrl: "https://github.com/acme/web/pull/1",
  due: true,
  dueLabel: null,
};

const secondItem: InboxItem = {
  id: "n_002",
  repositoryId: "acme--api",
  repositoryName: "acme/api",
  subject: "Bump the linter",
  subjectType: "Issue",
  subjectState: "open",
  reason: "subscribed",
  prMerged: false,
  createdAt: Date.parse("2026-01-15T09:00:00Z"),
  isRead: 1,
  isDone: 0,
  sourceUrl: "https://github.com/acme/api/issues/7",
  due: true,
  dueLabel: null,
};

const notificationsPayload = {
  lastSyncAt: null,
  stale: false,
  mainFlow: [firstItem, secondItem],
  collapsedSection: [],
  facets: {
    types: [{ value: "pull_request", label: "Pull requests", count: 1 }],
    repos: [
      { id: "acme--web", fullName: "acme/web", main: 1, quiet: 0, isSnoozed: false },
      { id: "acme--api", fullName: "acme/api", main: 1, quiet: 0, isSnoozed: false },
    ],
  },
};

const digestPayload = {
  ...notificationsPayload,
  collapsedSection: [
    {
      repositoryId: "acme--api",
      repositoryName: "acme/api",
      rhythm: "weekly",
      nextDueAt: Date.parse("2026-01-22T09:00:00Z"),
      nextDueLabel: "in 7 days",
      pendingCount: 2,
      isSnoozed: false,
      snoozeLabel: "Not snoozed",
    },
  ],
};

interface StubOptions {
  notifications?: unknown;
  connection?: unknown;
  thread?: unknown;
  /** Fail the first notifications read, then behave normally. */
  failFirstNotifications?: boolean;
}

type FetchMock = ReturnType<typeof installFetch>;

/** Routes every request the inbox screen makes to a canned response. */
function installFetch(options: StubOptions = {}) {
  let failNext = options.failFirstNotifications === true;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    void init;
    const url = String(input);
    if (url.includes("/api/notifications/bulk")) {
      return Response.json({ updated: 1, action: "done" });
    }
    if (url.includes("/api/notifications")) {
      if (failNext) {
        failNext = false;
        throw new Error("network unavailable");
      }
      return Response.json(options.notifications ?? notificationsPayload);
    }
    if (url.includes("/api/connection")) {
      return Response.json(options.connection ?? { connected: true });
    }
    // The sync endpoint has to be matched before the thread one, because
    // "/api/thread/sync" also contains "/api/thread".
    if (url.includes("/api/thread/sync")) {
      return Response.json({ id: "n_002", item: { subject: "Bump the linter" } });
    }
    if (url.includes("/api/thread")) {
      return Response.json(
        options.thread ?? { content: null, comments: [], checks: null, runs: [] }
      );
    }
    if (url.includes("/api/sync")) {
      return Response.json({ fresh: true, pollIntervalSecs: 60, lastSyncAt: Date.now() });
    }
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** The recorded calls whose first argument is exactly this url. */
function callsTo(fetchMock: FetchMock, url: string) {
  return fetchMock.mock.calls.filter(([input]) => String(input) === url);
}

describe("inbox screen", () => {
  beforeEach(() => {
    nav.params = new URLSearchParams("");
    localStorage.clear();
    sessionStorage.clear();
    resetUIStore();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test("loads the notification list from the API and renders it", async () => {
    const fetchMock = installFetch();

    renderWithQuery(<InboxPage />);

    const list = within(await screen.findByRole("list"));
    expect(list.getByText("Fix flaky login redirect")).toBeInTheDocument();
    expect(list.getByText("Bump the linter")).toBeInTheDocument();
    expect(list.getByText("acme/web")).toBeInTheDocument();
    expect(screen.getByText("2 items")).toBeInTheDocument();

    expect(callsTo(fetchMock, "/api/notifications")).toHaveLength(1);
    expect(callsTo(fetchMock, "/api/notifications")[0]?.[0]).toBe("/api/notifications");
  });

  test("shows the empty state when the inbox has no items", async () => {
    installFetch({ notifications: { ...notificationsPayload, mainFlow: [] } });

    renderWithQuery(<InboxPage />);

    expect(await screen.findByText("All caught up")).toBeInTheDocument();
    expect(screen.queryByText("Fix flaky login redirect")).not.toBeInTheDocument();
  });

  test("explains the quiet backlog instead of claiming all is caught up", async () => {
    installFetch({ notifications: { ...digestPayload, mainFlow: [] } });

    renderWithQuery(<InboxPage />);

    expect(await screen.findByText("Main flow is clear")).toBeInTheDocument();
    expect(screen.getByText(/2 pending in Quiet until due/)).toBeInTheDocument();
    expect(screen.queryByText("All caught up")).not.toBeInTheDocument();
  });

  test("a quiet repo filter explains the backlog and offers immediate", async () => {
    const fetchMock = installFetch({
      notifications: { ...digestPayload, mainFlow: [] },
    });
    nav.params = new URLSearchParams("repo=acme--api");

    renderWithQuery(<InboxPage />);

    expect(await screen.findByText("2 pending in acme/api")).toBeInTheDocument();
    expect(screen.getByText(/until the weekly digest is due/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Switch to immediate" }));

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/repositories/acme--api")).toHaveLength(1);
    });
    const [, init] = callsTo(fetchMock, "/api/repositories/acme--api")[0]!;
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(String(init?.body))).toEqual({ rhythm: "immediate" });
  });

  test("a snoozed repo filter offers unsnooze instead of immediate", async () => {
    const fetchMock = installFetch({
      notifications: {
        ...digestPayload,
        mainFlow: [],
        collapsedSection: [
          { ...digestPayload.collapsedSection[0]!, isSnoozed: true, snoozeLabel: "tomorrow" },
        ],
      },
    });
    nav.params = new URLSearchParams("repo=acme--api");

    renderWithQuery(<InboxPage />);

    expect(await screen.findByText("2 pending in acme/api")).toBeInTheDocument();
    expect(screen.getByText(/Snoozed until tomorrow/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Unsnooze" }));

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/repositories/acme--api")).toHaveLength(1);
    });
    const [, init] = callsTo(fetchMock, "/api/repositories/acme--api")[0]!;
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(String(init?.body))).toEqual({ snoozedUntil: null });
  });

  test("shows the error state and recovers when the retry succeeds", async () => {
    const fetchMock = installFetch({ failFirstNotifications: true });

    renderWithQuery(<InboxPage />);

    expect(await screen.findByText("Inbox failed to load")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("Fix flaky login redirect")).toBeInTheDocument();
    expect(callsTo(fetchMock, "/api/notifications")).toHaveLength(2);
  });

  test("a type filter change replaces the route with the matching query string", async () => {
    installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("button", { name: "Filter by Pull requests" }));

    expect(nav.replace).toHaveBeenCalledWith("/?type=pull_request");
  });

  test("an age filter change replaces the route with the matching query string", async () => {
    installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("button", { name: "Age: All time" }));
    fireEvent.click(screen.getByRole("radio", { name: "Filter by age Last 7 days" }));

    expect(nav.replace).toHaveBeenCalledWith("/?age=7d");
  });

  test("state filter is multi-select", async () => {
    installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("button", { name: "State: Unread" }));
    // State dropdown starts with unread checked only.
    expect(screen.getByRole("checkbox", { name: "Filter by state Unread" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Filter by state Done" })).not.toBeChecked();

    fireEvent.click(screen.getByRole("checkbox", { name: "Filter by state Done" }));

    expect(nav.replace).toHaveBeenCalledWith("/?state=all");
  });

  test("Escape closes an open filter dropdown without clearing row selection", async () => {
    installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("checkbox", { name: "Select all visible" }));
    expect(await screen.findByText("2 selected")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Age: All time" }));
    expect(screen.getByRole("dialog", { name: "Age filters" })).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });

    expect(screen.queryByRole("dialog", { name: "Age filters" })).not.toBeInTheDocument();
    expect(screen.getByText("2 selected")).toBeInTheDocument();
  });

  test("a repository filter change replaces the route with the matching query string", async () => {
    installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("button", { name: "Filter by acme/api" }));

    expect(nav.replace).toHaveBeenCalledWith("/?repo=acme--api");
  });

  test("a toggle that undoes a pending repository change is still written", async () => {
    installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    // The route has not caught up between the two clicks.
    const web = screen.getByRole("button", { name: "Filter by acme/web" });
    fireEvent.click(web, { metaKey: true });
    fireEvent.click(web, { metaKey: true });

    expect(nav.replace).toHaveBeenNthCalledWith(1, "/?repo=acme--web");
    expect(nav.replace).toHaveBeenLastCalledWith("/");
  });

  test("an outside return to all repositories drops a request that already landed", async () => {
    installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    withLiveRoute(() => {
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: "Filter by acme/web" }));
      });
    });
    expect(nav.params.toString()).toBe("repo=acme--web");
    // Back to everything from outside the sidebar (browser back, a link).
    act(() => {
      nav.params = new URLSearchParams("");
      for (const listener of nav.listeners) listener();
    });

    fireEvent.click(screen.getByRole("button", { name: "Filter by Pull requests" }));

    expect(nav.replace).toHaveBeenLastCalledWith("/?type=pull_request");
  });

  test("a quick type click then repository click keeps both filters", async () => {
    installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("button", { name: "Filter by Pull requests" }));
    fireEvent.click(screen.getByRole("button", { name: "Filter by acme/web" }), { metaKey: true });

    expect(nav.replace).toHaveBeenLastCalledWith("/?repo=acme--web&type=pull_request");
  });

  test("the sidebar repository search box narrows the repo list on the live page", async () => {
    installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    const input = screen.getByRole("searchbox", { name: "Filter repositories" });
    fireEvent.change(input, { target: { value: "web" } });

    expect(screen.getByRole("button", { name: "Filter by acme/web" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Filter by acme/api" })).not.toBeInTheDocument();
  });

  test("snoozing a repo from the sidebar patches the repository", async () => {
    const fetchMock = installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("button", { name: "Actions for acme/web" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^Snooze/ }));
    const submenu = screen.getByRole("menu", { name: "Snooze acme/web" });
    fireEvent.click(within(submenu).getByRole("menuitem", { name: /In 1 hour/ }));

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/repositories/acme--web")).toHaveLength(1);
    });
    const [, init] = callsTo(fetchMock, "/api/repositories/acme--web")[0]!;
    expect(init?.method).toBe("PATCH");
    const body = JSON.parse(String(init?.body)) as { snoozedUntil?: unknown };
    expect(typeof body.snoozedUntil).toBe("number");
    expect(body.snoozedUntil as number).toBeGreaterThan(Date.now());
  });

  test("changing a repo rhythm from the sidebar patches the repository", async () => {
    const fetchMock = installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("button", { name: "Actions for acme/web" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^Rhythm/ }));
    const submenu = screen.getByRole("menu", { name: "Rhythm acme/web" });
    fireEvent.click(within(submenu).getByRole("menuitem", { name: "Immediate" }));

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/repositories/acme--web")).toHaveLength(1);
    });
    const [, init] = callsTo(fetchMock, "/api/repositories/acme--web")[0]!;
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(String(init?.body))).toEqual({ rhythm: "immediate" });
  });

  test("Escape closes the drawer", async () => {
    installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByText("Fix flaky login redirect"));
    expect(await screen.findByRole("dialog", { name: "Preview drawer" })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Preview drawer" })).not.toBeInTheDocument();
    });
  });

  test("a palette request for an item outside the current filter still opens the drawer", async () => {
    installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    const ghost: InboxItem = {
      id: "n_999",
      repositoryId: "acme--web",
      repositoryName: "acme/web",
      subject: "Collapsed digest item the filter hides",
      subjectType: "PullRequest",
      subjectState: "open",
      reason: "subscribed",
      prMerged: false,
      createdAt: Date.now(),
      isRead: 0,
      isDone: 0,
      sourceUrl: "https://github.com/acme/web/pull/999",
      due: true,
      dueLabel: null,
    };
    act(() => {
      useUIStore.getState().requestOpenThread(ghost.id, ghost.repositoryId, ghost);
    });

    const drawer = await screen.findByRole("dialog", { name: "Preview drawer" });
    expect(drawer).toHaveTextContent("Collapsed digest item the filter hides");
  });

  test("a bulk action posts the selected ids and the action to the bulk endpoint", async () => {
    const fetchMock = installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("checkbox", { name: "Select all visible" }));
    expect(await screen.findByText("2 selected")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Done" }));

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
    const [url, init] = callsTo(fetchMock, "/api/notifications/bulk")[0]!;
    expect(String(url)).toBe("/api/notifications/bulk");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      ids: ["n_001", "n_002"],
      action: "done",
    });

    // The optimistic update is followed by a reload of the list.
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications")).toHaveLength(2);
    });
  });

  test("a bulk done updates the sidebar counts before the server answers", async () => {
    const releaseItems: InboxItem[] = [
      {
        ...firstItem,
        id: "n_101",
        repositoryId: "acme--web",
        repositoryName: "acme/web",
        subject: "Release v2.0 ships",
        subjectType: "Release",
        subjectState: "open",
        reason: "release",
      },
      {
        ...firstItem,
        id: "n_102",
        repositoryId: "acme--api",
        repositoryName: "acme/api",
        subject: "Release v2.1 ships",
        subjectType: "Release",
        subjectState: "open",
        reason: "release",
      },
    ];
    const releaseFacets = {
      types: [
        { value: "all", label: "All", count: 2 },
        { value: "release", label: "Release", count: 2 },
      ],
      repos: [
        { id: "acme--web", fullName: "acme/web", main: 1, quiet: 0, isSnoozed: false },
        { id: "acme--api", fullName: "acme/api", main: 1, quiet: 0, isSnoozed: false },
      ],
    };
    const releasePayload = {
      lastSyncAt: null,
      stale: false,
      mainFlow: releaseItems,
      collapsedSection: [],
      facets: releaseFacets,
    };
    const emptiedPayload = {
      lastSyncAt: null,
      stale: false,
      mainFlow: [],
      collapsedSection: [],
      facets: {
        types: [
          { value: "all", label: "All", count: 0 },
          { value: "release", label: "Release", count: 0 },
        ],
        repos: [
          { id: "acme--web", fullName: "acme/web", main: 0, quiet: 0, isSnoozed: false },
          { id: "acme--api", fullName: "acme/api", main: 0, quiet: 0, isSnoozed: false },
        ],
      },
    };
    let notifCalls = 0;
    let resolveBulk: (value: Response) => void = () => {};
    const bulkGate = new Promise<Response>((resolve) => {
      resolveBulk = resolve;
    });
    const gatedFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) return bulkGate;
      if (url.includes("/api/notifications")) {
        notifCalls += 1;
        return Response.json(notifCalls === 1 ? releasePayload : emptiedPayload);
      }
      if (url.includes("/api/connection")) {
        return Response.json({ connected: true });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", gatedFetch);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Release v2.0 ships");
    expect(
      within(screen.getByRole("button", { name: "Show all" })).getByText("2")
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("checkbox", { name: "Select all visible" }));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));

    // The bulk request is still gated, so any count change is optimistic.
    expect(
      await within(screen.getByRole("button", { name: "Show all" })).findByText("0")
    ).toBeInTheDocument();
    expect(
      await within(screen.getByRole("button", { name: "Filter by Release" })).findByText(
        "0"
      )
    ).toBeInTheDocument();

    resolveBulk(Response.json({ updated: 2, action: "done" }));
    await waitFor(() => {
      expect(notifCalls).toBeGreaterThanOrEqual(2);
    });
    expect(
      within(screen.getByRole("button", { name: "Show all" })).getByText("0")
    ).toBeInTheDocument();
  });

  test("in the all view, bulk done marks rows in place instead of removing them", async () => {
    let resolveBulk: (value: Response) => void = () => {};
    const bulkGate = new Promise<Response>((resolve) => {
      resolveBulk = resolve;
    });
    const gatedFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) return bulkGate;
      if (url.includes("/api/notifications")) return Response.json(notificationsPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      if (url.includes("/api/sync")) {
        return Response.json({ fresh: true, pollIntervalSecs: 60, lastSyncAt: Date.now() });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", gatedFetch);
    nav.params = new URLSearchParams("state=all");

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("checkbox", { name: "Select all visible" }));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));

    // The bulk request is still gated and the all view keeps done rows, so
    // both subjects must stay visible instead of flashing out and back.
    expect(await screen.findByText("Fix flaky login redirect")).toBeInTheDocument();
    expect(screen.getByText("Bump the linter")).toBeInTheDocument();

    resolveBulk(Response.json({ updated: 2, action: "done" }));
    await waitFor(() => {
      expect(gatedFetch.mock.calls.filter(([input]) => String(input) === "/api/notifications/bulk")).toHaveLength(1);
    });
    expect(screen.getByText("Fix flaky login redirect")).toBeInTheDocument();
    expect(screen.getByText("Bump the linter")).toBeInTheDocument();
  });

  test("a pre-commit refetch while bulk is pending never restores removed rows", async () => {
    let notifCalls = 0;
    let resolveBulk: (value: Response) => void = () => {};
    const bulkGate = new Promise<Response>((resolve) => {
      resolveBulk = resolve;
    });
    let resolveSlow: (value: Response) => void = () => {};
    const slowGate = new Promise<Response>((resolve) => {
      resolveSlow = resolve;
    });
    let resolveFinal: (value: Response) => void = () => {};
    const finalGate = new Promise<Response>((resolve) => {
      resolveFinal = resolve;
    });
    const stalePayload = { ...notificationsPayload };
    const emptiedPayload = { ...notificationsPayload, mainFlow: [] };
    const racingFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) return bulkGate;
      if (url.includes("/api/notifications")) {
        notifCalls += 1;
        if (notifCalls === 1) return Response.json(notificationsPayload);
        if (notifCalls === 2) return slowGate;
        return finalGate;
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      if (url.includes("/api/sync")) {
        return Response.json({ fresh: true, pollIntervalSecs: 60, lastSyncAt: Date.now() });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", racingFetch);

    const { client } = renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("checkbox", { name: "Select all visible" }));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(await screen.findByText("All caught up")).toBeInTheDocument();

    // Background refetch starts against the pre-commit database.
    void client.invalidateQueries({ queryKey: ["notifications"] });
    await waitFor(() => expect(notifCalls).toBeGreaterThanOrEqual(2));

    // The pre-commit GET resolves while the bulk action is still pending.
    resolveSlow(Response.json(stalePayload));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText("Fix flaky login redirect")).not.toBeInTheDocument();

    resolveBulk(Response.json({ updated: 2, action: "done" }));
    await waitFor(() => expect(notifCalls).toBeGreaterThanOrEqual(3));
    // The confirm refetch is still in flight: intents are held until it
    // lands, so the stale snapshot cannot flash back in between.
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText("Fix flaky login redirect")).not.toBeInTheDocument();
    resolveFinal(Response.json(emptiedPayload));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText("Fix flaky login redirect")).not.toBeInTheDocument();
    expect(screen.queryByText("Bump the linter")).not.toBeInTheDocument();
  });

  test("a mid-triage manual refresh with a pre-commit response keeps removed rows absent", async () => {
    let notifCalls = 0;
    let resolveBulk: (value: Response) => void = () => {};
    const bulkGate = new Promise<Response>((resolve) => {
      resolveBulk = resolve;
    });
    let resolveSlow: (value: Response) => void = () => {};
    const slowGate = new Promise<Response>((resolve) => {
      resolveSlow = resolve;
    });
    let resolveFinal: (value: Response) => void = () => {};
    const finalGate = new Promise<Response>((resolve) => {
      resolveFinal = resolve;
    });
    const stalePayload = { ...notificationsPayload };
    const emptiedPayload = { ...notificationsPayload, mainFlow: [] };
    const racingFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) return bulkGate;
      if (url.includes("/api/notifications")) {
        notifCalls += 1;
        if (notifCalls === 1) return Response.json(notificationsPayload);
        if (notifCalls === 2) return slowGate;
        return finalGate;
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      if (url.includes("/api/sync")) {
        return Response.json({ fresh: true, pollIntervalSecs: 60, lastSyncAt: Date.now() });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", racingFetch);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("checkbox", { name: "Select all visible" }));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(await screen.findByText("All caught up")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Refresh inbox from GitHub" }));
    await waitFor(() => expect(notifCalls).toBeGreaterThanOrEqual(2));

    resolveSlow(Response.json(stalePayload));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText("Fix flaky login redirect")).not.toBeInTheDocument();

    resolveBulk(Response.json({ updated: 2, action: "done" }));
    await waitFor(() => expect(notifCalls).toBeGreaterThanOrEqual(3));
    // The confirm refetch is still in flight: intents are held until it
    // lands, so the stale snapshot cannot flash back in between.
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText("Fix flaky login redirect")).not.toBeInTheDocument();
    resolveFinal(Response.json(emptiedPayload));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText("Fix flaky login redirect")).not.toBeInTheDocument();
    expect(screen.queryByText("Bump the linter")).not.toBeInTheDocument();
  });

  test("a queued depth shows the waiting banner", async () => {
    installFetch({ notifications: { ...notificationsPayload, queueDepth: 2 } });
    renderWithQuery(<InboxPage />);
    expect(await screen.findByText(/2 changes waiting for GitHub/)).toBeInTheDocument();
  });

  test("no queued depth hides the waiting banner", async () => {
    installFetch({ notifications: { ...notificationsPayload, queueDepth: 0 } });
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");
    expect(screen.queryByText(/waiting for GitHub/)).not.toBeInTheDocument();
  });

  test("repo-wide done on a quiet repo states the hidden pending items", async () => {
    const quietGroup = {
      repositoryId: "acme--api",
      repositoryName: "acme/api",
      rhythm: "weekly",
      nextDueAt: Date.parse("2026-01-22T09:00:00Z"),
      nextDueLabel: "in 7 days",
      pendingCount: 2,
      isSnoozed: false,
      snoozeLabel: "Not snoozed",
    };
    const quietPayload = {
      lastSyncAt: null,
      stale: false,
      mainFlow: [firstItem],
      collapsedSection: [quietGroup],
      facets: {
        types: [{ value: "pull_request", label: "Pull requests", count: 1 }],
        repos: [
          { id: "acme--web", fullName: "acme/web", main: 1, quiet: 0, isSnoozed: false },
          { id: "acme--api", fullName: "acme/api", main: 0, quiet: 2, isSnoozed: false },
        ],
      },
    };
    const emptiedQuiet = {
      ...quietPayload,
      collapsedSection: [],
      facets: {
        ...quietPayload.facets,
        repos: quietPayload.facets.repos.map((r) => ({ ...r, quiet: 0 })),
      },
    };
    let notifCalls = 0;
    const quietFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        return Response.json({ updated: 2, action: "done", repositoryId: "acme--api" });
      }
      if (url.includes("/api/notifications")) {
        notifCalls += 1;
        return Response.json(notifCalls === 1 ? quietPayload : emptiedQuiet);
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      if (url.includes("/api/sync")) {
        return Response.json({ fresh: true, pollIntervalSecs: 60, lastSyncAt: Date.now() });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", quietFetch);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.contextMenu(screen.getByText("acme/api"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark all as done (2)" }));
    expect(
      await screen.findByText("acme/api marked done, including 2 hidden pending items.")
    ).toBeInTheDocument();
    await waitFor(() => expect(quietFetch.mock.calls.length).toBeGreaterThan(2));
    expect(screen.queryByText("acme/api")).not.toBeInTheDocument();
    expect(screen.getByText("Fix flaky login redirect")).toBeInTheDocument();
  });

  test("a mid-triage filter switch shows the new view, not the old rows", async () => {
    let bulkResolve: (value: Response) => void = () => {};
    const bulkGate = new Promise<Response>((resolve) => {
      bulkResolve = resolve;
    });
    let doneCalls = 0;
    const doneItem = { ...firstItem, isDone: 1 };
    const doneEmpty = {
      ...notificationsPayload,
      mainFlow: [],
      collapsedSection: [],
    };
    const doneFull = {
      ...notificationsPayload,
      mainFlow: [doneItem],
      collapsedSection: [],
    };
    const switchingFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) return bulkGate;
      if (url.includes("/api/notifications")) {
        if (url.includes("state=done")) {
          doneCalls += 1;
          return Response.json(doneCalls === 1 ? doneEmpty : doneFull);
        }
        return Response.json(notificationsPayload);
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      if (url.includes("/api/sync")) {
        return Response.json({ fresh: true, pollIntervalSecs: 60, lastSyncAt: Date.now() });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", switchingFetch);

    const { rerender } = renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("checkbox", { name: "Select Fix flaky login redirect" }));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(screen.queryByText("Fix flaky login redirect")).not.toBeInTheDocument();
    });
    expect(screen.getByText("Bump the linter")).toBeInTheDocument();

    // Switch to the done view while the bulk action is still pending.
    nav.params = new URLSearchParams("state=done");
    rerender(<InboxPage />);
    await waitFor(() => expect(doneCalls).toBeGreaterThanOrEqual(1));
    expect(await screen.findByText("Nothing finished yet")).toBeInTheDocument();
    expect(screen.queryByText("Fix flaky login redirect")).not.toBeInTheDocument();
    expect(screen.queryByText("Bump the linter")).not.toBeInTheDocument();
    expect(await screen.findByText("Nothing finished yet")).toBeInTheDocument();
    expect(screen.queryByText("Fix flaky login redirect")).not.toBeInTheDocument();
    expect(screen.queryByText("Bump the linter")).not.toBeInTheDocument();

    // The confirm refetch lands the finished row in the done view.
    bulkResolve(Response.json({ updated: 1, action: "done" }));
    expect(await screen.findByText("Fix flaky login redirect")).toBeInTheDocument();
  });

  /**
   * Switches to `query` while its fetch is gated, then checks the old view
   * stays on screen with no skeleton until the new rows swap in at once.
   */
  async function switchWithoutFlash(query: string, payload: unknown) {
    let release: (value: Response) => void = () => {};
    const gate = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const switchingFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications")) {
        if (url.includes(query)) return gate;
        return Response.json(notificationsPayload);
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", switchingFetch);

    const { rerender } = renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    nav.params = new URLSearchParams(query);
    rerender(<InboxPage />);
    await waitFor(() =>
      expect(
        switchingFetch.mock.calls.some(([input]) => String(input).includes(query))
      ).toBe(true)
    );
    // While the new view loads, the old rows stay put and nothing flashes.
    expect(screen.queryByRole("status", { name: "Loading inbox" })).toBeNull();
    expect(screen.getByText("Fix flaky login redirect")).toBeInTheDocument();
    expect(screen.getByText("Bump the linter")).toBeInTheDocument();

    release(Response.json(payload));
  }

  test("a filter switch keeps the old rows until the new view swaps in", async () => {
    await switchWithoutFlash("repo=acme--api", {
      ...notificationsPayload,
      mainFlow: [secondItem],
    });
    await waitFor(() =>
      expect(screen.queryByText("Fix flaky login redirect")).not.toBeInTheDocument()
    );
    expect(screen.getByText("Bump the linter")).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Loading inbox" })).toBeNull();
  });

  test("a switch to an empty view swaps straight to its empty state", async () => {
    await switchWithoutFlash("state=done", {
      ...notificationsPayload,
      mainFlow: [],
      collapsedSection: [],
    });
    expect(await screen.findByText("Nothing finished yet")).toBeInTheDocument();
    expect(screen.queryByText("Fix flaky login redirect")).not.toBeInTheDocument();
    expect(screen.queryByText("Bump the linter")).not.toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Loading inbox" })).toBeNull();
  });

  test("the first load still shows the loading placeholder", async () => {
    let release: (value: Response) => void = () => {};
    const gate = new Promise<Response>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("/api/notifications")) return gate;
        return Response.json({ connected: true });
      })
    );
    renderWithQuery(<InboxPage />);
    expect(await screen.findByRole("status", { name: "Loading inbox" })).toBeInTheDocument();
    release(Response.json(notificationsPayload));
    expect(await screen.findByText("Fix flaky login redirect")).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Loading inbox" })).toBeNull();
  });

  test("revisiting a stale cached view shows its rows during the refetch", async () => {
    let resolveRefetch: (value: Response) => void = () => {};
    const refetchGate = new Promise<Response>((resolve) => {
      resolveRefetch = resolve;
    });
    let doneCalls = 0;
    const doneItem: InboxItem = {
      ...secondItem,
      id: "d_001",
      repositoryId: "acme--web",
      repositoryName: "acme/web",
      subject: "Old finished thing",
      isRead: 1,
      isDone: 1,
      sourceUrl: "https://github.com/acme/api/issues/8",
    };
    const seededDone = {
      ...notificationsPayload,
      mainFlow: [doneItem],
      collapsedSection: [],
    };
    const revisitingFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications")) {
        if (url.includes("state=done")) {
          doneCalls += 1;
          if (doneCalls === 1) return Response.json(seededDone);
          return refetchGate;
        }
        return Response.json(notificationsPayload);
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      if (url.includes("/api/sync")) {
        return Response.json({ fresh: true, pollIntervalSecs: 60, lastSyncAt: Date.now() });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", revisitingFetch);

    const { client, rerender } = renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    // Seed the done cache with an immediate load.
    nav.params = new URLSearchParams("state=done");
    rerender(<InboxPage />);
    await screen.findByText("Old finished thing");

    // Step back to the unread view and age the done cache past its
    // stale window so the next visit refetches.
    nav.params = new URLSearchParams("");
    rerender(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");
    client.invalidateQueries({
      queryKey: queryKeys.notifications({
        repos: [],
        states: ["done"],
        types: [],
        ages: [],
      }),
    });

    // Revisit done while its refetch is gated: the cached rows must show
    // instead of the empty state.
    nav.params = new URLSearchParams("state=done");
    rerender(<InboxPage />);
    expect(await screen.findByText("Old finished thing")).toBeInTheDocument();
    expect(screen.queryByText("Nothing finished yet")).not.toBeInTheDocument();

    // The settling refetch refreshes the view with fresh truth.
    resolveRefetch(
      Response.json({
        ...notificationsPayload,
        mainFlow: [{ ...doneItem, subject: "New finished thing" }],
        collapsedSection: [],
      })
    );
    expect(await screen.findByText("New finished thing")).toBeInTheDocument();
  });

  test("a thread gone on GitHub stays gone while a bulk triage is pending", async () => {
    let resolveBulk: (value: Response) => void = () => {};
    const bulkGate = new Promise<Response>((resolve) => {
      resolveBulk = resolve;
    });
    let gone = false;
    let bulkConfirmed = false;
    const racingFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) return bulkGate;
      if (url.includes("/api/thread/sync")) {
        gone = true;
        return Response.json({ gone: true, id: "n_002" });
      }
      if (url.includes("/api/notifications")) {
        if (bulkConfirmed) {
          return Response.json({ ...notificationsPayload, mainFlow: [], collapsedSection: [] });
        }
        return Response.json(
          gone
            ? { ...notificationsPayload, mainFlow: [firstItem] }
            : notificationsPayload
        );
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      if (url.includes("/api/sync")) {
        return Response.json({ fresh: true, pollIntervalSecs: 60, lastSyncAt: Date.now() });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", racingFetch);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    // Start a bulk triage and leave it unconfirmed.
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Fix flaky login redirect" }));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByText("Fix flaky login redirect")).not.toBeInTheDocument();
    expect(screen.getByText("Bump the linter")).toBeInTheDocument();

    // Meanwhile a per-item sync learns the other thread is gone on GitHub.
    fireEvent.click(screen.getByRole("button", { name: "Actions for Bump the linter" }));
    const menu = await screen.findByRole("menu", { name: "Actions for Bump the linter" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Sync this item/ }));

    // The gone thread must stay gone even though the bulk intent is pending.
    await waitFor(() => {
      expect(screen.queryByText("Bump the linter")).not.toBeInTheDocument();
    });

    // The bulk confirm keeps both rows gone.
    resolveBulk(Response.json({ updated: 1, action: "done" }));
    bulkConfirmed = true;
    expect(await screen.findByText("All caught up")).toBeInTheDocument();
    expect(screen.queryByText("Fix flaky login redirect")).not.toBeInTheDocument();
    expect(screen.queryByText("Bump the linter")).not.toBeInTheDocument();
  });

  test("a triage action from the drawer closes the drawer and posts the item", async () => {
    const fetchMock = installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByText("Fix flaky login redirect"));
    const drawer = await screen.findByRole("dialog", { name: "Preview drawer" });
    fireEvent.click(within(drawer).getByRole("button", { name: "Done" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Preview drawer" })).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
    const [, init] = callsTo(fetchMock, "/api/notifications/bulk")[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({ ids: ["n_001"], action: "done" });
  });

  test("syncing one item posts the id of that item", async () => {
    const fetchMock = installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    // The menu of the second row, so the id has to be the second one.
    fireEvent.click(screen.getByRole("button", { name: "Actions for Bump the linter" }));
    const menu = await screen.findByRole("menu", { name: "Actions for Bump the linter" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Sync this item/ }));

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/thread/sync")).toHaveLength(1);
    });
    const [, init] = callsTo(fetchMock, "/api/thread/sync")[0]!;
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ id: "n_002" });
  });

  test("the keyboard selects the focused row", async () => {    installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "x" });

    expect(await screen.findByText("1 selected")).toBeInTheDocument();
  });

  test("the d key marks the focused row done", async () => {
    const fetchMock = installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "d" });

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
    const [, init] = callsTo(fetchMock, "/api/notifications/bulk")[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({ ids: ["n_001"], action: "done" });
  });

  test("Shift+D opens details for the focused row", async () => {
    installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "D" });
    expect(screen.queryByRole("dialog", { name: "Preview drawer" })).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: "D", shiftKey: true });
    expect(await screen.findByRole("dialog", { name: "Preview drawer" })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "D", shiftKey: true });
    expect(await screen.findByRole("dialog", { name: "Preview drawer" })).toBeInTheDocument();
  });

  test("the item menu copies the source link and says so", async () => {
    installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("button", { name: "Actions for Fix flaky login redirect" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Copy link/ }));

    expect(await screen.findByText("Link copied to clipboard.")).toBeInTheDocument();
  });

  test("the repo menu copies the repo link and says so", async () => {
    installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("button", { name: "Actions for acme/web" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy repo link" }));

    expect(await screen.findByText("Repo link copied to clipboard.")).toBeInTheDocument();
  });

  test("the question mark opens the shortcuts help", async () => {
    installFetch();
    renderWithQuery(
      <AppShell>
        <InboxPage />
      </AppShell>
    );
    await screen.findByText("Fix flaky login redirect");

    fireEvent.keyDown(window, { key: "?" });

    expect(await screen.findByRole("dialog", { name: "Keyboard shortcuts" })).toBeInTheDocument();
  });

  test("a bulk action that fails restores the previous list and reports it", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        return new Response("nope", { status: 500 });
      }
      if (url.includes("/api/notifications")) {
        return Response.json(notificationsPayload);
      }
      if (url.includes("/api/connection")) {
        return Response.json({ connected: true });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("checkbox", { name: "Select all visible" }));
    await screen.findByText("2 selected");
    fireEvent.click(screen.getByRole("button", { name: "Done" }));

    expect(await screen.findByText("Action failed. Restored previous state.")).toBeInTheDocument();
    expect(screen.getByText("Fix flaky login redirect")).toBeInTheDocument();
  });

  test("renders the quiet digest list after opening the quiet view", async () => {
    installFetch({ notifications: digestPayload });

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("button", { name: "Show all quiet repositories" }));

    const lists = await screen.findAllByRole("region", { name: "Quiet digests" });
    expect(lists).toHaveLength(2);
    const main = within(lists[1]!);
    expect(main.getByText("acme/api")).toBeInTheDocument();
    expect(main.getByText("weekly")).toBeInTheDocument();
  });

  test("the quiet menu shows the full digest list in the main column", async () => {
    installFetch({ notifications: digestPayload });

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    // Sidebar holds only the All entry; the digest rows live in the main column.
    expect(screen.queryByText("due in 7 days")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show all quiet repositories" }));

    // Main column now shows the full-width digest list.
    expect(await screen.findByText("due in 7 days")).toBeInTheDocument();

    // Picking a real filter leaves the quiet view again.
    fireEvent.click(screen.getByRole("button", { name: "Filter by Pull requests" }));

    await waitFor(() => {
      expect(screen.queryByText("due in 7 days")).not.toBeInTheDocument();
    });
    expect(nav.replace).toHaveBeenCalledWith("/?type=pull_request");
  });

  test("clicking the shown filter row leaves Quiet without rewriting the URL", async () => {
    nav.params = new URLSearchParams("type=pull_request");
    installFetch({ notifications: digestPayload });

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");
    fireEvent.click(screen.getByRole("button", { name: "Show all quiet repositories" }));
    expect(await screen.findByText("due in 7 days")).toBeInTheDocument();

    const writes = nav.replace.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Filter by Pull requests" }));

    await waitFor(() => {
      expect(screen.queryByText("due in 7 days")).not.toBeInTheDocument();
    });
    expect(nav.replace.mock.calls.length).toBe(writes);
  });

  test("the shortcuts help opens from the header and closes with Escape", async () => {
    installFetch();
    renderWithQuery(
      <AppShell>
        <InboxPage />
      </AppShell>
    );
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("button", { name: "Show keyboard shortcuts" }));
    expect(await screen.findByRole("dialog", { name: "Keyboard shortcuts" })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).not.toBeInTheDocument();
    });
  });

  test("the refresh button syncs from GitHub and reloads the list", async () => {
    const fetchMock = installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("button", { name: "Refresh inbox from GitHub" }));

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/sync")).toHaveLength(1);
    });
    const [, init] = callsTo(fetchMock, "/api/sync")[0]!;
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe("{}");
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications").length).toBeGreaterThanOrEqual(2);
    });
  });

  test("shift-clicking refresh and requesting a full sync post full: true to /api/sync", async () => {
    const fetchMock = installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("button", { name: "Refresh inbox from GitHub" }), {
      shiftKey: true,
    });

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/sync")).toHaveLength(1);
    });
    expect(callsTo(fetchMock, "/api/sync")[0]![1]?.body).toBe(JSON.stringify({ full: true }));

    act(() => {
      useUIStore.getState().requestFullSync();
    });

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/sync")).toHaveLength(2);
    });
    expect(callsTo(fetchMock, "/api/sync")[1]![1]?.body).toBe(JSON.stringify({ full: true }));
  });

  test("holding Shift enables Shift+click full sync inside the poll window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-15T10:00:00Z"));
    const fetchMock = installFetch({
      notifications: {
        ...notificationsPayload,
        lastSyncAt: Date.parse("2026-01-15T10:00:00Z"),
      },
    });

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    const refreshBtn = screen.getByRole("button", { name: "Refresh inbox from GitHub" });
    expect(refreshBtn).toBeDisabled();

    fireEvent.keyDown(window, { key: "Shift", shiftKey: true });
    expect(refreshBtn).toBeEnabled();

    fireEvent.click(refreshBtn, { shiftKey: true });
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/sync")).toHaveLength(1);
    });
    expect(callsTo(fetchMock, "/api/sync")[0]![1]?.body).toBe(JSON.stringify({ full: true }));

    fireEvent.keyUp(window, { key: "Shift", shiftKey: false });
    await waitFor(() => {
      expect(refreshBtn).toBeDisabled();
    });
  });

  test("warns when the GitHub connection is down but still shows the cached list", async () => {
    installFetch({ connection: { connected: false, reason: "auth" } });

    renderWithQuery(<InboxPage />);

    expect(await screen.findByText("GitHub disconnected.")).toBeInTheDocument();
    expect(screen.getByText("Fix flaky login redirect")).toBeInTheDocument();
  });

  test("warns that the cached data is stale", async () => {
    installFetch({
      notifications: {
        ...notificationsPayload,
        lastSyncAt: Date.parse("2026-01-15T10:00:00Z"),
        stale: true,
      },
    });

    renderWithQuery(<InboxPage />);

    expect(await screen.findByText(/Data may be stale\./)).toBeInTheDocument();
    expect(screen.getByText(/Last synced/)).toBeInTheDocument();
  });

  test("the subtitle follows the state filter", async () => {
    installFetch();
    nav.params = new URLSearchParams("state=done");
    renderWithQuery(<InboxPage />);
    expect(
      await screen.findByText("Finished items. Mark anything unread to bring it back.")
    ).toBeInTheDocument();
    cleanup();

    nav.params = new URLSearchParams("state=all");
    renderWithQuery(<InboxPage />);
    expect(
      await screen.findByText("Every notification in one place. Digests stay collapsed until due.")
    ).toBeInTheDocument();
    cleanup();

    nav.params = new URLSearchParams("");
    renderWithQuery(<InboxPage />);
    expect(
      await screen.findByText("Triage unread notifications. Digests stay collapsed until due.")
    ).toBeInTheDocument();
  });

  test("unsubscribe asks for confirmation before sending", async () => {
    const fetchMock = installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("checkbox", { name: "Select Fix flaky login redirect" }));
    await screen.findByText("1 selected");
    fireEvent.click(screen.getByRole("button", { name: "Unsubscribe" }));

    const confirm = await screen.findByRole("alertdialog", { name: /Unsubscribe from/ });
    expect(within(confirm).getByText("Unsubscribe from 1 thread?")).toBeInTheDocument();
    expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(0);

    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });
    expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Unsubscribe" }));
    const retry = await screen.findByRole("alertdialog", { name: /Unsubscribe from/ });
    fireEvent.click(within(retry).getByRole("button", { name: "Unsubscribe" }));

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
    const [, init] = callsTo(fetchMock, "/api/notifications/bulk")[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({ ids: ["n_001"], action: "unsubscribe" });
  });

  test("Escape closes the unsubscribe confirm without touching the selection", async () => {
    installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByRole("checkbox", { name: "Select Fix flaky login redirect" }));
    await screen.findByText("1 selected");
    fireEvent.click(screen.getByRole("button", { name: "Unsubscribe" }));
    await screen.findByRole("alertdialog", { name: /Unsubscribe from/ });

    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });
    expect(screen.getByText("1 selected")).toBeInTheDocument();
  });

  test("canceling unsubscribe from the drawer leaves the drawer open", async () => {
    const fetchMock = installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.click(screen.getByText("Fix flaky login redirect"));
    const drawer = await screen.findByRole("dialog", { name: "Preview drawer" });
    fireEvent.click(within(drawer).getByRole("button", { name: "Unsubscribe" }));

    const confirm = await screen.findByRole("alertdialog", { name: /Unsubscribe from/ });
    expect(screen.getByRole("dialog", { name: "Preview drawer" })).toBeInTheDocument();
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));

    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });
    expect(screen.getByRole("dialog", { name: "Preview drawer" })).toBeInTheDocument();
    expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(0);
  });

  test("the refresh button waits for the poll window to pass", async () => {    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-15T10:00:00Z"));
    installFetch({
      notifications: {
        ...notificationsPayload,
        lastSyncAt: Date.parse("2026-01-15T10:00:00Z"),
      },
    });

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    // Accessible name stays stable so the button never changes width or
    // forces screen readers to re-announce every second. The countdown
    // lives in a fixed-width, aria-hidden slot next to the synced time.
    expect(screen.getByRole("button", { name: "Refresh inbox from GitHub" })).toBeDisabled();
    expect(screen.getByText("· 60s")).toBeInTheDocument();

    // Two minutes later the poll window has passed and the refresh is allowed.
    vi.setSystemTime(new Date("2026-01-15T10:02:00Z"));

    await waitFor(
      () => {
        expect(screen.getByRole("button", { name: "Refresh inbox from GitHub" })).toBeEnabled();
      },
      { timeout: 5000 }
    );
  });

  function sidebarWidth(): string | null {
    const aside = screen.getByRole("complementary", { name: "Inbox filters" });
    return aside.style.getPropertyValue("--filter-w") || null;
  }

  test("applies the stored sidebar width before showing the filters", async () => {
    installFetch();
    localStorage.setItem("ghn:filter-width", "320");

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    expect(sidebarWidth()).toBe("320px");
    expect(screen.getByRole("complementary", { name: "Inbox filters" })).toBeVisible();
  });

  test("the arrow keys resize the sidebar and persist the width", async () => {
    installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    const handle = screen.getByRole("separator", { name: "Resize filters sidebar" });
    fireEvent.keyDown(handle, { key: "ArrowRight" });

    expect(sidebarWidth()).toBe("272px");
    expect(localStorage.getItem("ghn:filter-width")).toBe("272");

    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(sidebarWidth()).toBe("256px");
  });

  test("hovering or focusing the edge reveals the resize indicator", async () => {
    installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    const handle = screen.getByRole("separator", { name: "Resize filters sidebar" });
    const line = () => handle.querySelector("span")?.style.opacity ?? null;
    expect(line()).toBe("0");

    fireEvent.mouseOver(handle);
    expect(line()).toBe("1");
    fireEvent.mouseOut(handle);
    expect(line()).toBe("0");

    fireEvent.focus(handle);
    expect(line()).toBe("1");
    fireEvent.blur(handle);
    expect(line()).toBe("0");
  });

  test("dragging the separator resizes and double-click resets the width", async () => {
    installFetch();
    const originalCapture = window.HTMLElement.prototype.setPointerCapture;
    window.HTMLElement.prototype.setPointerCapture = vi.fn();
    try {
      renderWithQuery(<InboxPage />);
      await screen.findByText("Fix flaky login redirect");

      const handle = screen.getByRole("separator", { name: "Resize filters sidebar" });
      // happy-dom reports a zero rect, so the width lands on the pointer x.
      fireEvent.pointerDown(handle, { clientX: 300 });
      fireEvent.pointerMove(handle, { clientX: 500 });
      fireEvent.pointerUp(handle);

      expect(sidebarWidth()).toBe("480px");
      expect(localStorage.getItem("ghn:filter-width")).toBe("480");

      fireEvent.doubleClick(handle);
      expect(sidebarWidth()).toBe("256px");
      expect(localStorage.getItem("ghn:filter-width")).toBe("256");
    } finally {
      window.HTMLElement.prototype.setPointerCapture = originalCapture;
    }
  });
});

describe("repo-wide inbox actions", () => {
  beforeEach(() => {
    nav.params = new URLSearchParams("");
    localStorage.clear();
    sessionStorage.clear();
    resetUIStore();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function openRepoMenu() {
    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
  }

  test("marks every item of the repo done from the sidebar menu", async () => {
    const fetchMock = installFetch();
    const orig = fetchMock.getMockImplementation()!;
    let bulkCalled = false;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        bulkCalled = true;
        return orig(input, init);
      }
      if (url === "/api/notifications" && bulkCalled) {
        return Response.json({ ...notificationsPayload, mainFlow: [secondItem] });
      }
      return orig(input, init);
    });
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    openRepoMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark all as done (1)" }));

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
    const [, init] = callsTo(fetchMock, "/api/notifications/bulk")[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({
      repositoryId: "acme--web",
      action: "done",
      states: ["unread"],
    });
    expect(await screen.findByText("Bump the linter")).toBeInTheDocument();
    expect(screen.queryByText("Fix flaky login redirect")).not.toBeInTheDocument();
  });

  test("marks every item of the repo read from the sidebar menu", async () => {
    const fetchMock = installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    openRepoMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark all as read (1)" }));

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
    const [, init] = callsTo(fetchMock, "/api/notifications/bulk")[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({
      repositoryId: "acme--web",
      action: "read",
      states: ["unread"],
    });
    expect(screen.getByText("Fix flaky login redirect")).toBeInTheDocument();
  });

  test("restores the repo rows when marking all done fails", async () => {
    const fetchMock = installFetch();
    const orig = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/api/notifications/bulk")) {
        throw new Error("network unavailable");
      }
      return orig(input, init);
    });
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    openRepoMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark all as done (1)" }));

    expect(
      await screen.findByText("Mark all as done failed. Restored previous state.")
    ).toBeInTheDocument();
    expect(screen.getByText("Fix flaky login redirect")).toBeInTheDocument();
  });

  test("restores the read state when marking all read fails", async () => {
    const fetchMock = installFetch();
    const orig = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/api/notifications/bulk")) {
        throw new Error("network unavailable");
      }
      return orig(input, init);
    });
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    openRepoMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark all as read (1)" }));

    expect(
      await screen.findByText("Mark all as read failed. Restored previous state.")
    ).toBeInTheDocument();
    expect(screen.getByText("Fix flaky login redirect")).toBeInTheDocument();
  });

  test("moves the filter to the next repo when the active repo is emptied", async () => {
    nav.params = new URLSearchParams("repo=acme--web");
    installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    openRepoMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark all as done (1)" }));

    await waitFor(() => {
      expect(nav.replace).toHaveBeenCalledWith("/?repo=acme--api");
    });
  });

  test("moves the filter to all when the last remaining repo is emptied", async () => {
    nav.params = new URLSearchParams("repo=acme--web");
    installFetch({
      notifications: {
        ...notificationsPayload,
        mainFlow: [firstItem],
        facets: {
          types: notificationsPayload.facets.types,
          repos: [
            {
              id: "acme--web",
              fullName: "acme/web",
              main: 1,
              quiet: 0,
              isSnoozed: false,
            },
          ],
        },
      },
    });
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    openRepoMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark all as done (1)" }));

    await waitFor(() => {
      expect(nav.replace).toHaveBeenCalledWith("/");
    });
  });

  test("a failed repo stays in the filter after group done, emptied ones drop out", async () => {
    nav.params = new URLSearchParams("");
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        const body = JSON.parse(String(init?.body)) as { repositoryId?: string };
        if (body.repositoryId === "acme--web") {
          return new Response("nope", { status: 500 });
        }
        return Response.json({ updated: 1, action: "done" });
      }
      if (url.includes("/api/notifications")) return Response.json(notificationsPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectRepos("acme/web", "acme/api");
    const baseline = nav.replace.mock.calls.length;
    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark all as done (2)" }));

    // The api success plus the web failure: the emptied api leaves the
    // filter, while the failed web stays selected so nothing jumps away
    // from the repository that still needs attention.
    expect(
      await screen.findByText(/Done failed for acme\/web; those repos were restored\./)
    ).toBeInTheDocument();
    const after = nav.replace.mock.calls.slice(baseline);
    expect(after).toEqual([["/?repo=acme--web"]]);
  });

  test("asks to confirm before marking a large repo done", async () => {
    nav.params = new URLSearchParams("repo=acme--web");
    const fetchMock = installFetch({
      notifications: {
        ...notificationsPayload,
        facets: {
          types: notificationsPayload.facets.types,
          repos: [
            {
              id: "acme--web",
              fullName: "acme/web",
              main: 1,
              quiet: 29,
              isSnoozed: false,
            },
            {
              id: "acme--api",
              fullName: "acme/api",
              main: 1,
              quiet: 0,
              isSnoozed: false,
            },
          ],
        },
      },
    });
    const orig = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/api/notifications/bulk")) {
        return Response.json({
          updated: 30,
          action: "done",
          remote: "background",
          queued: 30,
        });
      }
      return orig(input, init);
    });
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    openRepoMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark all as done (30)" }));

    // The destructive bulk waits for confirmation instead of firing.
    expect(
      await screen.findByRole("alertdialog", { name: /Mark 30 as done/ })
    ).toBeInTheDocument();
    expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Mark 30 done" }));

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
    const [, init] = callsTo(fetchMock, "/api/notifications/bulk")[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({
      repositoryId: "acme--web",
      action: "done",
      states: ["unread"],
    });
    // Good news renders as a status note with the visible/quiet split, not
    // as a red alert with a bare total.
    expect(
      await screen.findByText("30 marked done (1 visible + 29 quiet), syncing to GitHub in background.")
    ).toBeInTheDocument();
    // The background path empties the repo too, so the filter moves on.
    await waitFor(() => {
      expect(nav.replace).toHaveBeenCalledWith("/?repo=acme--api");
    });
  });

  test("a second repo stays usable while the first syncs", async () => {
    const fetchMock = installFetch();
    const orig = fetchMock.getMockImplementation()!;
    let resolveBulk!: (value: Response) => void;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/api/notifications/bulk")) {
        return new Promise<Response>((resolve) => {
          resolveBulk = resolve;
        });
      }
      return orig(input, init);
    });
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    openRepoMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark all as done (1)" }));
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });

    // The syncing repo is held; every other repo keeps working.
    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/api" }));
    expect(
      screen.getByRole("menuitem", { name: "Mark all as done (1)" })
    ).not.toBeDisabled();

    resolveBulk(Response.json({ updated: 1, action: "done" }));
    await waitFor(() => {
      expect(screen.getByText("Fix flaky login redirect")).toBeInTheDocument();
    });
  });

  test("asks to confirm before marking a large selection done", async () => {
    const manyItems = Array.from({ length: 30 }, (_, i) => ({
      ...firstItem,
      id: `sel_${i}`,
      subject: `Bulk item ${i}`,
    }));
    const fetchMock = installFetch({
      notifications: {
        ...notificationsPayload,
        mainFlow: manyItems,
        facets: {
          types: notificationsPayload.facets.types,
          repos: [
            {
              id: "acme--web",
              fullName: "acme/web",
              main: 30,
              quiet: 0,
              isSnoozed: false,
            },
          ],
        },
      },
    });
    renderWithQuery(<InboxPage />);
    await screen.findByText("Bulk item 0");

    fireEvent.click(screen.getByRole("checkbox", { name: "Select all visible" }));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));

    expect(
      await screen.findByRole("alertdialog", { name: /Mark 30 selected as done/ })
    ).toBeInTheDocument();
    expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Mark 30 done" }));

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
    const [, init] = callsTo(fetchMock, "/api/notifications/bulk")[0]!;
    const body = JSON.parse(String(init?.body)) as { ids: string[]; action: string };
    expect(body.action).toBe("done");
    expect(body.ids).toHaveLength(30);
  });
});

describe("sidebar multi-select bulk fan-out", () => {
  beforeEach(() => {
    nav.params = new URLSearchParams("");
    localStorage.clear();
    sessionStorage.clear();
    resetUIStore();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function selectWebAndApi() {
    await selectRepos("acme/web", "acme/api");
  }

  function openBulkMenu() {
    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
    return screen.getByRole("menu", { name: "Actions for 2 repositories" });
  }

  test("bulk snooze patches every selected repository and reports once", async () => {
    const fetchMock = installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectWebAndApi();
    const menu = openBulkMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /^In 1 hour/ }));

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/repositories/acme--web")).toHaveLength(1);
      expect(callsTo(fetchMock, "/api/repositories/acme--api")).toHaveLength(1);
    });
    for (const url of ["/api/repositories/acme--web", "/api/repositories/acme--api"]) {
      const [, init] = callsTo(fetchMock, url)[0]!;
      expect(init?.method).toBe("PATCH");
      const body = JSON.parse(String(init?.body)) as { snoozedUntil?: unknown };
      expect(typeof body.snoozedUntil).toBe("number");
    }
    expect(await screen.findByText("2 repositories snoozed.")).toBeInTheDocument();
  });

  test("bulk rhythm switches every selected repository", async () => {
    const fetchMock = installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectWebAndApi();
    const menu = openBulkMenu();
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "Weekly" }));

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/repositories/acme--web")).toHaveLength(1);
      expect(callsTo(fetchMock, "/api/repositories/acme--api")).toHaveLength(1);
    });
    const [, init] = callsTo(fetchMock, "/api/repositories/acme--web")[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({ rhythm: "weekly" });
    expect(
      await screen.findByText("2 repositories switched to the same rhythm.")
    ).toBeInTheDocument();
  });

  test("bulk read marks every selected repository read with one notice", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        return Response.json({ updated: 2, remote: "background" });
      }
      if (url.includes("/api/notifications")) return Response.json(notificationsPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectWebAndApi();
    const menu = openBulkMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as read (2)" }));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.filter(([input]) => String(input) === "/api/notifications/bulk")
      ).toHaveLength(2);
    });
    const bodies = fetchMock.mock.calls
      .filter(([input]) => String(input) === "/api/notifications/bulk")
      .map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies).toContainEqual({ repositoryId: "acme--web", action: "read", states: ["unread"] });
    expect(bodies).toContainEqual({ repositoryId: "acme--api", action: "read", states: ["unread"] });
    expect(
      await screen.findByText("4 marked read (1 visible + 3 quiet), syncing to GitHub in background.")
    ).toBeInTheDocument();
  });

  test("bulk done over the threshold confirms once with combined totals", async () => {
    const bigPayload = {
      ...notificationsPayload,
      facets: {
        types: notificationsPayload.facets.types,
        repos: [
          { id: "acme--web", fullName: "acme/web", main: 20, quiet: 0, isSnoozed: false },
          { id: "acme--api", fullName: "acme/api", main: 10, quiet: 0, isSnoozed: false },
        ],
      },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        return Response.json({ updated: 1, action: "done" });
      }
      if (url.includes("/api/notifications")) return Response.json(bigPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      if (url.includes("/api/sync")) {
        return Response.json({ fresh: true, pollIntervalSecs: 60, lastSyncAt: Date.now() });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectWebAndApi();
    const menu = openBulkMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (30)" }));

    const confirm = await screen.findByRole("alertdialog", { name: /Mark 30 as done/ });
    expect(confirm).toHaveTextContent("across 2 repositories");
    expect(
      fetchMock.mock.calls.filter(([input]) => String(input) === "/api/notifications/bulk")
    ).toHaveLength(0);

    fireEvent.click(within(confirm).getByRole("button", { name: "Mark 30 done" }));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.filter(([input]) => String(input) === "/api/notifications/bulk")
      ).toHaveLength(2);
    });
    const bodies = fetchMock.mock.calls
      .filter(([input]) => String(input) === "/api/notifications/bulk")
      .map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies).toContainEqual({ repositoryId: "acme--web", action: "done", states: ["unread"] });
    expect(bodies).toContainEqual({ repositoryId: "acme--api", action: "done", states: ["unread"] });
  });

  test("repo done and read follow the active type and age filters", async () => {
    nav.params = new URLSearchParams("type=pull_request&age=24h");
    const narrowedPayload = {
      ...notificationsPayload,
      facets: {
        types: notificationsPayload.facets.types,
        repos: [
          {
            id: "acme--web",
            fullName: "acme/web",
            main: 9,
            quiet: 0,
            pending: 9,
            unread: 5,
            isSnoozed: false,
          },
        ],
      },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        return Response.json({ updated: 9, action: "done" });
      }
      if (url.includes("/api/notifications")) return Response.json(narrowedPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
    const menu = await screen.findByRole("menu", { name: "Actions for acme/web" });
    expect(within(menu).getByRole("menuitem", { name: "Mark all as read (5)" })).toBeInTheDocument();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (9)" }));

    // Filtered count (9) stays under the confirm threshold and passes the active filters.
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
    const [, init] = callsTo(fetchMock, "/api/notifications/bulk")[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({
      repositoryId: "acme--web",
      action: "done",
      states: ["unread"],
      types: ["pull_request"],
      ages: ["24h"],
    });
  });

  test("narrowing filters keep the exact visible/quiet split in the done dialog and send filters on confirm", async () => {
    nav.params = new URLSearchParams("type=pull_request");
    const narrowedPayload = {
      ...notificationsPayload,
      facets: {
        types: notificationsPayload.facets.types,
        repos: [
          {
            id: "acme--web",
            fullName: "acme/web",
            main: 20,
            quiet: 10,
            pending: 30,
            unread: 30,
            isSnoozed: false,
          },
        ],
      },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        return Response.json({ updated: 30, action: "done", remote: "background", queued: 30 });
      }
      if (url.includes("/api/notifications")) return Response.json(narrowedPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
    const menu = await screen.findByRole("menu", { name: "Actions for acme/web" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (30)" }));

    const dialog = await screen.findByRole("alertdialog", { name: /Mark 30 as done/ });
    expect(dialog).toHaveTextContent("Removes 30 items from the inbox (20 visible + 10 quiet)");
    expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(0);

    fireEvent.click(within(dialog).getByRole("button", { name: "Mark 30 done" }));
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
    const [, init] = callsTo(fetchMock, "/api/notifications/bulk")[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({
      repositoryId: "acme--web",
      action: "done",
      states: ["unread"],
      types: ["pull_request"],
    });
  });

  test("the all view omits the visible/quiet split from the done dialog", async () => {
    nav.params = new URLSearchParams("state=all");
    const allPayload = {
      ...notificationsPayload,
      facets: {
        types: notificationsPayload.facets.types,
        repos: [
          { id: "acme--web", fullName: "acme/web", main: 27, quiet: 8, pending: 30, isSnoozed: false },
        ],
      },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications")) return Response.json(allPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
    const menu = await screen.findByRole("menu", { name: "Actions for acme/web" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (30)" }));

    // The all view folds already-done rows into facet main, so the split
    // would describe rows the action never marks done; the dialog shows
    // the total without a breakdown instead.
    expect(
      await screen.findByRole("alertdialog", { name: /Mark 30 as done/ })
    ).toHaveTextContent("Removes 30 items from the inbox");
    expect(screen.getByRole("alertdialog").textContent).not.toContain("quiet");
    expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(0);
  });

  test("done view read sends state=done alongside active type filters", async () => {
    nav.params = new URLSearchParams("state=done&type=pull_request");
    const donePayload = {
      ...notificationsPayload,
      facets: {
        types: notificationsPayload.facets.types,
        repos: [
          { id: "acme--web", fullName: "acme/web", main: 5, quiet: 0, pending: 0, unread: 3, isSnoozed: false },
        ],
      },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        return Response.json({ updated: 3, action: "read" });
      }
      if (url.includes("/api/notifications")) return Response.json(donePayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
    const menu = await screen.findByRole("menu", { name: "Actions for acme/web" });
    expect(within(menu).getByRole("menuitem", { name: "Mark all as done (0)" })).toBeDisabled();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as read (3)" }));

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
    const [, init] = callsTo(fetchMock, "/api/notifications/bulk")[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({
      repositoryId: "acme--web",
      action: "read",
      states: ["done"],
      types: ["pull_request"],
    });
  });

  test("multi-select bulk done sums filtered counts and forwards active filters", async () => {
    nav.params = new URLSearchParams("type=pull_request");
    const filteredPayload = {
      ...notificationsPayload,
      facets: {
        types: notificationsPayload.facets.types,
        repos: [
          {
            id: "acme--web",
            fullName: "acme/web",
            main: 4,
            quiet: 0,
            pending: 4,
            unread: 2,
            isSnoozed: false,
          },
          {
            id: "acme--api",
            fullName: "acme/api",
            main: 5,
            quiet: 0,
            pending: 5,
            unread: 3,
            isSnoozed: false,
          },
        ],
      },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        return Response.json({ updated: 1, action: "done" });
      }
      if (url.includes("/api/notifications")) return Response.json(filteredPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectWebAndApi();
    const menu = openBulkMenu();
    expect(within(menu).getByRole("menuitem", { name: "Mark all as read (5)" })).toBeInTheDocument();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (9)" }));

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(2);
    });
    const bodies = callsTo(fetchMock, "/api/notifications/bulk").map(([, init]) =>
      JSON.parse(String(init?.body))
    );
    expect(bodies).toEqual([
      {
        repositoryId: "acme--web",
        action: "done",
        states: ["unread"],
        types: ["pull_request"],
      },
      {
        repositoryId: "acme--api",
        action: "done",
        states: ["unread"],
        types: ["pull_request"],
      },
    ]);
  });

  test("repo done and read stay blocked while placeholder facets show during a filter change", async () => {
    nav.params = new URLSearchParams("type=pull_request");
    const prPayload = {
      ...notificationsPayload,
      facets: {
        types: [
          { value: "all", label: "All", count: 58 },
          { value: "pull_request", label: "Pull requests", count: 9 },
        ],
        repos: [
          {
            id: "acme--web",
            fullName: "acme/web",
            main: 9,
            quiet: 0,
            pending: 9,
            unread: 5,
            isSnoozed: false,
          },
        ],
      },
    };
    const allPayload = {
      ...notificationsPayload,
      facets: {
        types: [
          { value: "all", label: "All", count: 58 },
          { value: "pull_request", label: "Pull requests", count: 9 },
        ],
        repos: [
          {
            id: "acme--web",
            fullName: "acme/web",
            main: 58,
            quiet: 0,
            pending: 58,
            unread: 53,
            isSnoozed: false,
          },
        ],
      },
    };
    let resolveAll: (value: Response) => void = () => {};
    const allGate = new Promise<Response>((resolve) => {
      resolveAll = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        return Response.json({ updated: 1, action: "done" });
      }
      if (url.includes("/api/notifications")) {
        return url.includes("type=pull_request") ? Response.json(prPayload) : allGate;
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    // Clear the PR filter while the new unfiltered fetch stays pending:
    // placeholder data still shows the old 9/5 counts, so both actions
    // must be disabled and blocked from hitting the bulk endpoint.
    withLiveRoute(() => {
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: "Show all" }));
      });
    });

    // The PR rows stay on screen while the unfiltered view loads.
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications")).toHaveLength(1);
    });

    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
    const staleMenu = await screen.findByRole("menu", { name: "Actions for acme/web" });
    const staleDone = within(staleMenu).getByRole("menuitem", { name: "Mark all as done (9)" });
    const staleRead = within(staleMenu).getByRole("menuitem", { name: "Mark all as read (5)" });
    expect(staleDone).toBeDisabled();
    expect(staleRead).toBeDisabled();
    fireEvent.click(staleDone);
    fireEvent.click(staleRead);
    expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(0);

    // Once the fresh unfiltered facets arrive, both actions re-enable and
    // Done confirms against the new count of 58 instead of skipping confirmation.
    resolveAll(Response.json(allPayload));
    await waitForSettledList();

    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
    const freshMenu = await screen.findByRole("menu", { name: "Actions for acme/web" });
    const freshDone = within(freshMenu).getByRole("menuitem", { name: "Mark all as done (58)" });
    const freshRead = within(freshMenu).getByRole("menuitem", { name: "Mark all as read (53)" });
    expect(freshDone).not.toBeDisabled();
    expect(freshRead).not.toBeDisabled();
    fireEvent.click(freshDone);

    expect(
      await screen.findByRole("alertdialog", { name: /Mark 58 as done/ })
    ).toBeInTheDocument();
    expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(0);
  });

  test("confirmed repo done still executes its saved scope when live filters have zero pending items", async () => {
    nav.params = new URLSearchParams("type=pull_request");
    const prPayload = {
      ...notificationsPayload,
      facets: {
        types: [
          { value: "all", label: "All", count: 30 },
          { value: "pull_request", label: "Pull requests", count: 30 },
          { value: "mention", label: "Mention", count: 0 },
        ],
        repos: [
          {
            id: "acme--web",
            fullName: "acme/web",
            main: 30,
            quiet: 0,
            pending: 30,
            unread: 30,
            isSnoozed: false,
          },
        ],
      },
    };
    const emptyMentionPayload = {
      ...notificationsPayload,
      mainFlow: [],
      facets: {
        types: [
          { value: "all", label: "All", count: 30 },
          { value: "pull_request", label: "Pull requests", count: 30 },
          { value: "mention", label: "Mention", count: 0 },
        ],
        repos: [
          {
            id: "acme--web",
            fullName: "acme/web",
            main: 0,
            quiet: 0,
            pending: 0,
            unread: 0,
            isSnoozed: false,
          },
        ],
      },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        return Response.json({ updated: 30, action: "done" });
      }
      if (url.includes("/api/notifications")) {
        return url.includes("type=mention")
          ? Response.json(emptyMentionPayload)
          : Response.json(prPayload);
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    // Open the confirmation dialog under type=pull_request (30 items).
    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
    const menu = await screen.findByRole("menu", { name: "Actions for acme/web" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (30)" }));
    const dialog = await screen.findByRole("alertdialog", { name: /Mark 30 as done/ });

    // Switch filters while the dialog remains open to a view where acme/web
    // has zero pending items, then confirm the saved dialog.
    withLiveRoute(() => {
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: "Filter by Mention" }));
      });
    });
    await waitFor(() => {
      expect(screen.queryByText("Fix flaky login redirect")).not.toBeInTheDocument();
    });

    fireEvent.click(within(dialog).getByRole("button", { name: "Mark 30 done" }));

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
    const [, init] = callsTo(fetchMock, "/api/notifications/bulk")[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({
      repositoryId: "acme--web",
      action: "done",
      states: ["unread"],
      types: ["pull_request"],
    });
    expect(screen.queryByText("No pending items for acme/web.")).not.toBeInTheDocument();
  });

  test("confirmed repo done after a filter change only removes matching rows optimistically in unread view", async () => {
    nav.params = new URLSearchParams("type=mention");
    const ciItem: InboxItem = {
      ...firstItem,
      id: "n_ci",
      subject: "Nightly build finished",
      subjectType: "CheckSuite",
      reason: "ci_activity",
      isRead: 0,
      isDone: 0,
    };
    const mentionPayload = {
      ...notificationsPayload,
      now: Date.parse("2026-01-15T12:00:00Z"),
      mainFlow: [firstItem],
      facets: {
        types: [
          { value: "all", label: "All", count: 31 },
          { value: "mention", label: "Mention", count: 30 },
          { value: "ci_activity", label: "CI activity", count: 1 },
        ],
        repos: [
          {
            id: "acme--web",
            fullName: "acme/web",
            main: 30,
            quiet: 0,
            pending: 30,
            unread: 30,
            isSnoozed: false,
          },
        ],
      },
    };
    const allTypesPayload = {
      ...notificationsPayload,
      now: Date.parse("2026-01-15T12:00:00Z"),
      mainFlow: [firstItem, ciItem],
      collapsedSection: [
        {
          repositoryId: "acme--web",
          repositoryName: "acme/web",
          rhythm: "daily",
          nextDueAt: null,
          nextDueLabel: "tomorrow",
          pendingCount: 2,
          unreadCount: 2,
        },
      ],
      facets: {
        types: [
          { value: "all", label: "All", count: 31 },
          { value: "mention", label: "Mention", count: 30 },
          { value: "ci_activity", label: "CI activity", count: 1 },
        ],
        repos: [
          {
            id: "acme--web",
            fullName: "acme/web",
            main: 31,
            quiet: 2,
            pending: 33,
            unread: 31,
            isSnoozed: false,
          },
        ],
      },
    };
    let resolveBulk: (value: Response) => void = () => {};
    const bulkGate = new Promise<Response>((resolve) => {
      resolveBulk = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) return bulkGate;
      if (url.includes("/api/notifications")) {
        return url.includes("type=mention")
          ? Response.json(mentionPayload)
          : Response.json(allTypesPayload);
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
    const menu = await screen.findByRole("menu", { name: "Actions for acme/web" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (30)" }));
    const dialog = await screen.findByRole("alertdialog", { name: /Mark 30 as done/ });

    // Switch live filters to unread-only with all types before confirming.
    withLiveRoute(() => {
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: "Show all" }));
      });
    });
    await screen.findByText("Nightly build finished");

    fireEvent.click(within(dialog).getByRole("button", { name: "Mark 30 done" }));

    // While the request is in flight, only the mention row leaves the list;
    // the unrelated CI row stays visible and counts do not collapse to 0.
    await waitFor(() => {
      expect(screen.queryByText("Fix flaky login redirect")).not.toBeInTheDocument();
    });
    expect(screen.getByText("Nightly build finished")).toBeInTheDocument();
    const repoButton = screen.getByRole("button", { name: "Filter by acme/web" });
    expect(repoButton.parentElement?.textContent).toContain("30");
    expect(repoButton.parentElement?.textContent).toContain("+2");

    resolveBulk(Response.json({ updated: 30, action: "done" }));
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
  });

  test("confirmed repo done after switching to all-states only marks matching rows done optimistically", async () => {
    nav.params = new URLSearchParams("type=mention");
    const mentionItem: InboxItem = { ...firstItem, localUnread: true };
    const ciItem: InboxItem = {
      ...firstItem,
      id: "n_ci",
      subject: "Nightly build finished",
      subjectType: "CheckSuite",
      reason: "ci_activity",
      isRead: 0,
      isDone: 0,
      localUnread: true,
    };
    const mentionPayload = {
      ...notificationsPayload,
      now: Date.parse("2026-01-15T12:00:00Z"),
      mainFlow: [mentionItem],
      facets: {
        types: [
          { value: "all", label: "All", count: 31 },
          { value: "mention", label: "Mention", count: 30 },
          { value: "ci_activity", label: "CI activity", count: 1 },
        ],
        repos: [
          {
            id: "acme--web",
            fullName: "acme/web",
            main: 30,
            quiet: 0,
            pending: 30,
            unread: 30,
            isSnoozed: false,
          },
        ],
      },
    };
    const allStatesPayload = {
      ...notificationsPayload,
      now: Date.parse("2026-01-15T12:00:00Z"),
      mainFlow: [mentionItem, ciItem],
      facets: {
        types: [
          { value: "all", label: "All", count: 31 },
          { value: "mention", label: "Mention", count: 30 },
          { value: "ci_activity", label: "CI activity", count: 1 },
        ],
        repos: [
          {
            id: "acme--web",
            fullName: "acme/web",
            main: 31,
            quiet: 0,
            pending: 31,
            unread: 31,
            isSnoozed: false,
          },
        ],
      },
    };
    let resolveBulk: (value: Response) => void = () => {};
    const bulkGate = new Promise<Response>((resolve) => {
      resolveBulk = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) return bulkGate;
      if (url.includes("/api/notifications")) {
        return url.includes("type=mention")
          ? Response.json(mentionPayload)
          : Response.json(allStatesPayload);
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
    const menu = await screen.findByRole("menu", { name: "Actions for acme/web" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (30)" }));
    const dialog = await screen.findByRole("alertdialog", { name: /Mark 30 as done/ });

    // Switch live filters to all-states + all types while the dialog stays open.
    withLiveRoute(() => {
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: "State: Unread" }));
      });
      act(() => {
        fireEvent.click(screen.getByRole("checkbox", { name: "Filter by state Done" }));
      });
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: "Show all" }));
      });
    });
    await screen.findByText("Nightly build finished");
    expect(screen.getAllByText("local only")).toHaveLength(2);

    fireEvent.click(within(dialog).getByRole("button", { name: "Mark 30 done" }));

    // Only the mention row is marked done in place (clearing its localUnread flag);
    // the unrelated CI row stays pending and keeps its local-only marker.
    await waitFor(() => {
      expect(screen.getAllByText("local only")).toHaveLength(1);
    });
    const mentionRow = document.getElementById("notification-n_001");
    const ciRow = document.getElementById("notification-n_ci");
    expect(mentionRow?.textContent).not.toContain("local only");
    expect(ciRow?.textContent).toContain("local only");

    // Pending count decrements by the matched row (31 -> 30), not to 0.
    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
    const liveMenu = await screen.findByRole("menu", { name: "Actions for acme/web" });
    expect(within(liveMenu).getByRole("menuitem", { name: "Mark all as done (30)" })).toBeInTheDocument();

    resolveBulk(Response.json({ updated: 30, action: "done" }));
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
  });

  test("age-scoped repo done confirmation defers optimistic removal when a row crosses the 24h boundary before confirm", async () => {
    nav.params = new URLSearchParams("age=24h");
    // Row created 23h 59m before the cached query timestamp, so it matched
    // age=24h when the confirmation opened, then crosses 24h before the
    // server handles the confirmed POST.
    const boundaryItem: InboxItem = {
      ...firstItem,
      id: "n_boundary",
      subject: "Crosses 24h boundary while confirming",
      createdAt: Date.parse("2026-01-15T10:00:00Z"),
    };
    const age24hPayload = {
      ...notificationsPayload,
      now: Date.parse("2026-01-16T09:59:00Z"),
      mainFlow: [boundaryItem],
      facets: {
        types: [{ value: "all", label: "All", count: 30 }],
        repos: [
          {
            id: "acme--web",
            fullName: "acme/web",
            main: 30,
            quiet: 0,
            pending: 30,
            unread: 30,
            isSnoozed: false,
          },
        ],
      },
    };
    const allTimeBeforeBulk = {
      ...notificationsPayload,
      now: Date.parse("2026-01-16T09:59:30Z"),
      mainFlow: [boundaryItem],
      facets: {
        types: [{ value: "all", label: "All", count: 30 }],
        repos: [
          {
            id: "acme--web",
            fullName: "acme/web",
            main: 30,
            quiet: 0,
            pending: 30,
            unread: 30,
            isSnoozed: false,
          },
        ],
      },
    };
    const allTimeAfterBulk = {
      ...notificationsPayload,
      now: Date.parse("2026-01-16T10:05:00Z"),
      mainFlow: [boundaryItem],
      facets: {
        types: [{ value: "all", label: "All", count: 1 }],
        repos: [
          {
            id: "acme--web",
            fullName: "acme/web",
            main: 1,
            quiet: 0,
            pending: 1,
            unread: 1,
            isSnoozed: false,
          },
        ],
      },
    };
    let bulkSettled = false;
    let resolveBulk: (value: Response) => void = () => {};
    const bulkGate = new Promise<Response>((resolve) => {
      resolveBulk = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        const res = await bulkGate;
        bulkSettled = true;
        return res;
      }
      if (url.includes("/api/notifications")) {
        if (url.includes("age=24h")) return Response.json(age24hPayload);
        return Response.json(bulkSettled ? allTimeAfterBulk : allTimeBeforeBulk);
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Crosses 24h boundary while confirming");

    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
    const menu = await screen.findByRole("menu", { name: "Actions for acme/web" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (30)" }));
    const dialog = await screen.findByRole("alertdialog", { name: /Mark 30 as done/ });

    // Switch live age filter to All time while the dialog remains open.
    withLiveRoute(() => {
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: "Age: Last 24 hours" }));
      });
      act(() => {
        fireEvent.click(screen.getByRole("radio", { name: "Filter by age All time" }));
      });
    });
    await screen.findByText("Crosses 24h boundary while confirming");

    fireEvent.click(within(dialog).getByRole("button", { name: "Mark 30 done" }));

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
    const [, init] = callsTo(fetchMock, "/api/notifications/bulk")[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({
      repositoryId: "acme--web",
      action: "done",
      states: ["unread"],
      ages: ["24h"],
    });

    // While the bulk request is in flight, the row that crossed the 24h
    // cutoff is NOT optimistically hidden or zeroed out.
    expect(screen.getByText("Crosses 24h boundary while confirming")).toBeInTheDocument();
    const repoButton = screen.getByRole("button", { name: "Filter by acme/web" });
    expect(repoButton.parentElement?.textContent).toContain("30");

    // Server settles leaving the boundary-crossing row pending; refetch
    // updates the badge to 1 while keeping the row visible throughout.
    resolveBulk(Response.json({ updated: 29, action: "done" }));
    await waitFor(() => {
      expect(repoButton.parentElement?.textContent).toContain("1");
    });
    expect(screen.getByText("Crosses 24h boundary while confirming")).toBeInTheDocument();
  });

  test("same-filter age-scoped repo done confirmation also defers optimistic removal until server settlement", async () => {
    nav.params = new URLSearchParams("age=24h");
    const boundaryItem: InboxItem = {
      ...firstItem,
      id: "n_boundary_same",
      subject: "Crosses 24h boundary on same view",
      createdAt: Date.parse("2026-01-15T10:00:00Z"),
    };
    const beforePayload = {
      ...notificationsPayload,
      now: Date.parse("2026-01-16T09:59:00Z"),
      mainFlow: [boundaryItem],
      facets: {
        types: [{ value: "all", label: "All", count: 30 }],
        repos: [
          {
            id: "acme--web",
            fullName: "acme/web",
            main: 30,
            quiet: 0,
            pending: 30,
            unread: 30,
            isSnoozed: false,
          },
        ],
      },
    };
    const afterPayload = {
      ...notificationsPayload,
      now: Date.parse("2026-01-16T10:05:00Z"),
      mainFlow: [],
      facets: {
        types: [{ value: "all", label: "All", count: 0 }],
        repos: [
          {
            id: "acme--web",
            fullName: "acme/web",
            main: 0,
            quiet: 0,
            pending: 0,
            unread: 0,
            isSnoozed: false,
          },
        ],
      },
    };
    let bulkSettled = false;
    let resolveBulk: (value: Response) => void = () => {};
    const bulkGate = new Promise<Response>((resolve) => {
      resolveBulk = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        const res = await bulkGate;
        bulkSettled = true;
        return res;
      }
      if (url.includes("/api/notifications")) {
        return Response.json(bulkSettled ? afterPayload : beforePayload);
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Crosses 24h boundary on same view");

    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
    const menu = await screen.findByRole("menu", { name: "Actions for acme/web" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (30)" }));
    const dialog = await screen.findByRole("alertdialog", { name: /Mark 30 as done/ });

    fireEvent.click(within(dialog).getByRole("button", { name: "Mark 30 done" }));

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
    // Row stays visible while the age-scoped confirmation is in flight.
    expect(screen.getByText("Crosses 24h boundary on same view")).toBeInTheDocument();

    resolveBulk(Response.json({ updated: 29, action: "done", remote: "background", queued: 29 }));
    expect(
      await screen.findByText("29 marked done, syncing to GitHub in background.")
    ).toBeInTheDocument();
  });

  test("bulk done skips repos with nothing pending", async () => {
    nav.params = new URLSearchParams("repo=acme--api");
    const zeroPayload = {
      ...notificationsPayload,
      facets: {
        types: notificationsPayload.facets.types,
        repos: [
          { id: "acme--web", fullName: "acme/web", main: 1, quiet: 0, isSnoozed: false },
          { id: "acme--api", fullName: "acme/api", main: 0, quiet: 0, isSnoozed: false },
        ],
      },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications")) return Response.json(zeroPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    // acme/api is already the filter (pinned at zero); Cmd+click adds web.
    withLiveRoute(() => {
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: "Filter by acme/web" }), {
          metaKey: true,
        });
      });
    });
    await waitForSettledList();
    const menu = openBulkMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (1)" }));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.filter(([input]) => String(input) === "/api/notifications/bulk")
      ).toHaveLength(1);
    });
    const [, init] = fetchMock.mock.calls.filter(
      ([input]) => String(input) === "/api/notifications/bulk"
    )[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({
      repositoryId: "acme--web",
      action: "done",
      states: ["unread"],
    });
  });

  test("bulk done reports partial failure without losing successes", async () => {
    let resolveWeb: (value: Response) => void = () => {};
    const webGate = new Promise<Response>((resolve) => {
      resolveWeb = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        const body = JSON.parse(String(init?.body)) as { repositoryId?: string };
        if (body.repositoryId === "acme--api") {
          return new Response("nope", { status: 500 });
        }
        return webGate;
      }
      if (url.includes("/api/notifications")) return Response.json(notificationsPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectWebAndApi();
    const menu = openBulkMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (2)" }));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.filter(([input]) => String(input) === "/api/notifications/bulk")
      ).toHaveLength(1);
    });
    // Sequential fan-out: the second repository only starts after the first
    // settles, so its rollback snapshot already includes the success.
    resolveWeb(Response.json({ updated: 1, action: "done" }));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.filter(([input]) => String(input) === "/api/notifications/bulk")
      ).toHaveLength(2);
    });

    expect(
      await screen.findByText("Done failed for acme/api; those repos were restored.")
    ).toBeInTheDocument();
  });

  test("bulk done reports partial results alongside background syncing", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        const body = JSON.parse(String(init?.body)) as { repositoryId?: string };
        if (body.repositoryId === "acme--api") {
          return Response.json({ updated: 5, action: "done", remote: "partial", queued: 3, error: "auth" });
        }
        return Response.json({ updated: 10, action: "done", remote: "background", queued: 10 });
      }
      if (url.includes("/api/notifications")) return Response.json(notificationsPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectWebAndApi();
    const menu = openBulkMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (2)" }));

    expect(
      await screen.findByText(/syncing to GitHub in background\./)
    ).toBeInTheDocument();
    expect(
      await screen.findByText(/Partially applied for acme\/api: 5 marked done, 3 queued for retry \(auth\)\./)
    ).toBeInTheDocument();
  });

  test("bulk read reports partial results alongside background syncing", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        const body = JSON.parse(String(init?.body)) as { repositoryId?: string };
        if (body.repositoryId === "acme--api") {
          return Response.json({ updated: 4, action: "read", remote: "partial", queued: 2, error: "network" });
        }
        return Response.json({ updated: 6, action: "read", remote: "background", queued: 6 });
      }
      if (url.includes("/api/notifications")) return Response.json(notificationsPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectWebAndApi();
    const menu = openBulkMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as read (2)" }));

    expect(
      await screen.findByText(/syncing to GitHub in background\./)
    ).toBeInTheDocument();
    expect(
      await screen.findByText(/Partially applied for acme\/api: 4 marked read, 2 queued for retry \(network\)\./)
    ).toBeInTheDocument();
  });

  test("bulk read reports partial failure without losing successes", async () => {
    let resolveWeb: (value: Response) => void = () => {};
    const webGate = new Promise<Response>((resolve) => {
      resolveWeb = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        const body = JSON.parse(String(init?.body)) as { repositoryId?: string };
        if (body.repositoryId === "acme--api") {
          return new Response("nope", { status: 500 });
        }
        return webGate;
      }
      if (url.includes("/api/notifications")) return Response.json(notificationsPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectWebAndApi();
    const menu = openBulkMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as read (2)" }));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.filter(([input]) => String(input) === "/api/notifications/bulk")
      ).toHaveLength(1);
    });
    // Sequential fan-out: the second repository only starts after the first
    // settles, so its rollback snapshot already includes the success.
    resolveWeb(Response.json({ updated: 1, action: "read" }));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.filter(([input]) => String(input) === "/api/notifications/bulk")
      ).toHaveLength(2);
    });

    expect(
      await screen.findByText("Read failed for acme/api; those repos were restored.")
    ).toBeInTheDocument();
  });

  test("bulk done reports every distinct partial error without background results", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        const body = JSON.parse(String(init?.body)) as { repositoryId?: string };
        if (body.repositoryId === "acme--web") {
          return Response.json({ updated: 3, action: "done", remote: "partial", queued: 2, error: "auth" });
        }
        return Response.json({ updated: 1, action: "done", remote: "partial", queued: 4, error: "rate_limited" });
      }
      if (url.includes("/api/notifications")) return Response.json(notificationsPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectWebAndApi();
    const menu = openBulkMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (2)" }));

    // No background sibling: the per-repo line is the whole notice, and a
    // partially applied batch is an error, not a passing confirmation.
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Partially applied for acme/web, acme/api: 4 marked done, 6 queued for retry (auth; rate_limited)."
    );
  });

  test("bulk done keeps partial counts out of the hidden-item notice", async () => {
    const quietGroup = {
      repositoryId: "acme--api",
      repositoryName: "acme/api",
      rhythm: "weekly",
      nextDueAt: Date.parse("2026-01-22T09:00:00Z"),
      nextDueLabel: "in 7 days",
      pendingCount: 2,
      isSnoozed: false,
      snoozeLabel: "Not snoozed",
    };
    const quietPayload = {
      ...notificationsPayload,
      collapsedSection: [quietGroup],
      facets: {
        types: notificationsPayload.facets.types,
        repos: [
          { id: "acme--web", fullName: "acme/web", main: 1, quiet: 0, isSnoozed: false },
          { id: "acme--api", fullName: "acme/api", main: 0, quiet: 2, isSnoozed: false },
        ],
      },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        const body = JSON.parse(String(init?.body)) as { repositoryId?: string };
        if (body.repositoryId === "acme--web") {
          return Response.json({ updated: 1, action: "done", remote: "partial", queued: 1, error: "network" });
        }
        return Response.json({ updated: 2, action: "done" });
      }
      if (url.includes("/api/notifications")) return Response.json(quietPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectWebAndApi();
    const menu = openBulkMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (3)" }));

    // The hidden summary reports only the non-partial remainder; the
    // partial count and error live on the per-repo line, reported once.
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("2 repositories marked done, including 2 hidden pending items.");
    expect(alert).toHaveTextContent(
      "Partially applied for acme/web: 1 marked done, 1 queued for retry (network)."
    );
    expect(alert.textContent).not.toMatch(/queued for retry.*queued for retry/);
  });

  test("bulk done keeps a partial quiet repository out of the hidden summary", async () => {
    const quietGroup = {
      repositoryId: "acme--web",
      repositoryName: "acme/web",
      rhythm: "weekly",
      nextDueAt: Date.parse("2026-01-22T09:00:00Z"),
      nextDueLabel: "in 7 days",
      pendingCount: 3,
      isSnoozed: false,
      snoozeLabel: "Not snoozed",
    };
    const quietPayload = {
      ...notificationsPayload,
      collapsedSection: [quietGroup],
      facets: {
        types: notificationsPayload.facets.types,
        repos: [
          { id: "acme--web", fullName: "acme/web", main: 0, quiet: 3, isSnoozed: false },
          { id: "acme--api", fullName: "acme/api", main: 1, quiet: 0, isSnoozed: false },
        ],
      },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        const body = JSON.parse(String(init?.body)) as { repositoryId?: string };
        if (body.repositoryId === "acme--web") {
          return Response.json({ updated: 2, action: "done", remote: "partial", queued: 1, error: "network" });
        }
        return Response.json({ updated: 1, action: "done" });
      }
      if (url.includes("/api/notifications")) return Response.json(quietPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectWebAndApi();
    const menu = openBulkMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (4)" }));

    // The partial repository still has a queued quiet item, so the hidden
    // summary covers only fully settled repositories; web's state lives on
    // the per-repo partial line, reported once.
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Partially applied for acme/web: 2 marked done, 1 queued for retry (network)."
    );
    expect(alert.textContent).not.toContain("hidden pending items");
    expect(alert.textContent).not.toMatch(/queued for retry.*queued for retry/);
  });

  test("bulk read reports every distinct partial error without background results", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        const body = JSON.parse(String(init?.body)) as { repositoryId?: string };
        if (body.repositoryId === "acme--web") {
          return Response.json({ updated: 2, action: "read", remote: "partial", queued: 1, error: "auth" });
        }
        return Response.json({ updated: 5, action: "read", remote: "partial", queued: 3, error: "network" });
      }
      if (url.includes("/api/notifications")) return Response.json(notificationsPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectWebAndApi();
    const menu = openBulkMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as read (2)" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Partially applied for acme/web, acme/api: 7 marked read, 4 queued for retry (auth; network)."
    );
  });

  test("bulk done reports a failed, background, and partial repository together", async () => {
    const thirdItem = {
      ...secondItem,
      id: "n_003",
      repositoryId: "other--docs",
      repositoryName: "other/docs",
      subject: "Docs build",
      isRead: 0,
    };
    const threeRepoPayload = {
      ...notificationsPayload,
      mainFlow: [firstItem, { ...secondItem, isRead: 0 }, thirdItem],
      facets: {
        types: notificationsPayload.facets.types,
        repos: [
          ...notificationsPayload.facets.repos,
          { id: "other--docs", fullName: "other/docs", main: 1, quiet: 0, isSnoozed: false },
        ],
      },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        const body = JSON.parse(String(init?.body)) as { repositoryId?: string };
        if (body.repositoryId === "acme--web") {
          return new Response("nope", { status: 500 });
        }
        if (body.repositoryId === "acme--api") {
          return Response.json({ updated: 2, action: "done", remote: "background" });
        }
        return Response.json({ updated: 1, action: "done", remote: "partial", queued: 2, error: "network" });
      }
      if (url.includes("/api/notifications")) return Response.json(threeRepoPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectRepos("acme/web", "acme/api", "other/docs");
    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
    const menu = screen.getByRole("menu", { name: "Actions for 3 repositories" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (3)" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("2 marked done (1 visible + 1 quiet), syncing to GitHub in background.");
    expect(alert).toHaveTextContent("Partially applied for other/docs: 1 marked done, 2 queued for retry (network).");
    expect(alert).toHaveTextContent("Done failed for acme/web; those repos were restored.");
  });

  test("bulk read reports a failed, background, and partial repository together", async () => {
    const thirdItem = {
      ...secondItem,
      id: "n_003",
      repositoryId: "other--docs",
      repositoryName: "other/docs",
      subject: "Docs build",
      isRead: 0,
    };
    const threeRepoPayload = {
      ...notificationsPayload,
      mainFlow: [firstItem, { ...secondItem, isRead: 0 }, thirdItem],
      facets: {
        types: notificationsPayload.facets.types,
        repos: [
          ...notificationsPayload.facets.repos,
          { id: "other--docs", fullName: "other/docs", main: 1, quiet: 0, isSnoozed: false },
        ],
      },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        const body = JSON.parse(String(init?.body)) as { repositoryId?: string };
        if (body.repositoryId === "acme--web") {
          return new Response("nope", { status: 500 });
        }
        if (body.repositoryId === "acme--api") {
          return Response.json({ updated: 3, action: "read", remote: "background" });
        }
        return Response.json({ updated: 2, action: "read", remote: "partial", queued: 1, error: "auth" });
      }
      if (url.includes("/api/notifications")) return Response.json(threeRepoPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectRepos("acme/web", "acme/api", "other/docs");
    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
    const menu = screen.getByRole("menu", { name: "Actions for 3 repositories" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as read (3)" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("3 marked read (1 visible + 2 quiet), syncing to GitHub in background.");
    expect(alert).toHaveTextContent("Partially applied for other/docs: 2 marked read, 1 queued for retry (auth).");
    expect(alert).toHaveTextContent("Read failed for acme/web; those repos were restored.");
  });

  test("a type change mid-batch skips completion navigation", async () => {
    nav.params = new URLSearchParams("repo=acme--web");
    let resolveWeb: (value: Response) => void = () => {};
    const webGate = new Promise<Response>((resolve) => {
      resolveWeb = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        const body = JSON.parse(String(init?.body)) as { repositoryId?: string };
        if (body.repositoryId === "acme--web") return webGate;
        return Response.json({ updated: 1, action: "done", remote: "partial", queued: 1, error: "network" });
      }
      if (url.includes("/api/notifications")) return Response.json(notificationsPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectWebAndApi();
    const menu = openBulkMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (2)" }));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.filter(([input]) => String(input) === "/api/notifications/bulk")
      ).toHaveLength(1);
    });
    // A newer type choice lands while the batch is in flight: the mocked
    // router never applies clicks, so switch params and rerender directly.
    nav.params = new URLSearchParams("repo=acme--web&type=pull_request");
    rerender(<InboxPage />);
    const baseline = nav.replace.mock.calls.length;
    resolveWeb(Response.json({ updated: 1, action: "done" }));

    // The partial notice renders strictly after the completion block, so by
    // the time it appears the navigation decision has already run. The
    // newer type choice must win over the stale repo target.
    expect(
      await screen.findByText(/Partially applied for acme\/api: 1 marked done, 1 queued for retry \(network\)\./)
    ).toBeInTheDocument();
    expect(nav.replace.mock.calls.length).toBe(baseline);
  });

  test("a drawer opened and closed mid-batch blocks the failure restore", async () => {
    const thirdItem = {
      ...secondItem,
      id: "n_003",
      repositoryId: "other--docs",
      repositoryName: "other/docs",
      subject: "Docs build",
      isRead: 0,
    };
    const threeRepoPayload = {
      ...notificationsPayload,
      mainFlow: [firstItem, secondItem, thirdItem],
      facets: {
        types: notificationsPayload.facets.types,
        repos: [
          ...notificationsPayload.facets.repos,
          { id: "other--docs", fullName: "other/docs", main: 1, quiet: 0, isSnoozed: false },
        ],
      },
    };
    let resolveWeb: (value: Response) => void = () => {};
    const webGate = new Promise<Response>((resolve) => {
      resolveWeb = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        const body = JSON.parse(String(init?.body)) as { repositoryId?: string };
        if (body.repositoryId === "acme--web") return webGate;
        return Response.json({ updated: 1, action: "done" });
      }
      if (url.includes("/api/notifications")) return Response.json(threeRepoPayload);
      if (url.includes("/api/thread")) {
        return Response.json({ content: null, comments: [], checks: null, runs: [] });
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    // The drawer starts on the web item, so the batch closes it.
    fireEvent.click(screen.getByText("Fix flaky login redirect"));
    await screen.findByRole("dialog", { name: "Preview drawer" });

    await selectWebAndApi();
    const menu = openBulkMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (2)" }));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.filter(([input]) => String(input) === "/api/notifications/bulk")
      ).toHaveLength(1);
    });
    // A newer drawer choice lands mid-batch on an unbatched row, then the
    // user dismisses it.
    fireEvent.click(screen.getByText("Docs build"));
    await screen.findByRole("dialog", { name: "Preview drawer" });
    fireEvent.click(screen.getByRole("button", { name: "Close details" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Preview drawer" })).not.toBeInTheDocument();
    });
    resolveWeb(new Response("nope", { status: 500 }));

    expect(
      await screen.findByText(/Done failed for acme\/web; those repos were restored\./)
    ).toBeInTheDocument();
    // The web failure must not resurrect the dismissed drawer.
    expect(screen.queryByRole("dialog", { name: "Preview drawer" })).not.toBeInTheDocument();
  });

  test("bulk snooze marks its targets busy until it settles", async () => {
    let resolvePatch: (value: Response) => void = () => {};
    const patchGate = new Promise<Response>((resolve) => {
      resolvePatch = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.startsWith("/api/repositories/")) return patchGate;
      if (url.includes("/api/notifications")) return Response.json(notificationsPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectWebAndApi();
    const menu = openBulkMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /^In 1 hour/ }));

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/repositories/acme--web")).toHaveLength(1);
    });
    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
    const reopened = await screen.findByRole("menu", { name: "Actions for 2 repositories" });
    expect(
      within(reopened).getByRole("menuitem", { name: "Mark all as done (2)" })
    ).toBeDisabled();

    resolvePatch(Response.json({}));
    expect(await screen.findByText("2 repositories snoozed.")).toBeInTheDocument();
  });

  test("bulk done runs repositories sequentially so rollbacks chain settled state", async () => {
    let resolveWeb: (value: Response) => void = () => {};
    const webGate = new Promise<Response>((resolve) => {
      resolveWeb = resolve;
    });
    let resolveApi: (value: Response) => void = () => {};
    const apiGate = new Promise<Response>((resolve) => {
      resolveApi = resolve;
    });
    const order: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        const body = JSON.parse(String(init?.body)) as { repositoryId?: string };
        if (body.repositoryId === "acme--web") {
          order.push("post-web");
          return webGate;
        }
        order.push("post-api");
        return apiGate;
      }
      if (url.includes("/api/notifications")) {
        order.push("get-notifications");
        return Response.json(notificationsPayload);
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      if (url.includes("/api/sync")) {
        return Response.json({ fresh: true, pollIntervalSecs: 60, lastSyncAt: Date.now() });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectWebAndApi();
    const menu = openBulkMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (2)" }));

    await waitFor(() => {
      expect(order).toContain("post-web");
    });
    expect(order).not.toContain("post-api");
    resolveWeb(Response.json({ updated: 1, action: "done" }));

    await waitFor(() => {
      expect(order).toContain("post-api");
    });
    // The second repository only starts after the first settles, so its
    // rollback snapshot already includes the first repository's outcome.
    expect(order.indexOf("post-web")).toBeLessThan(order.indexOf("post-api"));
    resolveApi(Response.json({ updated: 1, action: "done" }));

    await waitFor(() => {
      const bodies = fetchMock.mock.calls
        .filter(([input]) => String(input) === "/api/notifications/bulk")
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies).toEqual([
        { repositoryId: "acme--web", action: "done", states: ["unread"] },
        { repositoryId: "acme--api", action: "done", states: ["unread"] },
      ]);
    });
  });

  test("bulk done keeps successes when the refresh fails", async () => {
    // Every list load works until the batch starts; from then on the
    // confirming refresh fails.
    let batchStarted = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        batchStarted = true;
        const body = JSON.parse(String(init?.body)) as { repositoryId?: string };
        if (body.repositoryId === "acme--api") {
          return new Response("nope", { status: 500 });
        }
        return Response.json({ updated: 1, action: "done" });
      }
      if (url.includes("/api/notifications")) {
        if (!batchStarted) return Response.json(notificationsPayload);
        throw new Error("network unavailable");
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectWebAndApi();
    const menu = openBulkMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (2)" }));

    // The successful repository stays done while the failed one rolls back,
    // even though the confirming refresh never lands.
    await waitFor(() => {
      expect(screen.queryByText("Fix flaky login redirect")).not.toBeInTheDocument();
    });
    expect(screen.getByText("Bump the linter")).toBeInTheDocument();
    expect(
      screen.queryByText("Mark all as done failed. Restored previous state.")
    ).not.toBeInTheDocument();
  });

  test("bulk done reports total failure with the legacy copy", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        return new Response("nope", { status: 500 });
      }
      if (url.includes("/api/notifications")) return Response.json(notificationsPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectWebAndApi();
    const menu = openBulkMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Mark all as done (2)" }));

    expect(
      await screen.findByText("Mark all as done failed. Restored previous state.")
    ).toBeInTheDocument();
    expect(screen.getByText("Fix flaky login redirect")).toBeInTheDocument();
    expect(screen.getByText("Bump the linter")).toBeInTheDocument();
  });

  test("bulk snooze reports partial failure and keeps the success", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.startsWith("/api/repositories/")) {
        const body = JSON.parse(String(init?.body)) as { snoozedUntil?: unknown };
        if (url.endsWith("acme--api")) {
          return new Response("nope", { status: 500 });
        }
        expect(typeof body.snoozedUntil).toBe("number");
        return Response.json({});
      }
      if (url.includes("/api/notifications")) return Response.json(notificationsPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectWebAndApi();
    const menu = openBulkMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /^In 1 hour/ }));

    expect(
      await screen.findByText("Repository snoozed. Failed for acme/api; those repos were restored.")
    ).toBeInTheDocument();
    expect(screen.queryByText("Snooze failed. Previous setting restored.")).not.toBeInTheDocument();
  });
});
