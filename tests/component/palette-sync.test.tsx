import * as React from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { AppShell } from "@/components/app-shell";
import { SYNC_FEEDBACK_AUTO_DISMISS_MS } from "@/components/sync-status";
import InboxPage from "@/app/page";
import ReposPage from "@/app/repos/page";
import RateLimitsPage from "@/app/rate-limits/page";
import SettingsPage from "@/app/settings/page";
import { resetUIStore, useUIStore } from "@/lib/ui-store";
import { createTestQueryClient } from "./support/render-with-query";

const nav = vi.hoisted(() => {
  const state = {
    pathname: "/",
    params: new URLSearchParams(""),
    listeners: new Set<() => void>(),
    push: vi.fn(),
    replace: vi.fn(),
    back: vi.fn(),
    setPathname(next: string) {
      state.pathname = next;
      for (const listener of state.listeners) listener();
    },
  };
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
    usePathname: () =>
      useSyncExternalStore(
        (onChange: () => void) => {
          nav.listeners.add(onChange);
          return () => nav.listeners.delete(onChange);
        },
        () => nav.pathname
      ),
  };
});

const notificationsPayload = {
  lastSyncAt: Date.parse("2026-01-15T10:00:00Z"),
  stale: false,
  queueDepth: 0,
  mainFlow: [
    {
      id: "n_001",
      repositoryId: "acme--web",
      repositoryName: "acme/web",
      subject: "Fix flaky login redirect",
      subjectType: "PullRequest",
      subjectState: "open",
      reason: "mention",
      prMerged: false,
      createdAt: Date.parse("2026-01-15T10:00:00Z"),
      isRead: 0,
      isDone: 0,
      sourceUrl: "https://github.com/acme/web/pull/1",
      due: true,
      dueLabel: null,
    },
  ],
  collapsedSection: [],
  facets: {
    types: [{ value: "pull_request", label: "Pull requests", count: 1 }],
    repos: [{ id: "acme--web", fullName: "acme/web", main: 1, quiet: 0, isSnoozed: false }],
  },
};

const repositoriesPayload = {
  repositories: [
    {
      id: "acme--web",
      fullName: "acme/web",
      relationship: "owned",
      rhythm: "immediate",
      nextDueAt: null,
      snoozedUntil: null,
      pinned: false,
      pendingCount: 1,
    },
  ],
};

const rateLimitsPayload = {
  fetchedAt: Date.parse("2026-01-15T12:00:00Z"),
  usage: {
    core: { limit: 5000, used: 100, remaining: 4900, percent: 2, status: "ok", resetsAt: null, resetsInSecs: null },
    graphql: { limit: 5000, used: 50, remaining: 4950, percent: 1, status: "ok", resetsAt: null, resetsInSecs: null },
    search: { limit: 30, used: 0, remaining: 30, percent: 0, status: "ok", resetsAt: null, resetsInSecs: null },
  },
};

const settingsDatabasePayload = {
  database: { configPath: "/cfg/config.json", databasePath: "/data/ghn.db", sizeBytes: 4096 },
};

const settingsGithubPayload = {
  github: {
    connected: true,
    viewerLogin: "octo",
    reason: null,
    tokenPresent: true,
    tokenSource: "env",
    ghCliAuthenticated: true,
    ghCliDetail: null,
  },
};

interface FetchStubOptions {
  onSync?: (init?: RequestInit) => Promise<Response> | Response;
  connection?: Record<string, unknown>;
}

function installFetch(options: FetchStubOptions = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/sync")) {
      if (options.onSync) return options.onSync(init);
      return Response.json({
        fresh: true,
        pollIntervalSecs: 60,
        lastSyncAt: Date.parse("2026-01-15T12:00:00Z"),
      });
    }
    if (url.includes("/api/notifications")) {
      return Response.json(notificationsPayload);
    }
    if (url.includes("/api/repositories")) {
      return Response.json(repositoriesPayload);
    }
    if (url.includes("/api/rate-limits")) {
      return Response.json(rateLimitsPayload);
    }
    if (url.includes("/api/settings/database")) {
      return Response.json(settingsDatabasePayload);
    }
    if (url.includes("/api/settings/github")) {
      return Response.json(settingsGithubPayload);
    }
    if (url.includes("/api/connection")) {
      return Response.json(
        options.connection ?? {
          connected: true,
          lastSyncAt: Date.parse("2026-01-15T10:00:00Z"),
          pollIntervalSecs: 60,
        }
      );
    }
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function syncCalls(fetchMock: ReturnType<typeof installFetch>) {
  return fetchMock.mock.calls.filter(([input]) => String(input) === "/api/sync");
}

