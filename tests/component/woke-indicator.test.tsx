import * as React from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { WokeIndicator } from "@/components/woke-indicator";
import { FilterSidebar } from "@/components/inbox/filter-sidebar";
import { NotificationList, type InboxItem } from "@/components/inbox/notification-list";
import { DigestSection } from "@/components/inbox/digest-section";
import { RepoRow, type RepoRowData } from "@/components/repos/repo-row";
import { snoozePresets } from "@/lib/snooze";
import { useSnoozeWakeTimer } from "@/lib/use-snooze-wake";
import { resetUIStore } from "@/lib/ui-store";
import InboxPage from "@/app/page";
import ReposPage from "@/app/repos/page";
import { renderWithQuery } from "./support/render-with-query";

const nav = vi.hoisted(() => ({
  params: new URLSearchParams(""),
  replace: vi.fn(),
  push: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => nav.params,
  useRouter: () => ({ replace: nav.replace, push: nav.push }),
  usePathname: () => "/",
}));

const NOW = Date.parse("2026-06-15T12:00:00Z");
const WOKE_AT = NOW - 15 * 60 * 1000;

beforeEach(() => {
  nav.params = new URLSearchParams("");
  localStorage.clear();
  sessionStorage.clear();
  resetUIStore();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("WokeIndicator", () => {
  test("clicking invokes onDismiss without bubbling to the parent row", () => {
    const parentClick = vi.fn();
    const onDismiss = vi.fn();
    renderWithQuery(
      <div onClick={parentClick}>
        <WokeIndicator repoName="acme/web" wokeAt={WOKE_AT} variant="inline" onDismiss={onDismiss} />
      </div>
    );

    const btn = screen.getByRole("button", { name: "Dismiss Woke for acme/web" });
    expect(btn).toHaveTextContent("Woke");
    fireEvent.click(btn);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(parentClick).not.toHaveBeenCalled();
  });

  test("omitting onDismiss renders a non-interactive indicator", () => {
    renderWithQuery(<WokeIndicator repoName="acme/web" wokeAt={WOKE_AT} variant="badge" />);
    expect(screen.getByText("Woke")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});

describe("Woke across inbox components", () => {
  test("FilterSidebar shows Woke on a woken repo and dismisses without changing the filter", () => {
    const onReposChange = vi.fn();
    const onDismissWoke = vi.fn();
    renderWithQuery(
      <FilterSidebar
        types={[{ value: "all", label: "All", count: 3 }]}
        activeType={[]}
        repos={[
          {
            id: "acme--web",
            fullName: "acme/web",
            main: 2,
            quiet: 0,
            isSnoozed: false,
            isWoke: true,
            wokeAt: WOKE_AT,
            rhythm: "immediate",
          },
          {
            id: "acme--api",
            fullName: "acme/api",
            main: 1,
            quiet: 0,
            isSnoozed: false,
            isWoke: false,
            wokeAt: null,
            rhythm: "immediate",
          },
        ]}
        activeRepo={[]}
        onTypesChange={vi.fn()}
        onReposChange={onReposChange}
        onSnooze={vi.fn()}
        onDismissWoke={onDismissWoke}
      />
    );

    const dismiss = screen.getByRole("button", { name: "Dismiss Woke for acme/web" });
    fireEvent.click(dismiss);
    expect(onDismissWoke).toHaveBeenCalledWith("acme--web");
    expect(onReposChange).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Dismiss Woke for acme/api" })).not.toBeInTheDocument();
  });

  test("FilterSidebar repo menu and bulk menu offer Dismiss Woke for woken repos", async () => {
    const onDismissWoke = vi.fn();
    const onBulkDismissWoke = vi.fn();
    const repos = [
      {
        id: "acme--web",
        fullName: "acme/web",
        main: 2,
        quiet: 0,
        isSnoozed: false,
        isWoke: true,
        wokeAt: WOKE_AT,
        rhythm: "immediate",
      },
      {
        id: "acme--api",
        fullName: "acme/api",
        main: 1,
        quiet: 0,
        isSnoozed: false,
        isWoke: false,
        wokeAt: null,
        rhythm: "immediate",
      },
    ];

    const { rerender } = renderWithQuery(
      <FilterSidebar
        types={[{ value: "all", label: "All", count: 3 }]}
        activeType={[]}
        repos={repos}
        activeRepo={[]}
        onTypesChange={vi.fn()}
        onReposChange={vi.fn()}
        onSnooze={vi.fn()}
        onDismissWoke={onDismissWoke}
        onRhythm={vi.fn()}
        onMarkAllDone={vi.fn()}
        onMarkAllRead={vi.fn()}
        onBulkSnooze={vi.fn()}
        onBulkDismissWoke={onBulkDismissWoke}
        onBulkRhythm={vi.fn()}
        onBulkDone={vi.fn()}
        onBulkRead={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Actions for acme/web" }));
    const menu = await screen.findByRole("menu", { name: "Actions for acme/web" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: /^Snooze/ }));
    const sub = await screen.findByRole("menu", { name: "Snooze acme/web" });
    fireEvent.click(within(sub).getByRole("menuitem", { name: "Dismiss Woke" }));
    expect(onDismissWoke).toHaveBeenCalledWith("acme--web");

    rerender(
      <FilterSidebar
        types={[{ value: "all", label: "All", count: 3 }]}
        activeType={[]}
        repos={repos}
        activeRepo={["acme--web", "acme--api"]}
        onTypesChange={vi.fn()}
        onReposChange={vi.fn()}
        onSnooze={vi.fn()}
        onDismissWoke={onDismissWoke}
        onRhythm={vi.fn()}
        onMarkAllDone={vi.fn()}
        onMarkAllRead={vi.fn()}
        onBulkSnooze={vi.fn()}
        onBulkDismissWoke={onBulkDismissWoke}
        onBulkRhythm={vi.fn()}
        onBulkDone={vi.fn()}
        onBulkRead={vi.fn()}
      />
    );

    fireEvent.click(screen.getAllByRole("button", { name: "Actions for 2 repositories" })[0]!);
    const bulkMenu = await screen.findByRole("menu", { name: "Actions for 2 repositories" });
    fireEvent.click(within(bulkMenu).getByRole("menuitem", { name: "Dismiss Woke (1)" }));
    expect(onBulkDismissWoke).toHaveBeenCalledWith(["acme--web"]);
  });

  test("NotificationList shows Woke on woke items and dismisses without opening the drawer", () => {
    const onOpen = vi.fn();
    const onDismissWoke = vi.fn();
    const items: InboxItem[] = [
      {
        id: "n_woke",
        repositoryId: "acme--web",
        repositoryName: "acme/web",
        subject: "Woke PR review",
        subjectType: "PullRequest",
        reason: "review_requested",
        createdAt: NOW - 3600_000,
        isRead: 0,
        isDone: 0,
        sourceUrl: "https://example.com/acme/web/pull/1",
        due: true,
        dueLabel: null,
        isWoke: true,
        wokeAt: WOKE_AT,
      },
    ];

    renderWithQuery(
      <NotificationList
        items={items}
        selected={new Set()}
        showHints={false}
        onToggle={vi.fn()}
        onToggleAll={vi.fn()}
        onQuickSelect={vi.fn()}
        onMenuAction={vi.fn()}
        onOpen={onOpen}
        onDismissWoke={onDismissWoke}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Dismiss Woke for acme/web" }));
    expect(onDismissWoke).toHaveBeenCalledWith("acme--web");
    expect(onOpen).not.toHaveBeenCalled();
  });

  test("DigestSection renders a non-interactive Woke badge inside Collapsible and Dismiss Woke in its menu", async () => {
    const onDismissWoke = vi.fn();
    renderWithQuery(
      <DigestSection
        groups={[
          {
            repositoryId: "vendor--slow",
            repositoryName: "vendor/slow",
            rhythm: "weekly",
            nextDueAt: NOW + 86_400_000,
            nextDueLabel: "Tomorrow",
            pendingCount: 4,
            isSnoozed: false,
            isWoke: true,
            wokeAt: WOKE_AT,
          },
        ]}
        onSnooze={vi.fn()}
        onDismissWoke={onDismissWoke}
      />
    );

    expect(screen.getByText("Woke")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Dismiss Woke for vendor/slow" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Actions for vendor/slow" }));
    const menu = await screen.findByRole("menu", { name: "Actions for vendor/slow" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: /^Snooze/ }));
    const sub = await screen.findByRole("menu", { name: "Snooze vendor/slow" });
    fireEvent.click(within(sub).getByRole("menuitem", { name: "Dismiss Woke" }));
    expect(onDismissWoke).toHaveBeenCalledWith("vendor--slow");
  });

  test("RepoRow renders Woke badge and invokes onDismissWoke", () => {
    const onDismissWoke = vi.fn();
    const repo: RepoRowData = {
      id: "acme--web",
      fullName: "acme/web",
      ownership: "owned",
      rhythm: "immediate",
      nextDueLabel: "Immediate",
      pendingCount: 3,
      snoozedUntil: WOKE_AT,
      isSnoozed: false,
      snoozeLabel: "Not snoozed",
      isWoke: true,
      wokeAt: WOKE_AT,
      pinned: false,
    };

    renderWithQuery(
      <RepoRow
        repo={repo}
        presets={snoozePresets(NOW)}
        onRhythm={vi.fn()}
        onSnooze={vi.fn()}
        onDismissWoke={onDismissWoke}
        onPin={vi.fn()}
        busy={false}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Dismiss Woke for acme/web" }));
    expect(onDismissWoke).toHaveBeenCalledWith("acme--web");
  });
});

describe("InboxPage and ReposPage Woke dismissal", () => {
  test("InboxPage dismisses Woke optimistically and sends dismissWoke PATCH", async () => {
    let dismissed = false;
    const patchBodies: unknown[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/connection")) {
          return Promise.resolve(Response.json({ connected: true, lastSyncAt: NOW, pollIntervalSecs: 60 }));
        }
        if (url.includes("/api/repositories/acme--web") && init?.method === "PATCH") {
          patchBodies.push(JSON.parse(String(init.body)));
          dismissed = true;
          return Promise.resolve(
            Response.json({
              id: "acme--web",
              fullName: "acme/web",
              snoozedUntil: null,
              isSnoozed: false,
              isWoke: false,
              wokeAt: null,
            })
          );
        }
        if (url.includes("/api/notifications")) {
          return Promise.resolve(
            Response.json({
              now: NOW,
              lastSyncAt: NOW,
              stale: false,
              queueDepth: 0,
              totalCount: 1,
              hasMore: false,
              nextCursor: null,
              mainFlow: [
                {
                  id: "n_1",
                  repositoryId: "acme--web",
                  repositoryName: "acme/web",
                  subject: "Woke notification",
                  reason: "mention",
                  createdAt: NOW - 60_000,
                  isRead: 0,
                  isDone: 0,
                  sourceUrl: "https://example.com/acme/web/issues/1",
                  due: true,
                  dueLabel: null,
                  isWoke: !dismissed,
                  wokeAt: dismissed ? null : WOKE_AT,
                },
              ],
              collapsedSection: [],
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
                    snoozedUntil: dismissed ? null : WOKE_AT,
                    isSnoozed: false,
                    isWoke: !dismissed,
                    wokeAt: dismissed ? null : WOKE_AT,
                    rhythm: "immediate",
                  },
                ],
              },
            })
          );
        }
        return Promise.resolve(Response.json({}));
      })
    );

    renderWithQuery(<InboxPage />);
    await screen.findByText("Woke notification");

    const buttons = screen.getAllByRole("button", { name: "Dismiss Woke for acme/web" });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[0]!);

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Dismiss Woke for acme/web" })).not.toBeInTheDocument();
    });
    expect(patchBodies).toEqual([{ dismissWoke: true }]);
  });

  test("ReposPage dismisses Woke and restores on failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/repositories/acme--web") && init?.method === "PATCH") {
          return Promise.resolve(Response.json({ error: "boom" }, { status: 500 }));
        }
        return Promise.resolve(
          Response.json({
            now: NOW,
            repositories: [
              {
                id: "acme--web",
                fullName: "acme/web",
                ownership: "owned",
                rhythm: "immediate",
                nextDueLabel: "Immediate",
                pendingCount: 2,
                snoozedUntil: WOKE_AT,
                isSnoozed: false,
                snoozeLabel: "Not snoozed",
                isWoke: true,
                wokeAt: WOKE_AT,
                pinned: false,
              },
            ],
          })
        );
      })
    );

    renderWithQuery(<ReposPage />);
    const btn = await screen.findByRole("button", { name: "Dismiss Woke for acme/web" });
    fireEvent.click(btn);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Dismiss Woke failed. Previous setting restored."
    );
    expect(screen.getByRole("button", { name: "Dismiss Woke for acme/web" })).toBeInTheDocument();
  });

  test("InboxPage shows Woke inside the preview drawer and clears it on dismiss", async () => {
    let dismissed = false;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/connection")) {
          return Promise.resolve(Response.json({ connected: true, lastSyncAt: NOW, pollIntervalSecs: 60 }));
        }
        if (url.includes("/api/thread")) {
          return Promise.resolve(
            Response.json({
              title: "Woke notification",
              body: "Details",
              comments: [],
              checks: null,
            })
          );
        }
        if (url.includes("/api/repositories/acme--web") && init?.method === "PATCH") {
          dismissed = true;
          return Promise.resolve(
            Response.json({
              id: "acme--web",
              fullName: "acme/web",
              snoozedUntil: null,
              isSnoozed: false,
              isWoke: false,
              wokeAt: null,
            })
          );
        }
        if (url.includes("/api/notifications")) {
          return Promise.resolve(
            Response.json({
              now: NOW,
              lastSyncAt: NOW,
              stale: false,
              queueDepth: 0,
              totalCount: 1,
              hasMore: false,
              nextCursor: null,
              mainFlow: [
                {
                  id: "n_1",
                  repositoryId: "acme--web",
                  repositoryName: "acme/web",
                  subject: "Woke notification",
                  reason: "mention",
                  createdAt: NOW - 60_000,
                  isRead: 0,
                  isDone: 0,
                  sourceUrl: "https://example.com/acme/web/issues/1",
                  due: true,
                  dueLabel: null,
                  isWoke: !dismissed,
                  wokeAt: dismissed ? null : WOKE_AT,
                },
              ],
              collapsedSection: [],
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
                    snoozedUntil: dismissed ? null : WOKE_AT,
                    isSnoozed: false,
                    isWoke: !dismissed,
                    wokeAt: dismissed ? null : WOKE_AT,
                    rhythm: "immediate",
                  },
                ],
              },
            })
          );
        }
        return Promise.resolve(Response.json({}));
      })
    );

    renderWithQuery(<InboxPage />);
    fireEvent.click(await screen.findByText("Woke notification"));
    const drawer = await screen.findByRole("dialog");
    const drawerWoke = within(drawer).getByRole("button", { name: "Dismiss Woke for acme/web" });
    fireEvent.click(drawerWoke);

    await waitFor(() => {
      expect(
        within(drawer).queryByRole("button", { name: "Dismiss Woke for acme/web" })
      ).not.toBeInTheDocument();
    });
  });

  test("InboxPage bulk Dismiss Woke restores both repositories cleanly when all concurrent PATCH calls fail", async () => {
    let notifGets = 0;
    const patchResolvers: Record<string, () => void> = {};

    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/connection")) {
          return Promise.resolve(Response.json({ connected: true, lastSyncAt: NOW, pollIntervalSecs: 60 }));
        }
        if (url.includes("/api/repositories/acme--web") && init?.method === "PATCH") {
          return new Promise<Response>((resolve) => {
            patchResolvers["acme--web"] = () =>
              resolve(Response.json({ error: "boom web" }, { status: 500 }));
          });
        }
        if (url.includes("/api/repositories/acme--api") && init?.method === "PATCH") {
          return new Promise<Response>((resolve) => {
            patchResolvers["acme--api"] = () =>
              resolve(Response.json({ error: "boom api" }, { status: 500 }));
          });
        }
        if (url.includes("/api/notifications")) {
          notifGets += 1;
          return Promise.resolve(
            Response.json({
              now: NOW,
              lastSyncAt: NOW,
              stale: false,
              queueDepth: 0,
              totalCount: 2,
              hasMore: false,
              nextCursor: null,
              mainFlow: [
                {
                  id: "n_web",
                  repositoryId: "acme--web",
                  repositoryName: "acme/web",
                  subject: "Web notification",
                  reason: "mention",
                  createdAt: NOW - 60_000,
                  isRead: 0,
                  isDone: 0,
                  sourceUrl: "https://example.com/acme/web/issues/1",
                  due: true,
                  dueLabel: null,
                  isWoke: true,
                  wokeAt: WOKE_AT,
                },
                {
                  id: "n_api",
                  repositoryId: "acme--api",
                  repositoryName: "acme/api",
                  subject: "API notification",
                  reason: "mention",
                  createdAt: NOW - 120_000,
                  isRead: 0,
                  isDone: 0,
                  sourceUrl: "https://example.com/acme/api/issues/2",
                  due: true,
                  dueLabel: null,
                  isWoke: true,
                  wokeAt: WOKE_AT - 60_000,
                },
              ],
              collapsedSection: [],
              facets: {
                types: [{ value: "all", label: "All", count: 2 }],
                repos: [
                  {
                    id: "acme--web",
                    fullName: "acme/web",
                    main: 1,
                    quiet: 0,
                    pending: 1,
                    unread: 1,
                    snoozedUntil: WOKE_AT,
                    isSnoozed: false,
                    isWoke: true,
                    wokeAt: WOKE_AT,
                    rhythm: "immediate",
                  },
                  {
                    id: "acme--api",
                    fullName: "acme/api",
                    main: 1,
                    quiet: 0,
                    pending: 1,
                    unread: 1,
                    snoozedUntil: WOKE_AT - 60_000,
                    isSnoozed: false,
                    isWoke: true,
                    wokeAt: WOKE_AT - 60_000,
                    rhythm: "immediate",
                  },
                ],
              },
            })
          );
        }
        return Promise.resolve(Response.json({}));
      })
    );

    nav.params = new URLSearchParams("repo=acme--web,acme--api");
    renderWithQuery(<InboxPage />);
    await screen.findByText("Web notification");
    expect(screen.getAllByRole("button", { name: "Dismiss Woke for acme/web" })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "Dismiss Woke for acme/api" })).toHaveLength(2);
    const initialGets = notifGets;

    fireEvent.click(screen.getAllByRole("button", { name: "Actions for 2 repositories" })[0]!);
    const bulkMenu = await screen.findByRole("menu", { name: "Actions for 2 repositories" });
    fireEvent.click(within(bulkMenu).getByRole("menuitem", { name: "Dismiss Woke (2)" }));

    // Both optimistic clears land before either request fails.
    await waitFor(() => {
      expect(patchResolvers["acme--web"]).toBeDefined();
      expect(patchResolvers["acme--api"]).toBeDefined();
      expect(screen.queryByRole("button", { name: "Dismiss Woke for acme/web" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Dismiss Woke for acme/api" })).not.toBeInTheDocument();
    });

    // Fail web first, then api: neither rollback may wipe out the other's restored Woke state.
    act(() => {
      patchResolvers["acme--web"]!();
    });
    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: "Dismiss Woke for acme/web" })).toHaveLength(2);
    });
    expect(screen.queryByRole("button", { name: "Dismiss Woke for acme/api" })).not.toBeInTheDocument();

    act(() => {
      patchResolvers["acme--api"]!();
    });

    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: "Dismiss Woke for acme/web" })).toHaveLength(2);
      expect(screen.getAllByRole("button", { name: "Dismiss Woke for acme/api" })).toHaveLength(2);
    });
    expect(screen.getByText("Dismiss Woke failed. Previous state restored.")).toBeInTheDocument();
    // No refetch ran on total failure; both repos were restored purely from per-repo cache rollback.
    expect(notifGets).toBe(initialGets);
  });
});

