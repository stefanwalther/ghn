import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import EventQueuePage from "@/app/event-queue/page";
import { FEATURE_FLAGS_KEY } from "@/lib/feature-flags";
import { queryKeys } from "@/lib/query-keys";
import { createTestQueryClient } from "./support/render-with-query";

const NOW = Date.parse("2026-01-15T12:00:00Z");

type EventSourceListener = (event: MessageEvent | Event) => void;

class MockEventSource {
  static instances: MockEventSource[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;

  readonly url: string;
  readyState = MockEventSource.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  closed = false;
  private readonly listeners = new Map<string, Set<EventSourceListener>>();

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventSourceListener) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: EventSourceListener) {
    this.listeners.get(type)?.delete(listener);
  }

  emitSnapshot(payload: unknown) {
    this.readyState = MockEventSource.OPEN;
    const event = new MessageEvent("snapshot", {
      data: typeof payload === "string" ? payload : JSON.stringify(payload),
    });
    for (const listener of this.listeners.get("snapshot") ?? []) {
      listener(event);
    }
  }

  emitError() {
    const event = new Event("error");
    this.onerror?.(event);
    for (const listener of this.listeners.get("error") ?? []) {
      listener(event);
    }
  }

  close() {
    this.closed = true;
    this.readyState = MockEventSource.CLOSED;
  }
}

function installMockEventSource() {
  MockEventSource.instances = [];
  vi.stubGlobal("EventSource", MockEventSource);
}

function queuePayload() {
  return {
    items: [
      {
        id: 1,
        threadId: "thread-a",
        action: "read",
        attempts: 0,
        lastError: null,
        createdAt: NOW - 120_000,
      },
      {
        id: 2,
        threadId: "thread-b",
        action: "done",
        attempts: 3,
        lastError: "timeout",
        createdAt: NOW - 60_000,
      },
    ],
    health: { depth: 2, oldestAgeMs: 120_000, reasonBreakdown: { unknown: 1, timeout: 1 } },
    fetchedAt: NOW,
  };
}

