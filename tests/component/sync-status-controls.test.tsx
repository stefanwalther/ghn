import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as React from "react";
import { renderWithQuery } from "./support/render-with-query";
import { resetUIStore, useUIStore } from "@/lib/ui-store";
import { saveAutoSyncMode } from "@/lib/sync-settings";
import { applyBulkToCache, type NotificationsCache } from "@/lib/notifications-cache";
import { useSyncFlow } from "@/lib/queries";
import { queryKeys } from "@/lib/query-keys";
import type { InboxFilters } from "@/lib/view-state";
import type { InboxItem } from "@/components/inbox/notification-list";

/**
 * The inbox header shows "Synced 2 mins ago" and, inside the poll window, a
 * one-second countdown. That clock used to live at the root of the inbox, so
 * every tick re-rendered every row. These checks pin it to a leaf.
 */

// Every inbox render folds pending intents over the snapshot exactly once,
// which makes the call count a precise render counter for the inbox root.
const inboxRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/lib/inbox-state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/inbox-state")>();
  return {
    ...actual,
    applyPendingIntents: (...args: Parameters<typeof actual.applyPendingIntents>) => {
      inboxRenders.count += 1;
      return actual.applyPendingIntents(...args);
    },
  };
});

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/",
}));

import InboxPage from "@/app/page";
import { SyncStatusControls } from "@/components/inbox/sync-status-controls";

const NOW = Date.parse("2026-01-15T10:00:00Z");

const item: InboxItem = {
  id: "n_001",
  repositoryId: "acme--web",
  repositoryName: "acme/web",
  subject: "Fix flaky login redirect",
  subjectType: "PullRequest",
  subjectState: "open",
  reason: "mention",
  prMerged: false,
  createdAt: NOW - 3_600_000,
  isRead: 0,
  isDone: 0,
  sourceUrl: "https://github.com/acme/web/pull/1",
  due: true,
  dueLabel: null,
};

function installFetch(lastSyncAt: number, now?: number) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    void init;
    const url = String(input);
    if (url.includes("/api/notifications")) {
      return Response.json({
        ...(now !== undefined ? { now } : {}),
        lastSyncAt,
        stale: false,
        mainFlow: [item],
        collapsedSection: [],
        facets: {
          types: [],
          repos: [{ id: "acme--web", fullName: "acme/web", main: 1, quiet: 0, isSnoozed: false }],
        },
        totalCount: 1,
        hasMore: false,
        nextCursor: null,
      });
    }
    if (url.includes("/api/connection")) return Response.json({ connected: true });
    if (url.includes("/api/sync")) {
      return Response.json({ fresh: true, pollIntervalSecs: 60, lastSyncAt: Date.now() });
    }
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  inboxRenders.count = 0;
  resetUIStore();
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the inbox idle clock", () => {
  // Ten seconds after a sync the header counts down to the next allowed
  // sync. The countdown keeps moving while the inbox itself stays put.
  test("the countdown ticks without re-rendering the inbox", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(NOW + 10_000);
    installFetch(NOW);
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");
    expect(screen.getByText("· 50s")).toBeInTheDocument();

    const before = inboxRenders.count;
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });

    expect(screen.getByText("· 45s")).toBeInTheDocument();
    expect(inboxRenders.count - before).toBe(0);
  });

  // Outside the poll window nothing changes second to second, so an idle
  // inbox does no work at all.
  test("an idle inbox outside the poll window does not re-render", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(NOW + 5 * 60_000);
    installFetch(NOW);
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");
    expect(screen.getByText("Synced 5 mins ago")).toBeInTheDocument();

    const before = inboxRenders.count;
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(inboxRenders.count - before).toBe(0);
  });

  // Holding Shift arms a full sync inside the poll window. The modifier
  // state lives in the header, so pressing Shift leaves the rows alone.
  test("holding Shift arms a full sync without re-rendering the inbox", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(NOW + 10_000);
    const fetchMock = installFetch(NOW);
    renderWithQuery(<InboxPage />);
    await screen.findByText("Fix flaky login redirect");

    const refresh = screen.getByRole("button", { name: "Refresh inbox from GitHub" });
    expect(refresh).toBeDisabled();
    const before = inboxRenders.count;
    act(() => {
      fireEvent.keyDown(window, { key: "Shift", shiftKey: true });
    });
    expect(refresh).toBeEnabled();
    expect(inboxRenders.count - before).toBe(0);

    fireEvent.click(refresh, { shiftKey: true });
    await vi.waitFor(() => {
      const syncCalls = fetchMock.mock.calls.filter(([u]) => String(u) === "/api/sync");
      expect(syncCalls).toHaveLength(1);
      expect(syncCalls[0]?.[1]?.body).toBe(JSON.stringify({ full: true }));
    });

    act(() => {
      fireEvent.keyUp(window, { key: "Shift", shiftKey: false });
    });
    expect(refresh).toBeDisabled();
  });
});

