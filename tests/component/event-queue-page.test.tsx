import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import EventQueuePage from "@/app/event-queue/page";
import { FEATURE_FLAGS_KEY } from "@/lib/feature-flags";
import { createTestQueryClient } from "./support/render-with-query";

const NOW = Date.parse("2026-01-15T12:00:00Z");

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
  render(
    <QueryClientProvider client={client}>
      <EventQueuePage />
    </QueryClientProvider>
  );
}

function enableFlag() {
  localStorage.setItem(FEATURE_FLAGS_KEY, JSON.stringify({ eventQueue: true }));
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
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
});