function installQueueFetch(payload: unknown, ok = true) {
  const fetchMock = vi.fn(async () =>
    ok
      ? Response.json(payload)
      : Response.json({ error: "queue exploded" }, { status: 500 })
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function renderPage() {
  const client = createTestQueryClient();
  return render(
    <QueryClientProvider client={client}>
      <EventQueuePage />
    </QueryClientProvider>
  );
}

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

/** Drains Response.json microtasks plus TanStack Query's setTimeout(0) notify hops without advancing fake clock time. */
async function flushFakeTimers() {
  for (let i = 0; i < 4; i += 1) {
    await vi.advanceTimersByTimeAsync(1);
  }
}

function enableFlag() {
  localStorage.setItem(FEATURE_FLAGS_KEY, JSON.stringify({ eventQueue: true }));
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
  cleanup();
  vi.unstubAllGlobals();
});

describe("event queue page", () => {
  test("without the flag it explains how to enable the queue", async () => {
    installQueueFetch(queuePayload());

    renderPage();

    expect(await screen.findByRole("heading", { name: "Event queue" })).toBeInTheDocument();
    expect(screen.getByText(/hidden until you turn it on/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute("href", "/settings");
  });

  test("with the flag and an empty queue it reports the empty state", async () => {
    enableFlag();
    installQueueFetch({
      items: [],
      health: { depth: 0, oldestAgeMs: 0, reasonBreakdown: {} },
      fetchedAt: NOW,
    });

    renderPage();

    expect(await screen.findByText("Queue is empty.")).toBeInTheDocument();
    expect(screen.getByText("No failures recorded.")).toBeInTheDocument();
  });

  test("with the flag and pending rows it lists every retry with its state", async () => {
    enableFlag();
    installQueueFetch(queuePayload());

    renderPage();

    expect(await screen.findByText("thread-a")).toBeInTheDocument();
    expect(screen.getByText("thread-b")).toBeInTheDocument();
    // The error shows both in the failure mix and on the row itself.
    expect(screen.getAllByText("timeout")).toHaveLength(2);
    // Failure mix groups the null-error row under unknown.
    expect(screen.getByText("unknown")).toBeInTheDocument();
  });

  test("a failed load offers a retry that refetches", async () => {
    enableFlag();
    const fetchMock = installQueueFetch(null, false);

    renderPage();

    expect(await screen.findByText("Failed to load the event queue.")).toBeInTheDocument();
    const callsBefore = fetchMock.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Failed to load the event queue.");
    expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBefore);
  });

  test("receives live SSE snapshot updates without clicking refresh and ignores malformed frames", async () => {
    enableFlag();
    installMockEventSource();
    installQueueFetch({
      items: [],
      health: { depth: 0, oldestAgeMs: 0, reasonBreakdown: {} },
      fetchedAt: NOW,
    });

    renderPage();
    expect(await screen.findByText("Queue is empty.")).toBeInTheDocument();
    expect(MockEventSource.instances).toHaveLength(1);
    expect(MockEventSource.instances[0]?.url).toBe("/api/queue/stream");

    const es = MockEventSource.instances[0]!;

    // Live snapshot adds done, read, and unsubscribe rows without manual refresh.
    act(() => {
      es.emitSnapshot({
        items: [
          {
            id: 10,
            threadId: "thread-live-1",
            action: "done",
            attempts: 0,
            lastError: null,
            createdAt: NOW - 30_000,
          },
          {
            id: 11,
            threadId: "thread-live-2",
            action: "unsubscribe",
            attempts: 2,
            lastError: "rate_limited",
            createdAt: NOW - 15_000,
          },
        ],
        health: {
          depth: 2,
          oldestAgeMs: 30_000,
          reasonBreakdown: { unknown: 1, rate_limited: 1 },
        },
        fetchedAt: NOW + 1_000,
      });
    });

    expect(await screen.findByText("thread-live-1")).toBeInTheDocument();
    expect(screen.getByText("thread-live-2")).toBeInTheDocument();
    expect(screen.getByLabelText("2 pending")).toBeInTheDocument();
    expect(screen.getByText("30s old")).toBeInTheDocument();
    expect(screen.getAllByText("rate_limited")).toHaveLength(2);

    // Malformed SSE frames are ignored safely without clearing valid rows.
    act(() => {
      es.emitSnapshot("not-json");
      es.emitSnapshot({ wrong: true });
    });
    expect(screen.getByText("thread-live-1")).toBeInTheDocument();

    // Live snapshot draining to empty updates the view automatically.
    act(() => {
      es.emitSnapshot({
        items: [],
        health: { depth: 0, oldestAgeMs: 0, reasonBreakdown: {} },
        fetchedAt: NOW + 2_000,
      });
    });

    expect(await screen.findByText("Queue is empty.")).toBeInTheDocument();
    expect(screen.getByLabelText("0 pending")).toBeInTheDocument();
  });

  test("cancels a slow in-flight initial fetch when a newer live SSE snapshot arrives first", async () => {
    enableFlag();
    installMockEventSource();

    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        })
    );
    vi.stubGlobal("fetch", fetchMock);

    renderPage();
    await waitFor(() => {
      expect(MockEventSource.instances).toHaveLength(1);
    });

    const es = MockEventSource.instances[0]!;
    act(() => {
      es.emitSnapshot({
        items: [
          {
            id: 99,
            threadId: "thread-fresh-sse",
            action: "read",
            attempts: 0,
            lastError: null,
            createdAt: NOW,
          },
        ],
        health: { depth: 1, oldestAgeMs: 0, reasonBreakdown: { unknown: 1 } },
        fetchedAt: NOW + 5_000,
      });
    });

    expect(await screen.findByText("thread-fresh-sse")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh event queue" })).toBeEnabled();

    // Even if the slow initial GET resolves afterwards with older stale rows,
    // the SSE snapshot must not be overwritten.
    await act(async () => {
      resolveFetch(
        Response.json({
          items: [
            {
              id: 1,
              threadId: "thread-stale-http",
              action: "done",
              attempts: 0,
              lastError: null,
              createdAt: NOW - 60_000,
            },
          ],
          health: { depth: 1, oldestAgeMs: 60_000, reasonBreakdown: { unknown: 1 } },
          fetchedAt: NOW,
        })
      );
      await Promise.resolve();
    });

    expect(screen.getByText("thread-fresh-sse")).toBeInTheDocument();
    expect(screen.queryByText("thread-stale-http")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh event queue" })).toBeEnabled();
  });

  test("does not cancel an independent in-flight queue health query when an SSE snapshot arrives", async () => {
    enableFlag();
    installMockEventSource();
    installQueueFetch({
      items: [],
      health: { depth: 0, oldestAgeMs: 0, reasonBreakdown: {} },
      fetchedAt: NOW,
    });

    const client = createTestQueryClient();
    let resolveHealth!: (value: { depth: number; oldestAgeMs: number; fetchedAt: number }) => void;
    let healthAborted = false;
    const healthPromise = client.fetchQuery({
      queryKey: queryKeys.queueHealth(),
      queryFn: ({ signal }) =>
        new Promise<{ depth: number; oldestAgeMs: number; fetchedAt: number }>((resolve) => {
          signal.addEventListener("abort", () => {
            healthAborted = true;
          });
          resolveHealth = resolve;
        }),
    });

    render(
      <QueryClientProvider client={client}>
        <EventQueuePage />
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(MockEventSource.instances).toHaveLength(1);
    });

    act(() => {
      MockEventSource.instances[0]!.emitSnapshot({
        items: [],
        health: { depth: 0, oldestAgeMs: 0, reasonBreakdown: {} },
        fetchedAt: NOW + 1_000,
      });
    });

    expect(healthAborted).toBe(false);
    resolveHealth({ depth: 2, oldestAgeMs: 1_000, fetchedAt: NOW + 1_000 });
    await expect(healthPromise).resolves.toEqual({
      depth: 2,
      oldestAgeMs: 1_000,
      fetchedAt: NOW + 1_000,
    });
  });

  test("falls back to adaptive short polling on SSE drop, retries with bounded backoff, and recovers to live", async () => {
    vi.useFakeTimers();
    enableFlag();
    installMockEventSource();

    let pollCount = 0;
    const fetchMock = vi.fn(async () => {
      pollCount += 1;
      if (pollCount === 1) {
        return Response.json(queuePayload());
      }
      return Response.json({
        items: [
          {
            id: 50,
            threadId: `thread-polled-${pollCount}`,
            action: "done",
            attempts: 1,
            lastError: "network",
            createdAt: NOW - 10_000,
          },
        ],
        health: { depth: 1, oldestAgeMs: 10_000, reasonBreakdown: { network: 1 } },
        fetchedAt: NOW + pollCount * 1_000,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    renderPage();

    // Flush initial fetch microtasks.
    await act(async () => {
      await flushFakeTimers();
    });
    expect(screen.getByText("thread-a")).toBeInTheDocument();
    expect(screen.getByLabelText("Connecting to live updates")).toHaveTextContent("Connecting");

    // Initial SSE snapshot transitions badge to Live.
    const firstEs = MockEventSource.instances[0]!;
    act(() => {
      firstEs.emitSnapshot(queuePayload());
    });
    expect(screen.getByLabelText("Live updates connected")).toHaveTextContent("Live");

    // While Live, no periodic polling happens.
    const fetchesWhileLive = fetchMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(fetchMock.mock.calls.length).toBe(fetchesWhileLive);

    // SSE error closes the failed instance, flips to Polling, triggers an immediate refetch, and starts 2s active polling.
    await act(async () => {
      firstEs.emitError();
      await flushFakeTimers();
    });
    expect(firstEs.closed).toBe(true);
    expect(screen.getByLabelText("Fallback polling active")).toHaveTextContent("Polling");
    expect(fetchMock.mock.calls.length).toBe(fetchesWhileLive + 1);
    expect(screen.getByText("thread-polled-2")).toBeInTheDocument();

    // Advance 2s: both first reconnect (2_000 ms) and the next 2s active poll fire.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
      await flushFakeTimers();
    });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(fetchesWhileLive + 1);
    expect(screen.getByText("thread-polled-3")).toBeInTheDocument();
    expect(MockEventSource.instances).toHaveLength(2);

    // Second SSE attempt also fails -> next reconnect waits 4_000 ms.
    const secondEs = MockEventSource.instances[1]!;
    act(() => {
      secondEs.emitError();
    });
    expect(secondEs.closed).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_900);
    });
    expect(MockEventSource.instances).toHaveLength(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(MockEventSource.instances).toHaveLength(3);

    // Third SSE attempt fails -> capped at 5_000 ms.
    const thirdEs = MockEventSource.instances[2]!;
    act(() => {
      thirdEs.emitError();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_900);
    });
    expect(MockEventSource.instances).toHaveLength(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(MockEventSource.instances).toHaveLength(4);

    // Fourth SSE reconnect delivers a snapshot -> recovers to Live and stops polling.
    const fourthEs = MockEventSource.instances[3]!;
    act(() => {
      fourthEs.emitSnapshot({
        items: [],
        health: { depth: 0, oldestAgeMs: 0, reasonBreakdown: {} },
        fetchedAt: NOW + 30_000,
      });
    });
    expect(screen.getByLabelText("Live updates connected")).toHaveTextContent("Live");
    expect(screen.getByText("Queue is empty.")).toBeInTheDocument();

    const fetchesAfterRecovery = fetchMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(fetchMock.mock.calls.length).toBe(fetchesAfterRecovery);

    // Manual Refresh still triggers an immediate fetch in Live mode.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh event queue" }));
      await Promise.resolve();
    });
    expect(fetchMock.mock.calls.length).toBe(fetchesAfterRecovery + 1);
  });

  test("falls back immediately to adaptive idle polling when EventSource is unavailable", async () => {
    vi.useFakeTimers();
    enableFlag();
    vi.stubGlobal("EventSource", undefined);
    const fetchMock = installQueueFetch({
      items: [],
      health: { depth: 0, oldestAgeMs: 0, reasonBreakdown: {} },
      fetchedAt: NOW,
    });

    renderPage();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByText("Queue is empty.")).toBeInTheDocument();
    expect(screen.getByLabelText("Fallback polling active")).toHaveTextContent("Polling");

    const callsAfterMount = fetchMock.mock.calls.length;
    // Empty queue polls on the 15s idle cadence, not every 2s.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(fetchMock.mock.calls.length).toBe(callsAfterMount);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(fetchMock.mock.calls.length).toBe(callsAfterMount + 1);
  });

  test("stays completely dormant while the flag is off and cleans up immediately on unmount or flag disable", async () => {
    vi.useFakeTimers();
    installMockEventSource();
    const fetchMock = installQueueFetch(queuePayload());

    const view = renderPage();
    await act(async () => {
      await flushFakeTimers();
    });

    // Flag off: zero EventSource instances and zero /api/queue fetches.
    expect(MockEventSource.instances).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();

    // Enable flag out-of-band (e.g. another tab) -> connects immediately.
    act(() => {
      enableFlag();
      window.dispatchEvent(new CustomEvent(FEATURE_FLAGS_KEY));
    });
    await act(async () => {
      await flushFakeTimers();
    });
    expect(MockEventSource.instances).toHaveLength(1);
    const es1 = MockEventSource.instances[0]!;
    expect(es1.closed).toBe(false);

    // Disable flag out-of-band -> closes EventSource immediately and returns to notice.
    act(() => {
      localStorage.setItem(FEATURE_FLAGS_KEY, JSON.stringify({ eventQueue: false }));
      window.dispatchEvent(new CustomEvent(FEATURE_FLAGS_KEY));
    });
    expect(es1.closed).toBe(true);
    expect(screen.getByText(/hidden until you turn it on/)).toBeInTheDocument();

    // Re-enable, enter error/backoff state, then unmount -> cancels reconnect timer cleanly.
    act(() => {
      enableFlag();
      window.dispatchEvent(new CustomEvent(FEATURE_FLAGS_KEY));
    });
    expect(MockEventSource.instances).toHaveLength(2);
    const es2 = MockEventSource.instances[1]!;
    act(() => {
      es2.emitError();
    });
    view.unmount();

    const countBeforeWait = MockEventSource.instances.length;
    const fetchesBeforeWait = fetchMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(MockEventSource.instances).toHaveLength(countBeforeWait);
    expect(fetchMock.mock.calls.length).toBe(fetchesBeforeWait);
  });

  test("suspends SSE and polling while the tab is hidden and reconnects immediately when visible", async () => {
    vi.useFakeTimers();
    enableFlag();
    installMockEventSource();
    const fetchMock = installQueueFetch(queuePayload());

    renderPage();
    await act(async () => {
      await flushFakeTimers();
    });
    expect(MockEventSource.instances).toHaveLength(1);
    const es1 = MockEventSource.instances[0]!;
    act(() => {
      es1.emitSnapshot(queuePayload());
    });

    // Hide the tab -> closes SSE, schedules zero reconnects, and performs zero polling.
    const fetchesAtHide = fetchMock.mock.calls.length;
    act(() => {
      setVisibility("hidden");
    });
    expect(es1.closed).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(MockEventSource.instances).toHaveLength(1);
    expect(fetchMock.mock.calls.length).toBe(fetchesAtHide);

    // Return to visible -> immediately opens a fresh EventSource.
    act(() => {
      setVisibility("visible");
    });
    expect(MockEventSource.instances).toHaveLength(2);
    const es2 = MockEventSource.instances[1]!;
    expect(es2.closed).toBe(false);
    act(() => {
      es2.emitSnapshot({
        items: [],
        health: { depth: 0, oldestAgeMs: 0, reasonBreakdown: {} },
        fetchedAt: NOW + 40_000,
      });
    });
    expect(screen.getByText("Queue is empty.")).toBeInTheDocument();
  });

  test("suspends polling when hidden and immediately refetches on visible when EventSource is unavailable", async () => {
    vi.useFakeTimers();
    enableFlag();
    vi.stubGlobal("EventSource", undefined);
    const fetchMock = installQueueFetch(queuePayload());

    renderPage();
    await act(async () => {
      await flushFakeTimers();
    });
    expect(screen.getByText("thread-a")).toBeInTheDocument();

    const fetchesAtHide = fetchMock.mock.calls.length;
    act(() => {
      setVisibility("hidden");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(fetchMock.mock.calls.length).toBe(fetchesAtHide);

    // Becoming visible again triggers an immediate refresh.
    await act(async () => {
      setVisibility("visible");
      await flushFakeTimers();
    });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(fetchesAtHide);
  });

  test("immediately refetches when a live SSE stream drops on an empty queue without waiting 15s", async () => {
    vi.useFakeTimers();
    enableFlag();
    installMockEventSource();

    const emptySnapshot = {
      items: [],
      health: { depth: 0, oldestAgeMs: 0, reasonBreakdown: {} },
      fetchedAt: NOW,
    };
    let nextPayload: unknown = emptySnapshot;
    const fetchMock = vi.fn(async () => Response.json(nextPayload));
    vi.stubGlobal("fetch", fetchMock);

    renderPage();
    await act(async () => {
      await flushFakeTimers();
    });
    expect(screen.getByText("Queue is empty.")).toBeInTheDocument();

    const firstEs = MockEventSource.instances[0]!;
    act(() => {
      firstEs.emitSnapshot(emptySnapshot);
    });
    expect(screen.getByLabelText("Live updates connected")).toHaveTextContent("Live");

    // A row arrives right as SSE drops on an empty cached snapshot.
    nextPayload = {
      items: [
        {
          id: 77,
          threadId: "thread-dropped-empty",
          action: "done",
          attempts: 0,
          lastError: null,
          createdAt: NOW + 1_000,
        },
      ],
      health: { depth: 1, oldestAgeMs: 0, reasonBreakdown: { unknown: 1 } },
      fetchedAt: NOW + 1_000,
    };

    const fetchesBeforeDrop = fetchMock.mock.calls.length;
    await act(async () => {
      firstEs.emitError();
      await flushFakeTimers();
    });
    expect(screen.getByLabelText("Fallback polling active")).toHaveTextContent("Polling");
    expect(fetchMock.mock.calls.length).toBe(fetchesBeforeDrop + 1);
    expect(screen.getByText("thread-dropped-empty")).toBeInTheDocument();

    // Subsequent failed reconnects while already polling do not trigger extra immediate refetches.
    nextPayload = emptySnapshot;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
      await flushFakeTimers();
    });
    expect(MockEventSource.instances).toHaveLength(2);
    const fetchesBeforeSecondError = fetchMock.mock.calls.length;
    await act(async () => {
      MockEventSource.instances[1]!.emitError();
      await flushFakeTimers();
    });
    expect(fetchMock.mock.calls.length).toBe(fetchesBeforeSecondError);
  });

  test("immediately refetches on hidden-tab resume when SSE reconnect fails on an empty queue", async () => {
    vi.useFakeTimers();
    enableFlag();
    installMockEventSource();

    const emptySnapshot = {
      items: [],
      health: { depth: 0, oldestAgeMs: 0, reasonBreakdown: {} },
      fetchedAt: NOW,
    };
    let nextPayload: unknown = emptySnapshot;
    const fetchMock = vi.fn(async () => Response.json(nextPayload));
    vi.stubGlobal("fetch", fetchMock);

    renderPage();
    await act(async () => {
      await flushFakeTimers();
    });
    const firstEs = MockEventSource.instances[0]!;
    act(() => {
      firstEs.emitSnapshot(emptySnapshot);
    });

    // Hide tab, then queue a row while away.
    act(() => {
      setVisibility("hidden");
    });
    expect(firstEs.closed).toBe(true);

    nextPayload = {
      items: [
        {
          id: 88,
          threadId: "thread-resumed-fallback",
          action: "read",
          attempts: 1,
          lastError: "timeout",
          createdAt: NOW + 5_000,
        },
      ],
      health: { depth: 1, oldestAgeMs: 0, reasonBreakdown: { timeout: 1 } },
      fetchedAt: NOW + 5_000,
    };

    const fetchesBeforeResume = fetchMock.mock.calls.length;
    act(() => {
      setVisibility("visible");
    });
    expect(MockEventSource.instances).toHaveLength(2);

    // Reconnect fails immediately on tab return -> viewer still refetches without waiting 15s.
    await act(async () => {
      MockEventSource.instances[1]!.emitError();
      await flushFakeTimers();
    });
    expect(screen.getByLabelText("Fallback polling active")).toHaveTextContent("Polling");
    expect(fetchMock.mock.calls.length).toBe(fetchesBeforeResume + 1);
    expect(screen.getByText("thread-resumed-fallback")).toBeInTheDocument();
  });

  test("falls back to polling when an open SSE stream stays silent past the handshake timeout", async () => {
    vi.useFakeTimers();
    enableFlag();
    installMockEventSource();

    const emptySnapshot = {
      items: [],
      health: { depth: 0, oldestAgeMs: 0, reasonBreakdown: {} },
      fetchedAt: NOW,
    };
    let nextPayload: unknown = emptySnapshot;
    const fetchMock = vi.fn(async () => Response.json(nextPayload));
    vi.stubGlobal("fetch", fetchMock);

    renderPage();
    await act(async () => {
      await flushFakeTimers();
    });
    expect(screen.getByLabelText("Connecting to live updates")).toHaveTextContent("Connecting");
    expect(MockEventSource.instances).toHaveLength(1);
    const stalledEs = MockEventSource.instances[0]!;

    // Queue gains a row while the stream remains open without emitting any snapshot.
    nextPayload = {
      items: [
        {
          id: 91,
          threadId: "thread-silent-fallback",
          action: "done",
          attempts: 0,
          lastError: null,
          createdAt: NOW + 2_000,
        },
      ],
      health: { depth: 1, oldestAgeMs: 0, reasonBreakdown: { unknown: 1 } },
      fetchedAt: NOW + 2_000,
    };

    const fetchesBeforeTimeout = fetchMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
      await flushFakeTimers();
    });

    expect(stalledEs.closed).toBe(true);
    expect(screen.getByLabelText("Fallback polling active")).toHaveTextContent("Polling");
    expect(fetchMock.mock.calls.length).toBe(fetchesBeforeTimeout + 1);
    expect(screen.getByText("thread-silent-fallback")).toBeInTheDocument();
  });
});
