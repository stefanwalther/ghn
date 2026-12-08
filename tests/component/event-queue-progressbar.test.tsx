import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import { EventQueueProgressbar } from "@/components/event-queue-progressbar";
import { FEATURE_FLAGS_KEY } from "@/lib/feature-flags";
import { resetUIStore } from "@/lib/ui-store";
import { renderWithQuery } from "./support/render-with-query";

function stubHealth(depths: number[]) {
  let i = 0;
  const fetchMock = vi.fn(async () => {
    const depth = depths[Math.min(i, depths.length - 1)] ?? 0;
    i += 1;
    return Response.json({ depth, oldestAgeMs: 0, fetchedAt: Date.now() });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function enableFlag() {
  localStorage.setItem(
    FEATURE_FLAGS_KEY,
    JSON.stringify({ eventQueueProgressbar: true })
  );
}

function bar(): HTMLElement | null {
  return screen.queryByRole("progressbar", { name: "Event queue progress" });
}

function fill(): HTMLElement | null {
  return document.querySelector(
    '[role="progressbar"] > div[aria-hidden="true"]'
  );
}

beforeEach(() => {
  localStorage.clear();
  resetUIStore();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("EventQueueProgressbar", () => {
  test("renders nothing while the flag is off, even with a pending queue", async () => {
    const fetchMock = stubHealth([3]);
    renderWithQuery(<EventQueueProgressbar />);

    await waitFor(() => {
      expect(fetchMock).not.toHaveBeenCalled();
    });
    expect(bar()).not.toBeInTheDocument();
  });

  test("renders nothing when the queue is empty", async () => {
    enableFlag();
    const fetchMock = stubHealth([0]);
    renderWithQuery(<EventQueueProgressbar />);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(bar()).not.toBeInTheDocument();
    });
  });

  test("a fresh backlog starts full and drains against its peak", async () => {
    enableFlag();
    // First poll sees 216 rows, the sync-settled refresh sees 56.
    stubHealth([216, 56]);
    renderWithQuery(<EventQueueProgressbar />);

    const progress = await screen.findByRole("progressbar", {
      name: "Event queue progress",
    });
    // Episode peak is 216, so the fresh backlog reads as full.
    expect(progress).toHaveAttribute("aria-valuemax", "216");
    expect(progress).toHaveAttribute("aria-valuenow", "216");
    expect(progress).toHaveAttribute(
      "aria-valuetext",
      "216 changes in the event queue"
    );
    expect(fill()?.style.width).toBe("100%");

    window.dispatchEvent(new CustomEvent("ghn:sync-settled"));

    await waitFor(() => {
      expect(progress).toHaveAttribute("aria-valuenow", "56");
    });
    // Still drains against the 216 peak instead of jumping scales.
    expect(progress).toHaveAttribute("aria-valuemax", "216");
    expect(fill()?.style.width).toBe(`${(56 / 216) * 100}%`);
  });

  test("uses the singular label for a single pending change", async () => {
    enableFlag();
    stubHealth([1]);
    const { container } = renderWithQuery(<EventQueueProgressbar />);

    const progress = await screen.findByRole("progressbar", {
      name: "Event queue progress",
    });
    expect(progress).toHaveAttribute(
      "aria-valuetext",
      "1 change in the event queue"
    );
    expect(progress).toHaveAttribute("aria-valuenow", "1");
    expect(fill()?.style.width).toBe("100%");
  });

  test("a backlog after an empty queue starts a fresh episode", async () => {
    enableFlag();
    // 100 rows, then empty, then 40 rows.
    stubHealth([100, 0, 40]);
    renderWithQuery(<EventQueueProgressbar />);

    const first = await screen.findByRole("progressbar", {
      name: "Event queue progress",
    });
    expect(first).toHaveAttribute("aria-valuemax", "100");
    expect(fill()?.style.width).toBe("100%");

    window.dispatchEvent(new CustomEvent("ghn:sync-settled"));
    await waitFor(() => {
      expect(bar()).not.toBeInTheDocument();
    });

    window.dispatchEvent(new CustomEvent("ghn:sync-settled"));
    const second = await screen.findByRole("progressbar", {
      name: "Event queue progress",
    });
    // Peak reset while empty: the new backlog is full at 40, not 40%.
    expect(second).toHaveAttribute("aria-valuemax", "40");
    expect(second).toHaveAttribute("aria-valuenow", "40");
    expect(fill()?.style.width).toBe("100%");
  });
});
