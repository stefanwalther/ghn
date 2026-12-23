import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
  sync?: unknown;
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
      return Response.json(
        options.sync ?? { fresh: true, pollIntervalSecs: 60, lastSyncAt: Date.now() }
      );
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

    expect(callsTo(fetchMock, "/api/notifications?bucket=actionable")).toHaveLength(1);
    expect(callsTo(fetchMock, "/api/notifications?bucket=actionable")[0]?.[0]).toBe(
      "/api/notifications?bucket=actionable"
    );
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
    expect(callsTo(fetchMock, "/api/notifications?bucket=actionable")).toHaveLength(2);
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
      expect(callsTo(fetchMock, "/api/notifications?bucket=actionable")).toHaveLength(2);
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
    // Once Release drops to 0, it folds under the empty-filters toggle.
    expect(
      await within(screen.getByRole("button", { name: "Show all" })).findByText("0")
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show 1 empty" }));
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

  test("the bulk bar unlocks as soon as the request answers", async () => {
    let bulkSent = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        bulkSent = true;
        return Response.json({ updated: 1, action: "read", remote: "background", queued: 1 });
      }
      if (url.includes("/api/notifications")) {
        // The confirming refetch never lands.
        if (bulkSent) return new Promise<Response>(() => {});
        return Response.json(notificationsPayload);
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Bump the linter");

    fireEvent.click(screen.getByRole("checkbox", { name: "Select Bump the linter" }));
    fireEvent.click(screen.getByRole("button", { name: "Mark as read" }));
    await waitFor(() => expect(bulkSent).toBe(true));

    fireEvent.click(screen.getByRole("checkbox", { name: "Select Bump the linter" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Done" })).not.toBeDisabled();
    });
    // A routine action says nothing.
    expect(screen.queryByText(/syncing to GitHub/)).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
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

  test("syncing the open item reloads its preview", async () => {
    const fetchMock = installFetch();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Bump the linter");

    fireEvent.click(screen.getByText("Bump the linter"));
    await screen.findByRole("dialog", { name: "Preview drawer" });
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/thread?id=n_002")).toHaveLength(1);
    });

    fireEvent.click(screen.getByRole("button", { name: "Actions for Bump the linter" }));
    const menu = await screen.findByRole("menu", { name: "Actions for Bump the linter" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Sync this item/ }));

    // The server dropped its cached preview, so the drawer asks again.
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/thread?id=n_002")).toHaveLength(2);
    });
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
      expect(
        callsTo(fetchMock, "/api/notifications?bucket=actionable").length
      ).toBeGreaterThanOrEqual(2);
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

  test("keeps aged data out of the error banner and shows the banner only on sync failure", async () => {
    const fetchMock = installFetch({
      notifications: {
        ...notificationsPayload,
        lastSyncAt: Date.parse("2026-01-15T10:00:00Z"),
        stale: true,
      },
      sync: {
        fresh: false,
        reason: "network",
      },
    });

    renderWithQuery(<InboxPage />);

    await screen.findByText("Fix flaky login redirect");
    expect(screen.queryByText(/Data may be stale/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Refresh inbox from GitHub" }));
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/sync")).toHaveLength(1);
    });
    expect(await screen.findByText(/GitHub unreachable\./)).toBeInTheDocument();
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

  test("dragging the separator resizes by pointer delta without jumping and double-click resets the width", async () => {
    installFetch();
    const originalCapture = window.HTMLElement.prototype.setPointerCapture;
    window.HTMLElement.prototype.setPointerCapture = vi.fn();
    try {
      renderWithQuery(<InboxPage />);
      await screen.findByText("Fix flaky login redirect");

      const aside = screen.getByRole("complementary", { name: "Inbox filters" });
      const scroller = aside.querySelector("[data-sidebar-scroll]");
      const handle = screen.getByRole("separator", { name: "Resize filters sidebar" });
      const line = () => handle.querySelector("span")?.style.opacity ?? null;

      expect(scroller).not.toBeNull();
      expect(scroller).toHaveClass("subtle-scrollbar");
      expect(scroller?.contains(handle)).toBe(false);

      fireEvent.mouseOver(handle);
      expect(line()).toBe("1");

      // Secondary button press does not start a resize drag.
      fireEvent.pointerDown(handle, { button: 2, clientX: 300 });
      expect(handle).not.toHaveAttribute("data-resizing");

      // Grabbing anywhere in the gutter keeps the current width until moved.
      fireEvent.pointerDown(handle, { button: 0, clientX: 300 });
      expect(sidebarWidth()).toBe("256px");
      expect(handle).toHaveAttribute("data-resizing", "true");
      expect(document.body.style.userSelect).toBe("none");
      expect(document.body.style.cursor).toBe("ew-resize");

      fireEvent.pointerMove(handle, { clientX: 380 });
      expect(sidebarWidth()).toBe("336px");

      fireEvent.pointerMove(handle, { clientX: 600 });
      expect(sidebarWidth()).toBe("480px");

      fireEvent.pointerUp(handle);
      expect(sidebarWidth()).toBe("480px");
      expect(localStorage.getItem("ghn:filter-width")).toBe("480");
      expect(handle).not.toHaveAttribute("data-resizing");
      expect(document.body.style.userSelect).toBe("");
      expect(document.body.style.cursor).toBe("");
      // Still hovered after release, so the indicator remains visible.
      expect(line()).toBe("1");

      // Dragging off the handle keeps the line visible until release, then hides it.
      fireEvent.pointerDown(handle, { button: 0, clientX: 480 });
      fireEvent.mouseOut(handle);
      expect(line()).toBe("1");
      fireEvent.pointerMove(handle, { clientX: 400 });
      expect(sidebarWidth()).toBe("400px");
      fireEvent.pointerUp(handle);
      expect(line()).toBe("0");

      // Releasing outside a real layout rect or canceling clears hover state.
      const rectSpy = vi.spyOn(handle, "getBoundingClientRect").mockReturnValue({
        left: 400,
        right: 416,
        top: 0,
        bottom: 400,
        width: 16,
        height: 400,
        x: 400,
        y: 0,
        toJSON: () => ({}),
      });
      try {
        fireEvent.mouseOver(handle);
        fireEvent.pointerDown(handle, { button: 0, clientX: 408, clientY: 100 });
        fireEvent.pointerUp(handle, { clientX: 600, clientY: 100 });
        expect(line()).toBe("0");

        fireEvent.mouseOver(handle);
        fireEvent.pointerDown(handle, { button: 0, clientX: 408, clientY: 100 });
        fireEvent.pointerCancel(handle);
        expect(line()).toBe("0");
      } finally {
        rectSpy.mockRestore();
      }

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
      if (url.startsWith("/api/notifications") && !url.includes("/bulk") && bulkCalled) {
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
      repositoryIds: ["acme--web"],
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
      repositoryIds: ["acme--web"],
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

  test("a failed group done keeps every repo in the filter and restores them", async () => {
    nav.params = new URLSearchParams("");
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) return new Response("nope", { status: 500 });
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

    // One request covers both repositories, so a failure restores both and
    // nothing jumps away from the selection.
    expect(
      await screen.findByText("Mark all as done failed. Restored previous state.")
    ).toBeInTheDocument();
    expect(screen.getByText("Fix flaky login redirect")).toBeInTheDocument();
    expect(screen.getByText("Bump the linter")).toBeInTheDocument();
    expect(nav.replace.mock.calls.slice(baseline)).toEqual([]);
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
      repositoryIds: ["acme--web"],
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

  test("repo mark-done confirmation focuses the OK button so Enter confirms and Escape cancels", async () => {
    const user = userEvent.setup();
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
    await user.click(screen.getByRole("menuitem", { name: "Mark all as done (30)" }));

    const dialog = await screen.findByRole("alertdialog", { name: /Mark 30 as done/ });
    const confirmBtn = within(dialog).getByRole("button", { name: "Mark 30 done" });
    await waitFor(() => {
      expect(confirmBtn).toHaveFocus();
    });

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });
    expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(0);

    openRepoMenu();
    await user.click(screen.getByRole("menuitem", { name: "Mark all as done (30)" }));
    const retryDialog = await screen.findByRole("alertdialog", { name: /Mark 30 as done/ });
    const retryConfirm = within(retryDialog).getByRole("button", { name: "Mark 30 done" });
    await waitFor(() => {
      expect(retryConfirm).toHaveFocus();
    });

    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
    const [, init] = callsTo(fetchMock, "/api/notifications/bulk")[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({
      repositoryIds: ["acme--web"],
      action: "done",
      states: ["unread"],
    });
  });

  test("repo mark-done confirmation still cancels when focus moves to Cancel before Enter", async () => {
    const user = userEvent.setup();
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
          ],
        },
      },
    });
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    openRepoMenu();
    await user.click(screen.getByRole("menuitem", { name: "Mark all as done (30)" }));

    const dialog = await screen.findByRole("alertdialog", { name: /Mark 30 as done/ });
    const confirmBtn = within(dialog).getByRole("button", { name: "Mark 30 done" });
    const cancelBtn = within(dialog).getByRole("button", { name: "Cancel" });
    await waitFor(() => {
      expect(confirmBtn).toHaveFocus();
    });

    await user.tab();
    expect(cancelBtn).toHaveFocus();
    await user.keyboard("{Enter}");

    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });
    expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(0);
  });

  test("repo mark-done confirmation confirms on Enter when focus leaves the buttons", async () => {
    const user = userEvent.setup();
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
    await user.click(screen.getByRole("menuitem", { name: "Mark all as done (30)" }));

    const dialog = await screen.findByRole("alertdialog", { name: /Mark 30 as done/ });
    const confirmBtn = within(dialog).getByRole("button", { name: "Mark 30 done" });
    await waitFor(() => {
      expect(confirmBtn).toHaveFocus();
    });

    // Clicking non-interactive dialog copy drops button focus; modified or other
    // keys stay ignored while plain Enter still confirms.
    await user.click(within(dialog).getByText("Mark 30 as done?"));
    await user.keyboard("d");
    await user.keyboard("{Shift>}{Enter}{/Shift}");
    expect(screen.getByRole("alertdialog", { name: /Mark 30 as done/ })).toBeInTheDocument();
    expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(0);

    await user.keyboard("{Enter}");

    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
  });

  test("opening repo mark-done with keyboard Enter waits for a second Enter to confirm", async () => {
    const user = userEvent.setup();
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
    const menuItem = screen.getByRole("menuitem", { name: "Mark all as done (30)" });
    menuItem.focus();
    await user.keyboard("{Enter}");

    const dialog = await screen.findByRole("alertdialog", { name: /Mark 30 as done/ });
    expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(0);
    await waitFor(() => {
      expect(within(dialog).getByRole("button", { name: "Mark 30 done" })).toHaveFocus();
    });

    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
  });

  test("large selection mark-done confirmation defaults to OK while unsubscribe keeps Cancel", async () => {
    const user = userEvent.setup();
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

    await user.click(screen.getByRole("checkbox", { name: "Select all visible" }));
    await user.click(screen.getByRole("button", { name: "Unsubscribe" }));
    const unsubDialog = await screen.findByRole("alertdialog", { name: /Unsubscribe from/ });
    await waitFor(() => {
      expect(within(unsubDialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    });
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Done" }));
    const bulkDialog = await screen.findByRole("alertdialog", { name: /Mark 30 selected as done/ });
    await waitFor(() => {
      expect(within(bulkDialog).getByRole("button", { name: "Mark 30 done" })).toHaveFocus();
    });

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });
    expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Done" }));
    const retryBulk = await screen.findByRole("alertdialog", { name: /Mark 30 selected as done/ });
    await waitFor(() => {
      expect(within(retryBulk).getByRole("button", { name: "Mark 30 done" })).toHaveFocus();
    });
    // Also confirm the fallback path when button focus is dropped.
    await user.click(within(retryBulk).getByText("Mark 30 selected as done?"));
    await user.keyboard("{Enter}");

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

  test("bulk read marks every selected repository read in one request", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        return Response.json({ updated: 4, action: "read", remote: "background", queued: 4 });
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
    const [, init] = fetchMock.mock.calls.filter(
      ([input]) => String(input) === "/api/notifications/bulk"
    )[0]!;
    const body = JSON.parse(String(init?.body)) as {
      repositoryIds: string[];
      action: string;
      states?: string[];
    };
    expect(body.action).toBe("read");
    expect(body.states).toEqual(["unread"]);
    expect([...body.repositoryIds].sort()).toEqual(["acme--api", "acme--web"]);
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
      ).toHaveLength(1);
    });
    const [, init] = fetchMock.mock.calls.filter(
      ([input]) => String(input) === "/api/notifications/bulk"
    )[0]!;
    const body = JSON.parse(String(init?.body)) as {
      repositoryIds: string[];
      action: string;
      states?: string[];
    };
    expect(body.action).toBe("done");
    expect(body.states).toEqual(["unread"]);
    expect([...body.repositoryIds].sort()).toEqual(["acme--api", "acme--web"]);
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
      repositoryIds: ["acme--web"],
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
      repositoryIds: ["acme--web"],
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
      repositoryIds: ["acme--web"],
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

    // One request covers both repositories with the same scope.
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
    const [, init] = callsTo(fetchMock, "/api/notifications/bulk")[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({
      repositoryIds: ["acme--web", "acme--api"],
      action: "done",
      states: ["unread"],
      types: ["pull_request"],
    });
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
      expect(callsTo(fetchMock, "/api/notifications?bucket=actionable")).toHaveLength(1);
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
    fireEvent.click(screen.getByRole("button", { name: "Show 1 empty" }));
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
      repositoryIds: ["acme--web"],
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
      repositoryIds: ["acme--web"],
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
      repositoryIds: ["acme--web"],
      action: "done",
      states: ["unread"],
    });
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
      if (url.includes("/api/notifications/bulk")) return webGate;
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
    resolveWeb(
      Response.json({ updated: 30, action: "done", remote: "background", queued: 30 })
    );

    // The summary renders just before the navigation decision runs. The
    // newer type choice must win over the stale repo target.
    expect(await screen.findByText(/^30 marked done/)).toBeInTheDocument();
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
      if (url.includes("/api/notifications/bulk")) return webGate;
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
      await screen.findByText("Mark all as done failed. Restored previous state.")
    ).toBeInTheDocument();
    // The failure must not resurrect the dismissed drawer.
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

  test("bulk read frees the repositories before the confirming refresh lands", async () => {
    let batchSent = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        batchSent = true;
        // One unread row, and it is on screen.
        return Response.json({ updated: 1, action: "read", remote: "background", queued: 1 });
      }
      if (url.includes("/api/notifications")) {
        // The confirming refresh never lands.
        if (batchSent) return new Promise<Response>(() => {});
        return Response.json(notificationsPayload);
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectWebAndApi();
    fireEvent.click(
      within(openBulkMenu()).getByRole("menuitem", { name: "Mark all as read (2)" })
    );

    // The batch is one request; once it answers, the repositories take new
    // actions even though the inbox has not been refetched yet.
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
    await waitFor(() => {
      const reopened = openBulkMenu();
      expect(
        within(reopened).getByRole("menuitem", { name: /^In 1 hour/ })
      ).not.toBeDisabled();
      fireEvent.keyDown(document, { key: "Escape" });
    });
    // Routine batches stay quiet.
    expect(screen.queryByText(/syncing to GitHub/)).not.toBeInTheDocument();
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
        return Response.json({ updated: 2, action: "done", remote: "background", queued: 2 });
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

    // Both repositories stay done even though the confirming refresh
    // never lands.
    await waitFor(() => {
      expect(screen.queryByText("Fix flaky login redirect")).not.toBeInTheDocument();
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText("Fix flaky login redirect")).not.toBeInTheDocument();
    expect(screen.queryByText("Bump the linter")).not.toBeInTheDocument();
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

  test("single-repo Force sync posts to the repo sync route, refetches, and summarizes marked-done items", async () => {
    let notifCalls = 0;
    let releaseSync!: () => void;
    const syncGate = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/repositories/acme--web/sync" && init?.method === "POST") {
        await syncGate;
        return Response.json({
          repositoryId: "acme--web",
          fullName: "acme/web",
          fresh: true,
          upserted: 2,
          markedDone: 2,
          subjectStatesUpdated: 0,
        });
      }
      if (url.includes("/api/notifications")) {
        notifCalls += 1;
        return Response.json(notificationsPayload);
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");
    const notifCallsBefore = notifCalls;

    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
    const menu = await screen.findByRole("menu", { name: "Actions for acme/web" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Force sync" }));

    expect(await screen.findByRole("status", { name: "Syncing acme/web" })).toBeInTheDocument();
    releaseSync();

    expect(
      await screen.findByText("Synced acme/web (2 marked done).")
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/repositories/acme--web/sync")).toHaveLength(1);
      expect(notifCalls).toBeGreaterThan(notifCallsBefore);
    });
    expect(screen.queryByRole("status", { name: "Syncing acme/web" })).not.toBeInTheDocument();
  });

  test("single-repo Force sync reports unreachable and auth errors clearly", async () => {
    let responseBody: Record<string, unknown> = {
      repositoryId: "acme--web",
      fullName: "acme/web",
      fresh: false,
      reason: "not_found",
      unreachable: true,
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/repositories/acme--web/sync" && init?.method === "POST") {
        return Response.json(responseBody);
      }
      if (url.includes("/api/notifications")) return Response.json(notificationsPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Force sync" }));
    expect(
      await screen.findByText("acme/web is no longer reachable on GitHub.")
    ).toBeInTheDocument();

    responseBody = {
      repositoryId: "acme--web",
      fullName: "acme/web",
      fresh: false,
      reason: "auth",
    };
    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Force sync" }));
    expect(await screen.findByText(/GitHub access missing/)).toBeInTheDocument();
  });

  test("bulk Force sync syncs every selected repository and reports partial failures", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/repositories/acme--web/sync" && init?.method === "POST") {
        return Response.json({
          repositoryId: "acme--web",
          fullName: "acme/web",
          fresh: true,
          upserted: 1,
          markedDone: 0,
        });
      }
      if (url === "/api/repositories/acme--api/sync" && init?.method === "POST") {
        return Response.json({
          repositoryId: "acme--api",
          fullName: "acme/api",
          fresh: false,
          reason: "network",
        });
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
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Force sync" }));

    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/repositories/acme--web/sync")).toHaveLength(1);
      expect(callsTo(fetchMock, "/api/repositories/acme--api/sync")).toHaveLength(1);
    });
    expect(
      await screen.findByText("Synced acme/web. Failed for acme/api.")
    ).toBeInTheDocument();
  });

  test("bulk Force sync caps concurrency at 3 and stops claiming repos after rate_limited", async () => {
    const fiveReposPayload = {
      ...notificationsPayload,
      facets: {
        ...notificationsPayload.facets,
        repos: [
          { id: "acme--web", fullName: "acme/web", main: 1, quiet: 0, isSnoozed: false },
          { id: "acme--api", fullName: "acme/api", main: 1, quiet: 0, isSnoozed: false },
          { id: "acme--cli", fullName: "acme/cli", main: 1, quiet: 0, isSnoozed: false },
          { id: "acme--docs", fullName: "acme/docs", main: 1, quiet: 0, isSnoozed: false },
          { id: "acme--sdk", fullName: "acme/sdk", main: 1, quiet: 0, isSnoozed: false },
        ],
      },
    };
    let inFlight = 0;
    let maxInFlight = 0;
    const calledRepos: string[] = [];
    const gates: Array<{ repo: string; release: () => void }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const match = url.match(/^\/api\/repositories\/([^/]+)\/sync$/);
      if (match && init?.method === "POST") {
        const repoId = match[1]!;
        calledRepos.push(repoId);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((resolve) => {
          gates.push({ repo: repoId, release: resolve });
        });
        inFlight -= 1;
        if (repoId === "acme--api") {
          return Response.json({
            repositoryId: repoId,
            fresh: false,
            reason: "rate_limited",
          });
        }
        return Response.json({
          repositoryId: repoId,
          fresh: true,
          upserted: 1,
          markedDone: 0,
        });
      }
      if (url.includes("/api/notifications")) return Response.json(fiveReposPayload);
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    await selectRepos("acme/web", "acme/api", "acme/cli", "acme/docs", "acme/sdk");
    fireEvent.contextMenu(screen.getByRole("button", { name: "Filter by acme/web" }));
    const menu = screen.getByRole("menu", { name: "Actions for 5 repositories" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Force sync" }));

    // Only 3 of the 5 selected repositories launch concurrently.
    await waitFor(() => {
      expect(gates).toHaveLength(3);
    });
    expect(maxInFlight).toBe(3);

    // Release acme--api (rate_limited) first so workers stop before claiming docs/sdk.
    const apiGate = gates.find((g) => g.repo === "acme--api")!;
    apiGate.release();
    await Promise.resolve();
    for (const gate of gates) {
      if (gate.repo !== "acme--api") gate.release();
    }

    expect(
      await screen.findByText(/Synced 2 repositories\. GitHub rate limit reached/)
    ).toBeInTheDocument();
    expect(maxInFlight).toBe(3);
    expect(calledRepos).toHaveLength(3);
    expect(calledRepos).not.toContain("acme--docs");
    expect(calledRepos).not.toContain("acme--sdk");
  });
});

describe("actionable-first inbox and resolved tray", () => {
  const actionableItem: InboxItem = {
    ...secondItem,
    id: "act_1",
    repositoryId: "acme--api",
    repositoryName: "acme/api",
    subject: "Review rate limiter retry",
    subjectType: "PullRequest",
    subjectState: "open",
    reason: "review_requested",
    prMerged: false,
  };
  const releaseReceipt: InboxItem = {
    ...firstItem,
    id: "rel_1",
    repositoryId: "acme--api",
    repositoryName: "acme/api",
    subject: "v3.1.0",
    subjectType: "Release",
    subjectState: null,
    reason: "release",
    prMerged: false,
  };
  const mergedReceipt: InboxItem = {
    ...firstItem,
    id: "mrg_1",
    repositoryId: "acme--api",
    repositoryName: "acme/api",
    subject: "Upgrade deps",
    subjectType: "PullRequest",
    subjectState: "closed",
    reason: "subscribed",
    prMerged: true,
  };

  function trayPayload(overrides: Partial<{ mainFlow: InboxItem[]; total: number; release: number; merged: number; closed: number }> = {}) {
    const release = overrides.release ?? 1;
    const merged = overrides.merged ?? 1;
    const closed = overrides.closed ?? 0;
    const total = overrides.total ?? release + merged + closed;
    return {
      lastSyncAt: null,
      stale: false,
      mainFlow: overrides.mainFlow ?? [actionableItem],
      collapsedSection: [],
      resolvedSummary: { release, merged, closed, total },
      facets: {
        types: [
          { value: "all", label: "All", count: (overrides.mainFlow ?? [actionableItem]).length + total },
          { value: "review_requested", label: "Review requested", count: 1 },
          { value: "release", label: "Release", count: release },
        ],
        repos: [
          { id: "acme--web", fullName: "acme/web", main: 2, quiet: 0, resolved: 2, isSnoozed: false },
          { id: "acme--api", fullName: "acme/api", main: 3, quiet: 0, resolved: total, isSnoozed: false },
          { id: "acme--cli", fullName: "acme/cli", main: 2, quiet: 0, resolved: 0, isSnoozed: false },
        ],
      },
    };
  }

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

  test("inspects resolved items lazily, respects unchecked exclusions on Clear, and undoes via Undo button", async () => {
    let swept = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (body.sweep) {
          swept = true;
          return Response.json({
            updated: 1,
            ids: ["rel_1"],
            action: "done",
            remote: "background",
            queued: 1,
            undoWindowMs: 10_000,
          });
        }
        if (body.action === "undo") {
          swept = false;
          return Response.json({ updated: 1, action: "undo", lossless: true });
        }
      }
      if (url.includes("bucket=resolved")) {
        return Response.json({
          ...trayPayload(),
          mainFlow: swept ? [mergedReceipt] : [releaseReceipt, mergedReceipt],
        });
      }
      if (url.includes("/api/notifications")) {
        return Response.json(
          swept ? trayPayload({ release: 0, merged: 1, total: 1 }) : trayPayload()
        );
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Review rate limiter retry");

    // Tray shows above Needs review; resolved bucket has not been fetched yet.
    expect(screen.getByText("Needs review")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Clear 2" })).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("bucket=resolved"))).toBe(false);

    // Expanding Inspect lazily fetches bucket=resolved.
    fireEvent.click(screen.getByRole("button", { name: "Inspect (2)" }));
    expect(await screen.findByText("v3.1.0")).toBeInTheDocument();
    expect(screen.getByText("Upgrade deps")).toBeInTheDocument();

    // Unchecking one item excludes it from Clear.
    fireEvent.click(screen.getByRole("checkbox", { name: "Include Upgrade deps in clear" }));
    expect(screen.getByRole("button", { name: "Clear 1" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear 1" }));
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
    expect(JSON.parse(String(callsTo(fetchMock, "/api/notifications/bulk")[0]![1]?.body))).toEqual({
      sweep: true,
      categories: ["release", "merged", "closed"],
      repos: [],
      types: [],
      ages: [],
      excludeIds: ["mrg_1"],
    });

    // Undo banner appears and posts action: "undo".
    expect(await screen.findByText("Cleared 1 resolved item.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(2);
    });
    expect(JSON.parse(String(callsTo(fetchMock, "/api/notifications/bulk")[1]![1]?.body))).toEqual({
      ids: ["rel_1"],
      action: "undo",
    });
    expect(await screen.findByText("Restored 1 resolved item.")).toBeInTheDocument();
  });

  test("w sweeps the tray, Cmd+Z undoes it, and n/p step between repositories", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (body.sweep) {
          return Response.json({
            updated: 2,
            ids: ["rel_1", "mrg_1"],
            action: "done",
            remote: "background",
            queued: 2,
            undoWindowMs: 10_000,
          });
        }
        return Response.json({ updated: 2, action: "undo", lossless: true });
      }
      if (url.includes("/api/notifications")) return Response.json(trayPayload());
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Review rate limiter retry");

    // w triggers sweep
    fireEvent.keyDown(window, { key: "w" });
    expect(await screen.findByText("Cleared 2 resolved items.")).toBeInTheDocument();

    // Cmd+Z triggers undo
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    expect(await screen.findByText("Restored 2 resolved items.")).toBeInTheDocument();

    // n jumps to the first actionable repo (skipping fyi-only acme/web), then p steps backward
    nav.replace.mockClear();
    fireEvent.keyDown(window, { key: "n" });
    expect(nav.replace).toHaveBeenLastCalledWith("/?repo=acme--api");

    fireEvent.keyDown(window, { key: "p" });
    expect(nav.replace).toHaveBeenLastCalledWith("/?repo=acme--cli");
  });

  test("sweeping more than 25 resolved items asks for confirmation with breakdown", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        return Response.json({ updated: 30, ids: ["rel_1"], action: "done", undoWindowMs: 10_000 });
      }
      if (url.includes("/api/notifications")) {
        return Response.json(trayPayload({ release: 10, merged: 12, closed: 8, total: 30 }));
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Review rate limiter retry");

    fireEvent.click(screen.getByRole("button", { name: "Clear 30" }));
    const dialog = await screen.findByRole("alertdialog", { name: /Clear 30 resolved items/ });
    expect(within(dialog).getByText(/10 releases, 12 merged, 8 closed/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Clear 30" })).toHaveFocus();
    expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(0);

    // Escape closes without sweeping.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(0);

    // Re-open, drop focus to document body, and confirm with Enter fallback.
    fireEvent.click(screen.getByRole("button", { name: "Clear 30" }));
    const dialog2 = await screen.findByRole("alertdialog", { name: /Clear 30 resolved items/ });
    const confirmBtn = within(dialog2).getByRole("button", { name: "Clear 30" });
    expect(confirmBtn).toHaveFocus();
    confirmBtn.blur();
    fireEvent.keyDown(window, { key: "Enter" });
    await waitFor(() => {
      expect(callsTo(fetchMock, "/api/notifications/bulk")).toHaveLength(1);
    });
  });

  test("sweep confirmation breakdown subtracts excluded items and keeps them in the tray", async () => {
    const resolvedBucket = [
      {
        ...firstItem,
        id: "rel_1",
        repositoryId: "acme--web",
        repositoryName: "acme/web",
        subject: "v3.1.0",
        subjectType: "Release",
        subjectState: null,
        reason: "release",
        prMerged: false,
      },
      {
        ...firstItem,
        id: "mrg_1",
        repositoryId: "acme--web",
        repositoryName: "acme/web",
        subject: "Upgrade deps",
        subjectType: "PullRequest",
        subjectState: "closed",
        reason: "merged",
        prMerged: true,
      },
    ];
    let resolveBulk: ((res: Response) => void) | null = null;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        return new Promise<Response>((resolve) => {
          resolveBulk = resolve;
        });
      }
      if (url.includes("bucket=resolved")) {
        return Response.json(
          trayPayload({ mainFlow: resolvedBucket, release: 10, merged: 12, closed: 8, total: 30 })
        );
      }
      if (url.includes("/api/notifications")) {
        return Response.json(trayPayload({ release: 10, merged: 12, closed: 8, total: 30 }));
      }
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Review rate limiter retry");

    // Inspect and uncheck one release before clicking Clear 29.
    fireEvent.click(screen.getByRole("button", { name: "Inspect (30)" }));
    expect(await screen.findByText("v3.1.0")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "Include v3.1.0 in clear" }));
    expect(screen.getByRole("button", { name: "Clear 29" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear 29" }));
    const dialog = await screen.findByRole("alertdialog", { name: /Clear 29 resolved items/ });
    expect(within(dialog).getByText(/9 releases, 12 merged, 8 closed/)).toBeInTheDocument();

    // Confirm: while the request is in flight, optimistic cache preserves the 1 excluded release.
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear 29" }));
    await waitFor(() => expect(resolveBulk).not.toBeNull());
    expect(screen.getByRole("region", { name: "Resolved and FYI receipts" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Releases (1)" })).toBeInTheDocument();
    resolveBulk!(
      Response.json({ updated: 29, ids: ["mrg_1"], action: "done", undoWindowMs: 10_000 })
    );
  });

  test("undo banner expires on wall-clock window even while hovered, and n includes all repos in state=done", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/notifications/bulk")) {
        return Response.json({
          updated: 2,
          ids: ["rel_1", "mrg_1"],
          action: "done",
          undoWindowMs: 1000,
        });
      }
      if (url.includes("/api/notifications")) return Response.json(trayPayload());
      if (url.includes("/api/connection")) return Response.json({ connected: true });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithQuery(<InboxPage />);
    await screen.findByText("Review rate limiter retry");

    fireEvent.click(screen.getByRole("button", { name: "Clear 2" }));
    const banner = (await screen.findByText("Cleared 2 resolved items.")).closest('[role="status"]');
    expect(banner).not.toBeNull();
    // Hovering the banner does not freeze the server deadline.
    fireEvent.mouseEnter(banner!);
    await waitFor(
      () => expect(screen.queryByText("Cleared 2 resolved items.")).not.toBeInTheDocument(),
      { timeout: 2500 }
    );
    cleanup();

    // In state=done (tray dissolved), n steps to acme/web rather than skipping it.
    nav.params = new URLSearchParams("state=done");
    nav.replace.mockClear();
    renderWithQuery(<InboxPage />);
    await screen.findByText("Review rate limiter retry");
    fireEvent.keyDown(window, { key: "n" });
    expect(nav.replace).toHaveBeenLastCalledWith("/?repo=acme--web&state=done");
  });

  test("shows ResolvedOnlyEmptyState for an FYI-only repo and bypasses the tray on type=release or state=done", async () => {
    nav.params = new URLSearchParams("repo=acme--web");
    const fetchMock = installFetch({
      notifications: trayPayload({ mainFlow: [], release: 1, merged: 1, total: 2 }),
    });
    renderWithQuery(<InboxPage />);
    expect(await screen.findByText("Nothing needs review in acme/web")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Skip to acme/api" }));
    expect(nav.replace).toHaveBeenLastCalledWith("/?repo=acme--api");
    cleanup();

    // Bypass on type=release: no bucket=actionable, no Resolved & FYI tray
    nav.params = new URLSearchParams("type=release");
    fetchMock.mockClear();
    renderWithQuery(<InboxPage />);
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([u]) => String(u) === "/api/notifications?type=release")
      ).toBe(true);
    });
    expect(screen.queryByRole("region", { name: "Resolved and FYI receipts" })).not.toBeInTheDocument();
    cleanup();

    // Bypass on state=done
    nav.params = new URLSearchParams("state=done");
    fetchMock.mockClear();
    renderWithQuery(<InboxPage />);
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([u]) => String(u) === "/api/notifications?state=done")
      ).toBe(true);
    });
    expect(screen.queryByRole("region", { name: "Resolved and FYI receipts" })).not.toBeInTheDocument();
  });
});
