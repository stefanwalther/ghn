import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, screen } from "@testing-library/react";
import * as React from "react";
import { renderWithQuery } from "./support/render-with-query";
import { ItemDrawer } from "@/components/inbox/item-drawer";
import type { InboxItem } from "@/components/inbox/notification-list";
import { queryKeys } from "@/lib/query-keys";
import { THREAD_PREFETCH_DELAY_MS } from "@/lib/queries";
import { resetUIStore } from "@/lib/ui-store";

/**
 * While the preview drawer rests on an item, the items j and k step to are
 * prefetched, so stepping lands on a preview that is already loaded. The
 * prefetch waits 100 ms, so holding j does not fetch every item it passes,
 * and closing the drawer cancels it.
 */

function makeItem(id: string): InboxItem {
  return {
    id,
    repositoryId: "acme--web",
    repositoryName: "acme/web",
    subject: `Subject ${id}`,
    subjectType: "Issue",
    subjectState: "open",
    reason: "subscribed",
    prMerged: false,
    createdAt: Date.parse("2026-01-15T10:00:00Z"),
    isRead: 0,
    isDone: 0,
    sourceUrl: `https://github.com/acme/web/issues/${id}`,
    due: true,
    dueLabel: null,
  };
}

const ITEMS = ["a", "b", "c", "d", "e"].map(makeItem);

let requested: string[] = [];

function stubThreads() {
  requested = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const id = new URL(String(input), "http://localhost").searchParams.get("id") ?? "";
      requested.push(id);
      return Response.json({
        title: `Preview ${id}`,
        body: `Body of ${id}`,
        state: "open",
        authorLogin: "alice",
        htmlUrl: `https://github.com/acme/web/issues/${id}`,
        draft: false,
        merged: false,
        headSha: null,
        comments: [],
        checks: null,
      });
    })
  );
}

/** The drawer as the inbox renders it, open at one index of the list. */
function Drawer({ at }: { at: number | null }) {
  if (at === null) return null;
  const item = ITEMS[at]!;
  return (
    <ItemDrawer
      item={item}
      onClose={() => {}}
      onAction={() => {}}
      prevId={ITEMS[at - 1]?.id}
      nextId={ITEMS[at + 1]?.id}
    />
  );
}

/** Moves the fake clock and lets the answered fetches settle. */
async function wait(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetUIStore();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  stubThreads();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the drawer's neighbour prefetch", () => {
  test("the neighbours are fetched once the drawer has rested for 100 ms", async () => {
    const { client } = renderWithQuery(<Drawer at={1} />);
    await wait(0);
    expect(requested).toEqual(["b"]);

    await wait(THREAD_PREFETCH_DELAY_MS - 1);
    expect(requested).toEqual(["b"]);

    await wait(1);
    expect(requested.sort()).toEqual(["a", "b", "c"]);
    expect(client.getQueryData(queryKeys.thread("a"))).toMatchObject({ title: "Preview a" });
    expect(client.getQueryData(queryKeys.thread("c"))).toMatchObject({ title: "Preview c" });
  });

  test("stepping to a prefetched item shows it without asking again", async () => {
    const { rerender } = renderWithQuery(<Drawer at={1} />);
    await wait(THREAD_PREFETCH_DELAY_MS);
    expect(requested.filter((id) => id === "c")).toHaveLength(1);

    rerender(<Drawer at={2} />);
    await wait(0);
    expect(screen.getByText("Body of c")).toBeTruthy();
    expect(requested.filter((id) => id === "c")).toHaveLength(1);
  });

  test("stepping again inside the delay cancels the prefetch", async () => {
    const { rerender } = renderWithQuery(<Drawer at={1} />);
    await wait(50);
    rerender(<Drawer at={2} />);
    await wait(50);
    rerender(<Drawer at={3} />);
    await wait(50);
    // Only the items the drawer showed have been fetched.
    expect(requested).toEqual(["b", "c", "d"]);

    // Resting on d prefetches e; c is already loaded and still fresh.
    await wait(50);
    expect(requested).toEqual(["b", "c", "d", "e"]);
  });

  test("closing the drawer cancels the prefetch", async () => {
    const { rerender } = renderWithQuery(<Drawer at={1} />);
    await wait(50);
    rerender(<Drawer at={null} />);
    await wait(THREAD_PREFETCH_DELAY_MS * 3);
    expect(requested).toEqual(["b"]);
  });

  test("the first item prefetches only the next one", async () => {
    renderWithQuery(<Drawer at={0} />);
    await wait(THREAD_PREFETCH_DELAY_MS);
    expect(requested).toEqual(["a", "b"]);
  });

  test("a parent render with the same neighbours keeps the timer", async () => {
    const { rerender } = renderWithQuery(<Drawer at={1} />);
    await wait(60);
    rerender(<Drawer at={1} />);
    await wait(40);
    expect(requested.sort()).toEqual(["a", "b", "c"]);
  });
});
