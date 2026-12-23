import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import {
  computeSweepCount,
  countExcludedByCategory,
  ResolvedTray,
  SweepUndoBanner,
} from "@/components/inbox/resolved-tray";
import { FilterSidebar, type RepoFacet, type TypeFacet } from "@/components/inbox/filter-sidebar";
import type { InboxItem } from "@/components/inbox/notification-list";
import type { ResolvedCategory } from "@/lib/filters";

afterEach(cleanup);

function makeItem(overrides: Partial<InboxItem> = {}): InboxItem {
  return {
    id: "r_1",
    repositoryId: "acme--web",
    repositoryName: "acme/web",
    subject: "v0.19.0",
    subjectType: "Release",
    subjectState: null,
    reason: "release",
    prMerged: false,
    createdAt: Date.now() - 60 * 60 * 1000,
    isRead: 0,
    isDone: 0,
    sourceUrl: "https://github.com/stefanwalther/ghn/releases/tag/v0.19.0",
    due: true,
    dueLabel: null,
    ...overrides,
  };
}

describe("ResolvedTray", () => {
  const defaultSummary = { total: 5, release: 2, merged: 2, closed: 1 };
  const allOn: Record<ResolvedCategory, boolean> = { release: true, merged: true, closed: true };

  test("renders live category chips, inspect button, and single clear action", () => {
    const onToggleCategory = vi.fn();
    const onToggleInspect = vi.fn();
    const onSweep = vi.fn();

    render(
      <ResolvedTray
        summary={defaultSummary}
        activeCategories={allOn}
        onToggleCategory={onToggleCategory}
        inspectOpen={false}
        onToggleInspect={onToggleInspect}
        resolvedItems={[]}
        resolvedLoading={false}
        resolvedHasMore={false}
        onLoadMoreResolved={vi.fn()}
        excludedIds={new Set()}
        onToggleExclude={vi.fn()}
        onOpenItem={vi.fn()}
        onSweep={onSweep}
        busy={false}
        showHints={false}
        showRepoName={true}
      />
    );

    expect(screen.getByText("Resolved & FYI")).toBeInTheDocument();
    const releasesChip = screen.getByRole("button", { name: /Releases.*2/i });
    expect(releasesChip).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(releasesChip);
    expect(onToggleCategory).toHaveBeenCalledWith("release");

    fireEvent.click(screen.getByRole("button", { name: "Inspect (5)" }));
    expect(onToggleInspect).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /Clear 5/i }));
    expect(onSweep).toHaveBeenCalledTimes(1);
  });

  test("hides zero-count category chips and reduces Clear count when a chip is toggled off or item excluded", () => {
    const items = [
      makeItem({ id: "r_1", subject: "v0.19.0", reason: "release", subjectType: "Release" }),
      makeItem({
        id: "r_2",
        subject: "Fix bug (#42)",
        reason: "merged",
        subjectType: "PullRequest",
        prMerged: true,
        subjectState: "closed",
      }),
    ];
    const onToggleExclude = vi.fn();
    const onOpenItem = vi.fn();

    render(
      <ResolvedTray
        summary={{ total: 2, release: 1, merged: 1, closed: 0 }}
        activeCategories={{ release: true, merged: true, closed: true }}
        onToggleCategory={vi.fn()}
        inspectOpen={true}
        onToggleInspect={vi.fn()}
        resolvedItems={items}
        resolvedLoading={false}
        resolvedHasMore={false}
        onLoadMoreResolved={vi.fn()}
        excludedIds={new Set(["r_1"])}
        onToggleExclude={onToggleExclude}
        onOpenItem={onOpenItem}
        onSweep={vi.fn()}
        busy={false}
        showHints={false}
        showRepoName={false}
      />
    );

    expect(screen.queryByRole("button", { name: /Closed/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Clear 1/i })).toBeInTheDocument();

    const checkbox = screen.getByRole("checkbox", { name: /Include v0\.19\.0/i });
    expect(checkbox).not.toBeChecked();
    fireEvent.click(checkbox);
    expect(onToggleExclude).toHaveBeenCalledWith("r_1");

    fireEvent.click(screen.getByRole("button", { name: "v0.19.0" }));
    expect(onOpenItem).toHaveBeenCalledWith(items[0]);
  });

  test("SweepUndoBanner renders countdown and triggers Undo", () => {
    const onUndo = vi.fn();
    render(<SweepUndoBanner count={8} secondsLeft={7} busy={false} onUndo={onUndo} />);
    expect(screen.getByText(/Cleared 8 resolved items/)).toBeInTheDocument();
    expect(screen.getByText(/Syncing to GitHub in 7s/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(onUndo).toHaveBeenCalledTimes(1);
  });

  test("countExcludedByCategory and computeSweepCount subtract excluded items per category", () => {
    const items = [
      makeItem({ id: "r_1", subject: "v0.19.0", reason: "release", subjectType: "Release" }),
      makeItem({
        id: "m_1",
        subject: "Fix bug",
        reason: "merged",
        subjectType: "PullRequest",
        prMerged: true,
      }),
      makeItem({
        id: "c_1",
        subject: "Stale issue",
        reason: "comment",
        subjectType: "Issue",
        subjectState: "closed",
      }),
    ];
    const excluded = countExcludedByCategory(items, new Set(["r_1", "c_1"]));
    expect(excluded).toEqual({ release: 1, merged: 0, closed: 1 });
    expect(
      computeSweepCount(
        { release: 10, merged: 12, closed: 8, total: 30 },
        { release: true, merged: true, closed: true },
        items,
        new Set(["r_1", "c_1"])
      )
    ).toBe(28);
  });
});