describe("the sync status controls", () => {
  function Counted({ onCommit, ...props }: React.ComponentProps<typeof SyncStatusControls> & {
    onCommit: () => void;
  }) {
    return (
      <React.Profiler id="sync-status" onRender={onCommit}>
        <SyncStatusControls {...props} />
      </React.Profiler>
    );
  }

  const base = {
    pollSecs: 60,
    syncing: false,
    refreshing: false,
    onRefresh: () => {},
  };

  // Inside the poll window the controls tick once a second and re-enable
  // the button the moment the window closes.
  test("the countdown ticks every second inside the poll window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW + 57_000);
    let commits = 0;
    render(<Counted {...base} lastSyncAt={NOW} onCommit={() => (commits += 1)} />);
    expect(screen.getByText("· 3s")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh inbox from GitHub" })).toBeDisabled();
    commits = 0;

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(screen.getByText("· 2s")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(screen.getByText("· 1s")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(screen.queryByText(/· \d+s/)).toBeNull();
    expect(screen.getByRole("button", { name: "Refresh inbox from GitHub" })).toBeEnabled();
    // One commit per second, and none in between.
    expect(commits).toBe(3);
  });

  // Outside the poll window the relative label only needs a slow cadence.
  test("outside the poll window the label refreshes every 30 seconds", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW + 5 * 60_000 + 40_000);
    let commits = 0;
    render(<Counted {...base} lastSyncAt={NOW} onCommit={() => (commits += 1)} />);
    expect(screen.getByText("Synced 5 mins ago")).toBeInTheDocument();
    commits = 0;

    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(commits).toBe(0);

    act(() => {
      vi.advanceTimersByTime(25_000);
    });
    expect(screen.getByText("Synced 6 mins ago")).toBeInTheDocument();
    expect(commits).toBe(1);
  });

  // A new sync moves the window forward right away, without waiting for
  // the slow cadence to notice.
  test("a fresh sync restarts the countdown immediately", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW + 5 * 60_000);
    const { rerender } = render(<SyncStatusControls {...base} lastSyncAt={NOW} />);
    expect(screen.queryByText(/· \d+s/)).toBeNull();

    rerender(<SyncStatusControls {...base} lastSyncAt={NOW + 5 * 60_000} />);
    expect(screen.getByText("· 60s")).toBeInTheDocument();
  });

  test("shows Syncing… while in flight and Sync when never synced", () => {
    const { rerender } = render(<SyncStatusControls {...base} lastSyncAt={null} />);
    expect(screen.getByRole("button", { name: "Refresh inbox from GitHub" })).toHaveTextContent("Sync");

    rerender(<SyncStatusControls {...base} lastSyncAt={NOW} syncing />);
    expect(screen.getByRole("button", { name: "Refresh inbox from GitHub" })).toHaveTextContent("Syncing…");
  });

  test("auto-syncs on open and tab return when overdue, and respects manual mode", () => {
    vi.useFakeTimers();
    const current = NOW + 10 * 60_000;
    vi.setSystemTime(current);
    const onRefresh = vi.fn();

    render(
      <SyncStatusControls
        {...base}
        lastSyncAt={NOW}
        serverNow={current}
        fetchedAt={current}
        connected
        onRefresh={onRefresh}
      />
    );
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onRefresh).toHaveBeenCalledWith({ auto: true });

    // Switching to manual mode suppresses focus auto-syncs.
    onRefresh.mockClear();
    act(() => {
      saveAutoSyncMode("manual");
    });
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(onRefresh).not.toHaveBeenCalled();
  });

  test("auto-syncs on a timer in 5m mode without skipping cycles after latency and backs off on failure", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    saveAutoSyncMode("5m");
    const onRefresh = vi.fn();

    const { rerender } = render(
      <SyncStatusControls
        {...base}
        lastSyncAt={NOW}
        serverNow={NOW}
        fetchedAt={NOW}
        connected
        onRefresh={onRefresh}
      />
    );
    // Fresh at mount: no immediate sync.
    expect(onRefresh).not.toHaveBeenCalled();

    // After 5 minutes on a visible tab, the scheduled timer fires once.
    act(() => {
      vi.advanceTimersByTime(5 * 60_000);
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onRefresh).toHaveBeenCalledWith({ auto: true });

    // Simulate a sync that took 400ms and landed with a fresh server timestamp.
    onRefresh.mockClear();
    const afterSync = NOW + 5 * 60_000 + 400;
    vi.setSystemTime(afterSync);
    rerender(
      <SyncStatusControls
        {...base}
        lastSyncAt={NOW + 5 * 60_000 + 200}
        serverNow={afterSync}
        fetchedAt={afterSync}
        connected
        onRefresh={onRefresh}
      />
    );
    // 5 minutes after the new lastSyncAt, the second cycle still fires on time.
    act(() => {
      vi.advanceTimersByTime(5 * 60_000 - 200);
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // Record a manual failure; focusing inside the 5-minute backoff does not retry automatically.
    onRefresh.mockClear();
    act(() => {
      const runId = useUIStore.getState().beginSync("refresh");
      useUIStore.getState().finishSync(runId, {
        mode: "refresh",
        ok: false,
        error: "network",
      });
    });
    act(() => {
      vi.advanceTimersByTime(60_000);
      window.dispatchEvent(new Event("focus"));
    });
    expect(onRefresh).not.toHaveBeenCalled();
  });

  test("does not repeat automatic sync while the notifications snapshot has not refreshed yet", () => {
    vi.useFakeTimers();
    const current = NOW + 10 * 60_000;
    vi.setSystemTime(current);
    const onRefresh = vi.fn();

    const { rerender } = render(
      <SyncStatusControls
        {...base}
        lastSyncAt={NOW}
        serverNow={current}
        fetchedAt={current}
        connected
        onRefresh={onRefresh}
      />
    );
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // Sync starts, then settles before GET /api/notifications returns updated timestamps.
    onRefresh.mockClear();
    let runId = 0;
    act(() => {
      runId = useUIStore.getState().beginSync("refresh");
    });
    rerender(
      <SyncStatusControls
        {...base}
        lastSyncAt={NOW}
        serverNow={current}
        fetchedAt={current}
        connected
        syncing
        onRefresh={onRefresh}
      />
    );

    vi.setSystemTime(current + 200);
    act(() => {
      useUIStore.getState().finishSync(runId, {
        mode: "refresh",
        ok: true,
        error: null,
        silent: true,
      });
    });
    rerender(
      <SyncStatusControls
        {...base}
        lastSyncAt={NOW}
        serverNow={current}
        fetchedAt={current}
        connected
        syncing={false}
        onRefresh={onRefresh}
      />
    );
    expect(onRefresh).not.toHaveBeenCalled();

    // Focusing while the refetch is still pending or failed does not loop either.
    act(() => {
      vi.advanceTimersByTime(60_000);
      window.dispatchEvent(new Event("focus"));
    });
    expect(onRefresh).not.toHaveBeenCalled();
  });

  test("uses the server clock rather than a skewed browser clock for aged styling", () => {
    vi.useFakeTimers();
    // Browser clock is 1 hour ahead, while server says the sync happened 1 minute ago.
    const skewedAhead = NOW + 60 * 60_000;
    vi.setSystemTime(skewedAhead);
    const { rerender } = render(
      <SyncStatusControls
        {...base}
        lastSyncAt={NOW}
        serverNow={NOW + 60_000}
        fetchedAt={skewedAhead}
      />
    );
    const button = screen.getByRole("button", { name: "Refresh inbox from GitHub" });
    expect(button.className).toContain("text-muted-foreground");
    expect(button.className).not.toContain("border-border/80");

    // Browser clock is 1 hour behind, while server says the sync is 45 minutes old.
    const skewedBehind = NOW - 60 * 60_000;
    vi.setSystemTime(skewedBehind);
    rerender(
      <SyncStatusControls
        {...base}
        lastSyncAt={NOW}
        serverNow={NOW + 45 * 60_000}
        fetchedAt={skewedBehind}
      />
    );
    expect(button.className).toContain("border-border/80");
    expect(button.className).toContain("text-foreground");
  });

  test("omits the fixed-width countdown slot outside the poll window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW + 5 * 60_000);
    const { container } = render(<SyncStatusControls {...base} lastSyncAt={NOW} />);
    expect(container.querySelector(".min-w-\\[5ch\\]")).toBeNull();

    vi.setSystemTime(NOW + 10_000);
    const { container: inWindow } = render(<SyncStatusControls {...base} lastSyncAt={NOW} />);
    expect(inWindow.querySelector(".min-w-\\[5ch\\]")).toHaveTextContent("· 50s");
  });

  test("useSyncFlow keeps fetchedAt paired with serverNow across optimistic cache updates", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(NOW);
    installFetch(NOW - 60_000, NOW);

    const filters: InboxFilters = { repos: [], states: ["unread"], types: [], ages: [] };
    let observed: { serverNow: number | null; fetchedAt: number | null } = {
      serverNow: null,
      fetchedAt: null,
    };

    function Probe() {
      const flow = useSyncFlow(filters);
      observed = { serverNow: flow.serverNow, fetchedAt: flow.fetchedAt };
      return null;
    }

    const { client } = renderWithQuery(<Probe />);
    await waitFor(() => {
      expect(observed.serverNow).toBe(NOW);
      expect(observed.fetchedAt).toBe(NOW);
    });

    // Simulate an optimistic triage cache write 4m59s later without a fresh server response.
    const triageAt = NOW + 4 * 60_000 + 59_000;
    vi.setSystemTime(triageAt);
    const key = queryKeys.notifications(filters);
    act(() => {
      const prev = client.getQueryData<NotificationsCache>(key);
      expect(prev).toBeDefined();
      client.setQueryData<NotificationsCache>(
        key,
        applyBulkToCache(prev!, filters, [item.id], "done")
      );
    });

    // React Query's dataUpdatedAt moved to triageAt, but fetchedAt stays paired with serverNow.
    expect(client.getQueryState(key)?.dataUpdatedAt).toBe(triageAt);
    expect(observed.serverNow).toBe(NOW);
    expect(observed.fetchedAt).toBe(NOW);
  });
});
