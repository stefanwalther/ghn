import * as React from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { resetUIStore } from "@/lib/ui-store";
import { simulateWindowScroll } from "./support/simulate-window-scroll";

/**
 * The sidebar lists up to a few hundred repositories, each with an
 * actions menu. These checks pin the per-row cost the sidebar pays before
 * anyone opens a menu.
 */

// Counts preset computations; each one formats six dates.
const presets = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@/lib/snooze", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/snooze")>();
  return {
    ...actual,
    snoozePresets: (now: number) => {
      presets.calls += 1;
      return actual.snoozePresets(now);
    },
  };
});

// Counts badge renders: every repository row renders one for its counts,
// so this tracks how many rows a change re-renders.
const badges = vi.hoisted(() => ({ renders: 0 }));
vi.mock("@/components/ui/badge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/badge")>();
  return {
    ...actual,
    Badge: (props: React.ComponentProps<typeof actual.Badge>) => {
      badges.renders += 1;
      return actual.Badge(props);
    },
  };
});

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/",
}));

import { FilterSidebar } from "@/components/inbox/filter-sidebar";

function repoFacets(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `org--repo-${i}`,
    fullName: `org/repo-${i}`,
    main: 2,
    quiet: 0,
    pending: 2,
    unread: 1,
    isSnoozed: false,
    rhythm: "immediate",
  }));
}

function renderSidebar(count: number, overrides: Record<string, unknown> = {}) {
  const props = {
    types: [{ value: "all", label: "All", count: count * 2 }],
    activeType: [] as string[],
    repos: repoFacets(count),
    activeRepo: [] as string[],
    onTypesChange: vi.fn(),
    onReposChange: vi.fn(),
    onSnooze: vi.fn(),
    onRhythm: vi.fn(),
    onMarkAllDone: vi.fn(),
    onMarkAllRead: vi.fn(),
    onForceSync: vi.fn(),
    onBulkForceSync: vi.fn(),
    ...overrides,
  };
  const commits = { count: 0 };
  const view = render(
    <React.Profiler id="sidebar" onRender={() => (commits.count += 1)}>
      <FilterSidebar {...props} />
    </React.Profiler>
  );
  const rerender = (next: Record<string, unknown>) =>
    view.rerender(
      <React.Profiler id="sidebar" onRender={() => (commits.count += 1)}>
        <FilterSidebar {...props} {...next} />
      </React.Profiler>
    );
  return { props, commits, rerender };
}

beforeEach(() => {
  presets.calls = 0;
  badges.renders = 0;
  resetUIStore();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the repository actions menus", () => {
  // Closed menus do no date formatting at all; the presets are computed
  // when a menu opens, so their times are fresh at that moment.
  test("closed menus compute no snooze presets", () => {
    renderSidebar(40);
    expect(screen.getAllByRole("button", { name: /^Filter by org\/repo-/ })).toHaveLength(40);
    expect(presets.calls).toBe(0);
  });

  test("opening a menu computes the presets once", () => {
    renderSidebar(40);
    fireEvent.click(screen.getByRole("button", { name: "Actions for org/repo-3" }));
    expect(screen.getByRole("menu", { name: "Actions for org/repo-3" })).toBeInTheDocument();
    expect(presets.calls).toBe(1);
  });
});

describe("pointer movement over the repository list", () => {
  // Row hover reveals the actions trigger in CSS, so plain pointer movement
  // across the list commits nothing. Only a held Shift or Cmd/Ctrl previews.
  test("sweeping across the rows without a modifier renders nothing", () => {
    const { commits } = renderSidebar(200);
    const sidebar = screen.getByRole("region", { name: "Repository filters" }).parentElement!;
    fireEvent.mouseOver(sidebar);
    commits.count = 0;

    // Pointer travel as the browser reports it: each move out of one row
    // names the row it moves into, so only the rows themselves enter and
    // leave, never the sidebar around them.
    const rows = [...document.querySelectorAll("[data-actions-row]")];
    expect(rows.length).toBeGreaterThan(20);
    let from: Element = sidebar;
    for (const row of rows) {
      fireEvent.mouseOut(from, { relatedTarget: row });
      fireEvent.mouseOver(row, { relatedTarget: from });
      fireEvent.mouseMove(row);
      from = row;
    }

    expect(commits.count).toBe(0);
  });

  // React renders a mouseover update in a later task, which puts the
  // preview one frame behind the pointer. The row it enters shows its
  // preview before the event returns, so it paints in the same frame.
  test("a Shift-held pointer entering a row shows its preview before the event returns", () => {
    renderSidebar(40);
    const sidebar = screen.getByRole("region", { name: "Repository filters" }).parentElement!;
    const rows = [...document.querySelectorAll<HTMLElement>("[data-actions-row]")];
    const row = rows.find((r) => r.querySelector('[data-filter-id="org--repo-3"]'))!;
    const actEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    try {
      // Dispatched directly, as the browser does: no act() to flush it.
      // React raises the enter from the mouseout of the element left.
      sidebar.dispatchEvent(
        new MouseEvent("mouseout", { bubbles: true, shiftKey: true, relatedTarget: row })
      );
      row.dispatchEvent(
        new MouseEvent("mouseover", { bubbles: true, shiftKey: true, relatedTarget: sidebar })
      );
      expect(row.dataset.preview).toBe("add");
    } finally {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = actEnvironment;
    }
  });
});

