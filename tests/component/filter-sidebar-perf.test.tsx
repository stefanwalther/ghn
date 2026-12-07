import * as React from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { resetUIStore } from "@/lib/ui-store";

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
    readable: 1,
    pendingAll: 2,
    isSnoozed: false,
    rhythm: "immediate",
  }));
}

function renderSidebar(count: number) {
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
  };
  render(<FilterSidebar {...props} />);
  return props;
}

beforeEach(() => {
  presets.calls = 0;
  resetUIStore();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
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