describe("FilterSidebar repositories-first layout and fyi counts", () => {
  const types: TypeFacet[] = [
    { value: "all", label: "All", count: 10 },
    { value: "mention", label: "Mention", count: 4 },
    { value: "release", label: "Release", count: 6 },
    { value: "team_mention", label: "Team mention", count: 0 },
    { value: "invitation", label: "Invitation", count: 0 },
  ];
  const repos: RepoFacet[] = [
    { id: "acme--web", fullName: "acme/web", main: 6, quiet: 0, resolved: 4, isSnoozed: false },
    { id: "acme--api", fullName: "acme/api", main: 4, quiet: 0, resolved: 4, isSnoozed: false },
  ];

  test("renders Repositories before Filters, hides zero-count filters behind toggle, and splits open/fyi counts", () => {
    const { container } = render(
      <FilterSidebar
        types={types}
        activeType={[]}
        repos={repos}
        activeRepo={[]}
        onTypesChange={vi.fn()}
        onReposChange={vi.fn()}
        splitResolved={true}
      />
    );

    const sections = [...container.querySelectorAll("section")].map((s) =>
      s.getAttribute("aria-label")
    );
    expect(sections.indexOf("Repository filters")).toBeLessThan(sections.indexOf("Type filters"));

    // Zero-count filters are hidden until expanded.
    const typeSection = container.querySelector('section[aria-label="Type filters"]') as HTMLElement;
    expect(within(typeSection).getByRole("button", { name: "Filter by Mention" })).toBeInTheDocument();
    expect(within(typeSection).queryByRole("button", { name: "Filter by Team mention" })).not.toBeInTheDocument();

    fireEvent.click(within(typeSection).getByRole("button", { name: /Show 2 empty/i }));
    expect(within(typeSection).getByRole("button", { name: "Filter by Team mention" })).toBeInTheDocument();

    // Repository rows split actionable count from muted fyi receipts.
    const repoSection = container.querySelector('section[aria-label="Repository filters"]') as HTMLElement;
    const webRow = within(repoSection).getByRole("button", { name: "Filter by acme/web" });
    expect(webRow).toHaveTextContent("+4 fyi");
    expect(webRow).toHaveTextContent("2");

    const apiRow = within(repoSection).getByRole("button", { name: "Filter by acme/api" });
    expect(apiRow).toHaveTextContent("4 fyi");
  });
});