describe("the memoized repository rows", () => {
  test("selecting one repository re-renders only the rows it changes", () => {
    const { rerender } = renderSidebar(200);
    badges.renders = 0;

    act(() => rerender({ activeRepo: ["org--repo-5"] }));

    // The selected row, the All row and the type rows; not all 200 rows.
    expect(badges.renders).toBeLessThan(10);
  });

  test("a parent render with fresh handlers leaves the rows alone", () => {
    const { rerender } = renderSidebar(200);
    badges.renders = 0;

    act(() =>
      rerender({
        onSnooze: vi.fn(),
        onRhythm: vi.fn(),
        onMarkAllDone: vi.fn(),
        onMarkAllRead: vi.fn(),
        onForceSync: vi.fn(),
        onBulkForceSync: vi.fn(),
      })
    );

    expect(badges.renders).toBeLessThan(10);
  });

  test("marking one repository syncing re-renders only that row", () => {
    const { rerender } = renderSidebar(200, { onForceSync: vi.fn() });
    badges.renders = 0;

    act(() => rerender({ syncingRepoIds: new Set(["org--repo-3"]) }));

    expect(badges.renders).toBeLessThan(10);
    expect(screen.getByRole("status", { name: "Syncing org/repo-3" })).toBeInTheDocument();
  });
});

describe("one open repository menu at a time", () => {
  test("closed rows mount no menu, and opening another row's menu closes the first", () => {
    renderSidebar(60);
    expect(screen.queryAllByRole("menu")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Actions for org/repo-3" }));
    expect(screen.getAllByRole("menu")).toHaveLength(1);

    const next = screen.getByRole("button", { name: "Actions for org/repo-7" });
    fireEvent.mouseDown(next);
    fireEvent.click(next);
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(screen.getByRole("menu", { name: "Actions for org/repo-7" })).toBeInTheDocument();
  });
});

describe("a long repository list", () => {
  function renderedRepoRows() {
    return [...document.querySelectorAll<HTMLElement>('[data-filter-list="repos"][data-filter-id]')];
  }

  test("200 repositories render a window of rows, not all of them", () => {
    renderSidebar(200);
    const rows = renderedRepoRows().length;
    expect(rows).toBeGreaterThan(5);
    expect(rows).toBeLessThan(60);
  });

  test("50 repositories still render every row", () => {
    renderSidebar(50);
    expect(renderedRepoRows()).toHaveLength(50);
  });

  test("ArrowDown past the rendered rows scrolls the next row in and focuses it", async () => {
    simulateWindowScroll();
    renderSidebar(200);
    const rendered = renderedRepoRows();
    const last = rendered[rendered.length - 1]!;
    const lastIndex = Number(last.dataset.filterId!.replace("org--repo-", ""));
    expect(document.querySelector('[data-filter-id="org--repo-120"]')).toBeNull();

    last.focus();
    for (let i = lastIndex; i < 120; i += 1) {
      fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
      await act(async () => {});
    }

    expect(document.activeElement).toHaveAttribute("data-filter-id", "org--repo-120");
  });

  test("End jumps to the last repository even when it is not rendered", async () => {
    simulateWindowScroll();
    renderSidebar(200);
    renderedRepoRows()[0]!.focus();

    fireEvent.keyDown(document.activeElement!, { key: "End" });
    await act(async () => {});

    expect(document.activeElement).toHaveAttribute("data-filter-id", "org--repo-199");
  });
});
