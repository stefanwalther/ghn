import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithQuery } from "./support/render-with-query";
import { simulateWindowScroll } from "./support/simulate-window-scroll";
import { resetUIStore } from "@/lib/ui-store";
import { setInboxUrlWriter } from "@/lib/url-sync";
import { queryKeys } from "@/lib/query-keys";
import type { InboxItem } from "@/components/inbox/notification-list";
import type { NotificationPages } from "@/lib/notifications-cache";
import type { NotificationsResponse } from "@/lib/queries";

/**
 * A long inbox loads in pages.
 *
 * The first page arrives with the facets and the total of the whole inbox.
 * The next page loads once the reader scrolls or steps within 30 rows of
 * the end of what is loaded, without moving the focus. Until then the
 * toolbar says how many rows are loaded out of how many, and `a` and the
 * quick selects act on the loaded rows.
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/",
}));

import InboxPage from "@/app/page";

const ROW = 68;
const FIRST_PAGE = 80;
const TOTAL = 150;

function makeItem(i: number): InboxItem {
  return {
    id: `n_${String(i).padStart(3, "0")}`,
    repositoryId: "acme--web",
    repositoryName: "acme/web",
    subject: `Item ${i}`,
    subjectType: "Issue",
    subjectState: "open",
    // Every tenth row is a release, on both pages.
    reason: i % 10 === 0 ? "release" : "mention",
    prMerged: false,
    createdAt: Date.parse("2026-01-15T10:00:00Z") - i * 60_000,
    isRead: 0,
    isDone: 0,
    sourceUrl: `https://github.com/acme/web/issues/${i}`,
    due: true,
    dueLabel: null,
  };
}

const ALL = Array.from({ length: TOTAL }, (_, i) => makeItem(i));

function pagePayload(items: InboxItem[], next: string | null): NotificationsResponse {
  return {
    mainFlow: items,
    collapsedSection: [],
    facets: {
      types: [{ value: "all", label: "All", count: TOTAL }],
      repos: [
        {
          id: "acme--web",
          fullName: "acme/web",
          main: TOTAL,
          quiet: 0,
          resolved: 15,
          isSnoozed: false,
        },
      ],
    },
    resolvedSummary: { release: 15, merged: 0, closed: 0, total: 15 },
    lastSyncAt: null,
    stale: false,
    queueDepth: 0,
    totalCount: TOTAL,
    hasMore: next !== null,
    nextCursor: next,
  };
}

let fetchMock: ReturnType<typeof vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>>;
let bulkGate: Promise<Response> | null = null;

function notificationReads(): string[] {
  return fetchMock.mock.calls
    .map(([input]) => String(input))
    .filter((url) => url.startsWith("/api/notifications") && !url.includes("/bulk"));
}

beforeEach(() => {
  resetUIStore();
  localStorage.clear();
  sessionStorage.clear();
  setInboxUrlWriter(() => {});
  bulkGate = null;
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/notifications/bulk")) {
      return bulkGate ?? Response.json({ updated: 1, action: "done", remote: "background", queued: 1 });
    }
    if (url === "/api/notifications?bucket=actionable") {
      return Response.json(pagePayload(ALL.slice(0, FIRST_PAGE), "page-2"));
    }
    if (url === "/api/notifications?bucket=actionable&cursor=page-2") {
      return Response.json(pagePayload(ALL.slice(FIRST_PAGE), null));
    }
    if (url.startsWith("/api/notifications")) {
      return Response.json(pagePayload([], null));
    }
    if (url.startsWith("/api/connection")) return Response.json({ connected: true });
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);
  simulateWindowScroll();
});

afterEach(() => {
  cleanup();
  setInboxUrlWriter(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function pressJ(times: number) {
  for (let i = 0; i < times; i += 1) fireEvent.keyDown(window, { key: "j" });
}

async function loadSecondPage() {
  pressJ(FIRST_PAGE - 30 + 1);
  await screen.findByText(`${TOTAL} items`);
}

describe("a paged inbox", () => {
  test("the toolbar shows the loaded rows against the total while more wait", async () => {
    renderWithQuery(<InboxPage />);
    await screen.findByText("Item 0");
    expect(screen.getByText(`Showing ${FIRST_PAGE} of ${TOTAL} items`)).toBeInTheDocument();
    // The window shows the top of the list, far from the end of page one.
    expect(notificationReads()).toEqual(["/api/notifications?bucket=actionable"]);
  });

  test("scrolling within 30 rows of the end loads the next page", async () => {
    renderWithQuery(<InboxPage />);
    await screen.findByText("Item 0");
    act(() => window.scrollTo({ top: ROW * 40 }));
    await screen.findByText(`${TOTAL} items`);
    expect(notificationReads()).toEqual([
      "/api/notifications?bucket=actionable",
      "/api/notifications?bucket=actionable&cursor=page-2",
    ]);
  });

  test("stepping with j near the end loads the next page and keeps the focus", async () => {
    renderWithQuery(<InboxPage />);
    await screen.findByText("Item 0");
    // The first j lands on row 0, so this reaches row 50: 30 rows from the end.
    pressJ(FIRST_PAGE - 30 + 1);
    await screen.findByText(`${TOTAL} items`);
    expect(notificationReads()).toEqual([
      "/api/notifications?bucket=actionable",
      "/api/notifications?bucket=actionable&cursor=page-2",
    ]);
    const focusedId = `notification-${makeItem(FIRST_PAGE - 30).id}`;
    await waitFor(() => expect(document.activeElement?.id).toBe(focusedId));

    // The loaded rows reach past the old end of the list.
    pressJ(TOTAL);
    await waitFor(() =>
      expect(document.activeElement?.id).toBe(`notification-${makeItem(TOTAL - 1).id}`)
    );
  });

  test("a selects the loaded rows only", async () => {
    renderWithQuery(<InboxPage />);
    await screen.findByText("Item 0");
    fireEvent.keyDown(window, { key: "a" });
    expect(await screen.findByText(`${FIRST_PAGE} selected`)).toBeInTheDocument();
  });

  test("the resolved tray reflects the full-backlog summary across pages", async () => {
    renderWithQuery(<InboxPage />);
    await screen.findByText("Item 0");
    expect(screen.getByRole("button", { name: "Clear 15" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Releases (15)" })).toBeInTheDocument();
  });

  test("an optimistic done reaches the loaded pages and the palette's page", async () => {
    let releaseBulk: (value: Response) => void = () => {};
    bulkGate = new Promise((resolve) => {
      releaseBulk = resolve;
    });
    const { client } = renderWithQuery(<InboxPage />);
    const paletteKey = queryKeys.notifications(
      { repos: [], states: ["unread", "done"], types: [], ages: [] },
      400
    );
    client.setQueryData(paletteKey, pagePayload(ALL, null));
    await screen.findByText("Item 0");
    await loadSecondPage();

    // Step onto a row of the second page and mark it done.
    const target = makeItem(FIRST_PAGE + 5);
    pressJ(FIRST_PAGE + 5 - (FIRST_PAGE - 30 + 1) + 1);
    await waitFor(() => expect(document.activeElement?.id).toBe(`notification-${target.id}`));
    fireEvent.keyDown(window, { key: "d" });

    await screen.findByText(`${TOTAL - 1} items`);
    const inbox = client.getQueryData<NotificationPages>(
      queryKeys.notifications(
        { repos: [], states: ["unread"], types: [], ages: [] },
        null,
        "actionable"
      )
    );
    expect(inbox?.pages).toHaveLength(2);
    expect(inbox?.pages[1]?.mainFlow.some((i) => i.id === target.id)).toBe(false);
    for (const p of inbox?.pages ?? []) expect(p.totalCount).toBe(TOTAL - 1);
    // The palette lists every state, so the row stays there, marked done.
    const palette = client.getQueryData<NotificationsResponse>(paletteKey);
    expect(palette?.mainFlow.find((i) => i.id === target.id)?.isDone).toBe(1);

    await act(async () => {
      releaseBulk(Response.json({ updated: 1, action: "done", remote: "background", queued: 1 }));
    });
  });
});