function RouteApp() {
  const [route, setRoute] = React.useState(nav.pathname);
  React.useEffect(() => {
    const listener = () => setRoute(nav.pathname);
    nav.listeners.add(listener);
    return () => {
      nav.listeners.delete(listener);
    };
  }, []);
  let page: React.ReactNode = <InboxPage />;
  if (route === "/repos") page = <ReposPage />;
  else if (route === "/rate-limits") page = <RateLimitsPage />;
  else if (route === "/settings") page = <SettingsPage />;
  else if (route === "/help") page = <div>Help content</div>;
  return <AppShell>{page}</AppShell>;
}

async function runPaletteCommand(label: string) {
  act(() => {
    useUIStore.getState().openPalette();
  });
  const option = await screen.findByText(label);
  fireEvent.click(option);
}

describe("palette refresh and full sync across routes", () => {
  beforeEach(() => {
    nav.pathname = "/";
    nav.params = new URLSearchParams("");
    nav.push.mockClear();
    nav.replace.mockClear();
    nav.back.mockClear();
    localStorage.clear();
    sessionStorage.clear();
    resetUIStore();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  for (const route of ["/repos", "/rate-limits", "/settings", "/help"] as const) {
    test(`Refresh from GitHub executes in place on ${route} and does not replay on navigating to /`, async () => {
      nav.pathname = route;
      const syncSettledSpy = vi.fn();
      window.addEventListener("ghn:sync-settled", syncSettledSpy);
      try {
        let resolveSync: (res: Response) => void = () => {};
        const syncGate = new Promise<Response>((resolve) => {
          resolveSync = resolve;
        });
        const fetchMock = installFetch({ onSync: () => syncGate });
        const client = createTestQueryClient();

        render(
          <QueryClientProvider client={client}>
            <RouteApp />
          </QueryClientProvider>
        );

        await runPaletteCommand("Refresh from GitHub");

        expect(useUIStore.getState().paletteOpen).toBe(false);
        expect(nav.push).not.toHaveBeenCalled();

        await waitFor(() => {
          expect(syncCalls(fetchMock)).toHaveLength(1);
        });
        expect(syncCalls(fetchMock)[0]![1]?.method).toBe("POST");
        expect(syncCalls(fetchMock)[0]![1]?.body).toBe("{}");
        expect(await screen.findByText("Syncing from GitHub…")).toBeInTheDocument();

        resolveSync(
          Response.json({
            fresh: true,
            pollIntervalSecs: 60,
            lastSyncAt: Date.parse("2026-01-15T12:00:00Z"),
          })
        );

        expect(await screen.findByText("Synced from GitHub.")).toBeInTheDocument();
        expect(syncSettledSpy).toHaveBeenCalledTimes(1);

        // Navigating back to `/` must not replay the already-handled sync request.
        act(() => {
          nav.setPathname("/");
        });
        expect(await screen.findByText("Fix flaky login redirect")).toBeInTheDocument();
        expect(screen.queryByText("Synced from GitHub.")).not.toBeInTheDocument();
        expect(syncCalls(fetchMock)).toHaveLength(1);
      } finally {
        window.removeEventListener("ghn:sync-settled", syncSettledSpy);
      }
    });

    test(`Full sync from GitHub posts full: true in place on ${route}`, async () => {
      nav.pathname = route;
      let resolveSync: (res: Response) => void = () => {};
      const syncGate = new Promise<Response>((resolve) => {
        resolveSync = resolve;
      });
      const fetchMock = installFetch({ onSync: () => syncGate });
      const client = createTestQueryClient();

      render(
        <QueryClientProvider client={client}>
          <RouteApp />
        </QueryClientProvider>
      );

      await runPaletteCommand("Full sync from GitHub");

      await waitFor(() => {
        expect(syncCalls(fetchMock)).toHaveLength(1);
      });
      expect(syncCalls(fetchMock)[0]![1]?.body).toBe(JSON.stringify({ full: true }));
      expect(
        await screen.findByText("Running full sync from GitHub…")
      ).toBeInTheDocument();

      resolveSync(
        Response.json({
          fresh: true,
          pollIntervalSecs: 60,
          lastSyncAt: Date.parse("2026-01-15T12:00:00Z"),
        })
      );

      expect(await screen.findByText("Full sync complete.")).toBeInTheDocument();
      expect(nav.push).not.toHaveBeenCalled();

      // Dismissing clears the status strip cleanly.
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      expect(screen.queryByText("Full sync complete.")).not.toBeInTheDocument();
    });
  }

  test("Refresh and Full sync from the palette on / fire strictly once and never replay on remount", async () => {
    nav.pathname = "/";
    const fetchMock = installFetch();
    const client = createTestQueryClient();

    render(
      <QueryClientProvider client={client}>
        <RouteApp />
      </QueryClientProvider>
    );
    await screen.findByText("Fix flaky login redirect");

    await runPaletteCommand("Refresh from GitHub");
    await waitFor(() => {
      expect(syncCalls(fetchMock)).toHaveLength(1);
    });
    expect(syncCalls(fetchMock)[0]![1]?.body).toBe("{}");
    // Inbox owns its own sync header; the shell banner stays hidden on `/`.
    expect(screen.queryByText("Synced from GitHub.")).not.toBeInTheDocument();

    await runPaletteCommand("Full sync from GitHub");
    await waitFor(() => {
      expect(syncCalls(fetchMock)).toHaveLength(2);
    });
    expect(syncCalls(fetchMock)[1]![1]?.body).toBe(JSON.stringify({ full: true }));

    // Unmount and remount InboxPage via route switches: zero replayed syncs.
    act(() => {
      nav.setPathname("/repos");
    });
    await screen.findByRole("heading", { name: "Repositories" });
    // Navigating away after an inbox sync must not flash a stale success banner.
    expect(screen.queryByText("Full sync complete.")).not.toBeInTheDocument();

    act(() => {
      nav.setPathname("/");
    });
    await screen.findByText("Fix flaky login redirect");
    expect(syncCalls(fetchMock)).toHaveLength(2);
  });

  test("soft and network sync failures on /repos show an alert with working Retry and Dismiss", async () => {
    nav.pathname = "/repos";
    let attempt = 0;
    const fetchMock = installFetch({
      onSync: () => {
        attempt += 1;
        if (attempt === 1) {
          return Response.json({ fresh: false, reason: "rate_limited" });
        }
        if (attempt === 2) {
          return Promise.reject(new Error("offline"));
        }
        return Response.json({
          fresh: true,
          pollIntervalSecs: 60,
          lastSyncAt: Date.parse("2026-01-15T12:00:00Z"),
        });
      },
    });
    const client = createTestQueryClient();

    render(
      <QueryClientProvider client={client}>
        <RouteApp />
      </QueryClientProvider>
    );
    await screen.findByRole("heading", { name: "Repositories" });

    await runPaletteCommand("Full sync from GitHub");

    const rateAlert = await screen.findByRole("alert");
    expect(rateAlert).toHaveTextContent(
      "GitHub rate limit reached. Retry shortly; cached inbox shown."
    );

    // Retry preserves the failed sync mode (`full: true`).
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(syncCalls(fetchMock)).toHaveLength(2);
    });
    expect(syncCalls(fetchMock)[1]![1]?.body).toBe(JSON.stringify({ full: true }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Sync failed. Showing last loaded data."
    );

    // A second retry succeeds.
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(syncCalls(fetchMock)).toHaveLength(3);
    });
    expect(await screen.findByText("Full sync complete.")).toBeInTheDocument();

    // Refresh failure -> Dismiss clears the alert and shared syncError.
    attempt = 1;
    await runPaletteCommand("Refresh from GitHub");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Sync failed. Showing last loaded data."
    );
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(useUIStore.getState().syncError).toBeNull();
  });

  test("success feedback on non-inbox routes auto-dismisses after the timeout", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    nav.pathname = "/repos";
    installFetch();
    const client = createTestQueryClient();

    render(
      <QueryClientProvider client={client}>
        <RouteApp />
      </QueryClientProvider>
    );

    act(() => {
      useUIStore.getState().requestRefresh();
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText("Synced from GitHub.")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(SYNC_FEEDBACK_AUTO_DISMISS_MS);
    });
    expect(screen.queryByText("Synced from GitHub.")).not.toBeInTheDocument();
  });

  test("navigating from /repos to / while sync is in flight shares busy state and refreshes inbox", async () => {
    nav.pathname = "/repos";
    let resolveSync: (res: Response) => void = () => {};
    const syncGate = new Promise<Response>((resolve) => {
      resolveSync = resolve;
    });
    const fetchMock = installFetch({ onSync: () => syncGate });
    const client = createTestQueryClient();

    render(
      <QueryClientProvider client={client}>
        <RouteApp />
      </QueryClientProvider>
    );
    await screen.findByRole("heading", { name: "Repositories" });

    await runPaletteCommand("Refresh from GitHub");
    expect(await screen.findByText("Syncing from GitHub…")).toBeInTheDocument();

    // Switch to Inbox before /api/sync resolves.
    act(() => {
      nav.setPathname("/");
    });
    await screen.findByText("Fix flaky login redirect");
    expect(screen.getByRole("button", { name: "Refresh inbox from GitHub" })).toBeDisabled();
    expect(syncCalls(fetchMock)).toHaveLength(1);

    resolveSync(
      Response.json({
        fresh: true,
        pollIntervalSecs: 60,
        lastSyncAt: Date.parse("2026-01-15T12:00:00Z"),
      })
    );

    await waitFor(() => {
      expect(useUIStore.getState().activeSyncRuns).toHaveLength(0);
    });
    expect(syncCalls(fetchMock)).toHaveLength(1);
  });

  test("non-inbox sync refreshes active route queries (repositories and rate limits)", async () => {
    nav.pathname = "/repos";
    const fetchMock = installFetch();
    const client = createTestQueryClient();

    render(
      <QueryClientProvider client={client}>
        <RouteApp />
      </QueryClientProvider>
    );
    await screen.findByText("acme/web");
    const repoFetchesBefore = fetchMock.mock.calls.filter(([u]) =>
      String(u).includes("/api/repositories")
    ).length;

    await runPaletteCommand("Refresh from GitHub");
    await screen.findByText("Synced from GitHub.");

    await waitFor(() => {
      const repoFetchesAfter = fetchMock.mock.calls.filter(([u]) =>
        String(u).includes("/api/repositories")
      ).length;
      expect(repoFetchesAfter).toBeGreaterThan(repoFetchesBefore);
    });
  });

  test("Retry on a failed refresh re-runs incremental refresh without full: true", async () => {
    nav.pathname = "/settings";
    let fail = true;
    const fetchMock = installFetch({
      onSync: () => {
        if (fail) {
          fail = false;
          return Response.json({ fresh: false, reason: "network" });
        }
        return Response.json({ fresh: true, pollIntervalSecs: 60 });
      },
    });
    const client = createTestQueryClient();

    render(
      <QueryClientProvider client={client}>
        <RouteApp />
      </QueryClientProvider>
    );
    await screen.findByRole("heading", { name: "Settings" });

    await runPaletteCommand("Refresh from GitHub");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "GitHub unreachable. Showing cached inbox."
    );

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Synced from GitHub.")).toBeInTheDocument();
    expect(syncCalls(fetchMock)).toHaveLength(2);
    expect(syncCalls(fetchMock)[1]![1]?.body).toBe("{}");
  });
});