describe("useSnoozeWakeTimer", () => {
  function Harness({
    nextWakeAt,
    serverNow,
    onWake,
  }: {
    nextWakeAt: number | null;
    serverNow?: number;
    onWake: () => void;
  }) {
    useSnoozeWakeTimer(nextWakeAt, serverNow, onWake);
    return null;
  }

  test("fires once when the snooze wake delay elapses, even when serverNow is pinned in the past", () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-09T12:00:00Z"));
    const onWake = vi.fn();
    const pinnedNow = Date.parse("2026-01-15T12:00:00Z");

    renderWithQuery(
      <Harness nextWakeAt={pinnedNow + 5_000} serverNow={pinnedNow} onWake={onWake} />
    );

    // Must not fire immediately despite pinnedNow being months behind wall clock.
    act(() => {
      vi.advanceTimersByTime(4_900);
    });
    expect(onWake).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(onWake).toHaveBeenCalledTimes(1);
  });

  test("fires on visibilitychange if the deadline passed while the tab slept", () => {
    vi.useFakeTimers();
    const start = Date.parse("2026-12-09T12:00:00Z");
    vi.setSystemTime(start);
    const onWake = vi.fn();

    renderWithQuery(<Harness nextWakeAt={start + 10_000} serverNow={start} onWake={onWake} />);

    // Simulate laptop sleep jumping the wall clock past the deadline without firing timers.
    vi.setSystemTime(start + 20_000);
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true,
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(onWake).toHaveBeenCalledTimes(1);
  });

  test("does nothing when no future snooze exists", () => {
    vi.useFakeTimers();
    const onWake = vi.fn();
    renderWithQuery(<Harness nextWakeAt={null} serverNow={NOW} onWake={onWake} />);
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(onWake).not.toHaveBeenCalled();
  });
});
