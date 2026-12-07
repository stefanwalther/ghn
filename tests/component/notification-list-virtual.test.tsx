import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ComponentProps } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { renderWithQuery } from "./support/render-with-query";
import { simulateWindowScroll } from "./support/simulate-window-scroll";
import { resetUIStore, useUIStore } from "@/lib/ui-store";
import { setInboxUrlWriter } from "@/lib/url-sync";
import { saveLastOpened } from "@/lib/view-state";
import { NotificationList, type InboxItem } from "@/components/inbox/notification-list";

/**
 * A long inbox renders only the rows near the window, and every row shares
 * one actions menu instead of mounting a menu of its own.
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/",
}));

import InboxPage from "@/app/page";

function makeItems(count: number): InboxItem[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `n_${String(i).padStart(3, "0")}`,
    repositoryId: "acme--web",
    repositoryName: "acme/web",
    subject: `Item ${i}`,
    subjectType: "PullRequest",
    subjectState: "open",
    reason: "mention",
    prMerged: false,
    createdAt: Date.parse("2026-01-15T10:00:00Z") - i * 60_000,
    isRead: 0,
    isDone: 0,
    sourceUrl: `https://github.com/acme/web/pull/${i}`,
    due: true,
    dueLabel: null,
  }));
}

function renderList(overrides: Partial<ComponentProps<typeof NotificationList>> = {}) {
  const props = {
    items: makeItems(3),
    selected: new Set<string>(),
    showHints: false,
    onToggle: vi.fn(),
    onToggleAll: vi.fn(),
    onQuickSelect: vi.fn(),
    onMenuAction: vi.fn(),
    onOpen: vi.fn(),
    ...overrides,
  };
  const view = render(<NotificationList {...props} />);
  return { props, view };
}

function renderedRows() {
  return document.querySelectorAll('li[id^="notification-"]').length;
}

beforeEach(() => {
  resetUIStore();
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a long notification list", () => {
  test("500 items render a window of rows, not all of them", () => {
    renderList({ items: makeItems(500) });
    const rows = renderedRows();
    expect(rows).toBeGreaterThan(5);
    expect(rows).toBeLessThan(60);
    expect(screen.getByRole("checkbox", { name: "Select Item 0" })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: "Select Item 499" })).not.toBeInTheDocument();
  });

  test("50 items still render every row", () => {
    renderList({ items: makeItems(50) });
    expect(renderedRows()).toBe(50);
  });
});

describe("the shared actions menu", () => {
  test("only one menu is open at a time across rows", () => {
    renderList();

    fireEvent.click(screen.getByRole("button", { name: "Actions for Item 0" }));
    expect(screen.getByRole("menu", { name: "Actions for Item 0" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Actions for Item 0" })).toHaveAttribute(
      "aria-expanded",
      "true"
    );

    fireEvent.click(screen.getByRole("button", { name: "Actions for Item 1" }));
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(screen.getByRole("menu", { name: "Actions for Item 1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Actions for Item 0" })).toHaveAttribute(
      "aria-expanded",
      "false"
    );
  });

  test("clicking the open row's trigger again closes the menu", () => {
    renderList();
    const trigger = screen.getByRole("button", { name: "Actions for Item 0" });

    fireEvent.click(trigger);
    fireEvent.click(trigger);

    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  test("a right-click opens the menu at the cursor", () => {
    renderList();
    const row = document.getElementById("notification-n_001")!;

    fireEvent.contextMenu(row, { clientX: 120, clientY: 140 });

    const menu = screen.getByRole("menu", { name: "Actions for Item 1" });
    expect(menu.style.left).toBe("120px");
    expect(menu.style.top).toBe("140px");
  });

  test("Shift+F10 opens the menu and Escape returns focus to the row's trigger", () => {
    renderList();
    const row = document.getElementById("notification-n_002")!;

    fireEvent.keyDown(row, { key: "F10", shiftKey: true });
    const menu = screen.getByRole("menu", { name: "Actions for Item 2" });
    expect(within(menu).getAllByRole("menuitem")[0]).toHaveFocus();

    fireEvent.keyDown(document, { key: "Escape" });

    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Actions for Item 2" })).toHaveFocus();
  });

  test("the m key's menu request opens the menu for its row", () => {
    renderList();

    act(() => {
      useUIStore.getState().requestMenu("n_002");
    });

    expect(screen.getByRole("menu", { name: "Actions for Item 2" })).toBeInTheDocument();
  });

  test("a menu request made before the list mounted does not replay", () => {
    useUIStore.getState().requestMenu("n_001");
    renderList();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  test("arrow keys and j/k move through the shared menu", () => {
    renderList();
    fireEvent.click(screen.getByRole("button", { name: "Actions for Item 1" }));
    const entries = within(screen.getByRole("menu")).getAllByRole("menuitem");

    fireEvent.keyDown(entries[0]!, { key: "ArrowDown" });
    expect(entries[1]).toHaveFocus();
    fireEvent.keyDown(entries[1]!, { key: "j" });
    expect(entries[2]).toHaveFocus();
    fireEvent.keyDown(entries[2]!, { key: "k" });
    expect(entries[1]).toHaveFocus();
  });

  test("a chosen action is reported for the menu's row", () => {
    const { props } = renderList();
    fireEvent.click(screen.getByRole("button", { name: "Actions for Item 2" }));

    fireEvent.click(screen.getByRole("menuitem", { name: /Copy link/ }));

    expect(props.onMenuAction).toHaveBeenCalledWith(
      expect.objectContaining({ id: "n_002" }),
      "copy"
    );
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Actions for Item 2" })).toHaveFocus();
  });

  test("the open menu follows its item's latest state", () => {
    const items = makeItems(3);
    const { props, view } = renderList({ items });
    fireEvent.click(screen.getByRole("button", { name: "Actions for Item 1" }));
    expect(screen.getByRole("menuitem", { name: /Mark as read/ })).toBeInTheDocument();

    const next = items.map((i) => (i.id === "n_001" ? { ...i, isRead: 1 } : i));
    view.rerender(<NotificationList {...props} items={next} />);

    expect(screen.getByRole("menuitem", { name: /Mark as unread/ })).toBeInTheDocument();
  });

  test("the menu closes when its item leaves the list", () => {
    const items = makeItems(3);
    const { props, view } = renderList({ items });
    fireEvent.click(screen.getByRole("button", { name: "Actions for Item 1" }));

    view.rerender(<NotificationList {...props} items={items.filter((i) => i.id !== "n_001")} />);

    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});

describe("keyboard stepping through a long inbox", () => {
  const items = makeItems(500);
  const payload = {
    lastSyncAt: null,
    stale: false,
    mainFlow: items,
    collapsedSection: [],
    facets: {
      types: [],
      repos: [{ id: "acme--web", fullName: "acme/web", main: 500, quiet: 0, isSnoozed: false }],
    },
  };

  beforeEach(() => {
    setInboxUrlWriter(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/notifications/bulk")) {
          return Response.json({ updated: 1, action: "done" });
        }
        if (url.includes("/api/notifications")) return Response.json(payload);
        if (url.includes("/api/connection")) return Response.json({ connected: true });
        if (url.includes("/api/thread")) {
          return Response.json({ content: null, comments: [], checks: null, runs: [] });
        }
        return Response.json({});
      })
    );
    simulateWindowScroll();
  });

  afterEach(() => {
    setInboxUrlWriter(null);
  });

  test("j walks past the rendered rows and keeps focus on the new row", async () => {
    renderWithQuery(<InboxPage />);
    await screen.findByText("Item 0");
    expect(document.getElementById("notification-n_060")).toBeNull();

    for (let i = 0; i < 61; i += 1) fireEvent.keyDown(window, { key: "j" });

    await waitFor(() => {
      expect(document.activeElement?.id).toBe("notification-n_060");
    });
    expect(renderedRows()).toBeLessThan(60);

    for (let i = 0; i < 3; i += 1) fireEvent.keyDown(window, { key: "k" });
    await waitFor(() => {
      expect(document.activeElement?.id).toBe("notification-n_057");
    });
  });

  test("x selects the focused row and a selects all 500", async () => {
    renderWithQuery(<InboxPage />);
    await screen.findByText("Item 0");

    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "x" });
    expect(await screen.findByText("1 selected")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "a" });
    expect(await screen.findByText("500 selected")).toBeInTheDocument();
  });

  test("stepping the open drawer past the window brings its row into view", async () => {
    renderWithQuery(<InboxPage />);
    await screen.findByText("Item 0");

    fireEvent.keyDown(window, { key: "j" });
    fireEvent.keyDown(window, { key: "D", shiftKey: true });
    await screen.findByRole("dialog", { name: "Preview drawer" });

    for (let i = 0; i < 60; i += 1) fireEvent.keyDown(window, { key: "]" });

    await waitFor(() => {
      expect(document.getElementById("notification-n_060")).not.toBeNull();
    });
  });

  test("the last opened row far down the list is brought back into view", async () => {
    saveLastOpened("n_400");
    renderWithQuery(<InboxPage />);
    await screen.findAllByText(/^Item \d+$/);

    await waitFor(() => {
      expect(document.getElementById("notification-n_400")).not.toBeNull();
    });
  });
});
