import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import * as React from "react";
import { renderWithQuery } from "./support/render-with-query";
import { resetUIStore } from "@/lib/ui-store";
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

function installFetch(lastSyncAt: number) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    void init;
    const url = String(input);
    if (url.includes("/api/notifications")) {
      return Response.json({
        lastSyncAt,
        stale: false,
        mainFlow: [item],
        collapsedSection: [],
        facets: {
          types: [],
          repos: [{ id: "acme--web", fullName: "acme/web", main: 1, quiet: 0, isSnoozed: false }],
        },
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
    stale: false,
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
});
