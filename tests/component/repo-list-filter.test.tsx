import * as React from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FilterSidebar } from "@/components/inbox/filter-sidebar";
import { CommandPalette } from "@/components/search/command-palette";
import { resetUIStore, useUIStore } from "@/lib/ui-store";
import { setInboxUrlWriter } from "@/lib/url-sync";

/** Router navigation, used to reach the inbox from another page. */
const pushMock = vi.fn();
/** History writes, used for filter changes on the inbox itself. */
const historyMock = vi.fn();
const route = vi.hoisted(() => ({ pathname: "/" }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: pushMock, back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => route.pathname,
}));

const repoFacets = [
  { id: "acme--web", fullName: "acme/web", main: 3, quiet: 0, isSnoozed: false },
  { id: "acme--api", fullName: "acme/api", main: 0, quiet: 4, isSnoozed: true },
  { id: "other--docs", fullName: "other/docs", main: 2, quiet: 0, isSnoozed: false },
];

const typeFacets = [{ value: "all", label: "All", count: 5 }];

const notificationsPayload = {
  lastSyncAt: null,
  stale: false,
  mainFlow: [
    {
      id: "n_001",
      repositoryId: "acme--web",
      repositoryName: "acme/web",
      subject: "Fix flaky login redirect",
      subjectType: "PullRequest",
      reason: "mention",
      createdAt: Date.parse("2026-01-15T10:00:00Z"),
      isRead: 0,
      isDone: 0,
      sourceUrl: "https://github.com/acme/web/pull/1",
      due: true,
      dueLabel: null,
    },
    {
      id: "n_002",
      repositoryId: "stefanwalther--bg",
      repositoryName: "stefanwalther/bg",
      subject: "chore(main): release bg 0.92 (#862)",
      subjectType: "PullRequest",
      reason: "subscribed",
      createdAt: Date.parse("2026-01-14T10:00:00Z"),
      isRead: 1,
      isDone: 0,
      sourceUrl: "https://github.com/stefanwalther/bg/pull/862",
      due: true,
      dueLabel: null,
    },
  ],
  collapsedSection: [],
  facets: { types: [], repos: [] },
};

const repositoriesPayload = {
  repositories: [
    { id: "acme--web", fullName: "acme/web" },
    { id: "other--docs", fullName: "other/docs" },
  ],
};

function installFetch() {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/notifications")) return Response.json(notificationsPayload);
    if (url.startsWith("/api/repositories")) return Response.json(repositoriesPayload);
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);
}

function renderPalette() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: 30_000,
        gcTime: Infinity,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
      mutations: { retry: false },
    },
  });
  render(
    <QueryClientProvider client={client}>
      <CommandPalette />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetUIStore();
  pushMock.mockClear();
  historyMock.mockClear();
  route.pathname = "/";
  setInboxUrlWriter(historyMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setInboxUrlWriter(null);
});

describe("FilterSidebar repository search", () => {
  function renderSidebar(overrides = {}) {
    const props = {
      types: typeFacets,
      activeType: "all",
      repos: repoFacets,
      activeRepo: "all",
      onTypesChange: vi.fn(),
      onReposChange: vi.fn(),
      ...overrides,
    };
    render(<FilterSidebar {...props} />);
    return props;
  }

  test("narrows the list with the same fuzzy matching as the palette", () => {
    renderSidebar();
    const input = screen.getByRole("searchbox", { name: "Filter repositories" });
    fireEvent.change(input, { target: { value: "web" } });

    expect(screen.getByRole("button", { name: "Filter by acme/web" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Filter by other/docs" })).not.toBeInTheDocument();
    expect(screen.getByText("1 of 3 repositories")).toBeInTheDocument();
  });

  test("clearing restores every repository", () => {
    renderSidebar();
    const input = screen.getByRole("searchbox", { name: "Filter repositories" });
    fireEvent.change(input, { target: { value: "web" } });
    expect(screen.queryByRole("button", { name: "Filter by other/docs" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear repository filter" }));
    expect(screen.getByRole("button", { name: "Filter by other/docs" })).toBeInTheDocument();
  });

  test("Escape clears the filter", () => {
    renderSidebar();
    const input = screen.getByRole("searchbox", { name: "Filter repositories" });
    fireEvent.change(input, { target: { value: "web" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.getByRole("button", { name: "Filter by other/docs" })).toBeInTheDocument();
  });

  test("empty matches explain themselves with a recovery action", () => {
    renderSidebar();
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter repositories" }), {
      target: { value: "zzz-no-such-repo" },
    });
    expect(
      screen.getAllByRole("status").some((s) => s.textContent?.includes("No repositories match"))
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /Clear the filter/ }));
    expect(screen.getByRole("button", { name: "Filter by acme/web" })).toBeInTheDocument();
  });

  test("the active repo stays pinned so the current filter never vanishes", () => {
    renderSidebar({ activeRepo: "other--docs" });
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter repositories" }), {
      target: { value: "web" },
    });
    expect(screen.getByRole("button", { name: "Filter by other/docs" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Filter by acme/web" })).toBeInTheDocument();
  });

  test("every active repo stays pinned when the search matches only one", () => {
    renderSidebar({ activeRepo: ["other--docs", "acme--web"] });
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter repositories" }), {
      target: { value: "web" },
    });
    expect(screen.getByRole("button", { name: "Filter by other/docs" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Filter by acme/web" })).toBeInTheDocument();
  });

  test("scope qualifiers are stripped: the box already lists only repos", () => {
    renderSidebar();
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter repositories" }), {
      target: { value: "repo:web" },
    });
    expect(screen.getByRole("button", { name: "Filter by acme/web" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Filter by other/docs" })).not.toBeInTheDocument();
  });

  test("a bare qualifier alone filters nothing", () => {
    renderSidebar();
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter repositories" }), {
      target: { value: "repo:" },
    });
    expect(screen.getByRole("button", { name: "Filter by acme/web" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Filter by other/docs" })).toBeInTheDocument();
    expect(screen.queryByText("No repositories match")).not.toBeInTheDocument();
  });
});

const selectableTypes = [
  { value: "all", label: "All", count: 9 },
  { value: "pr", label: "Pull requests", count: 4 },
  { value: "mention", label: "Mention", count: 3 },
  { value: "release", label: "Release", count: 2 },
];

type SidebarProps = React.ComponentProps<typeof FilterSidebar>;

/**
 * The sidebar is controlled by the inbox filter. This harness plays the
 * inbox: it stores whatever selection the sidebar hands back and renders it
 * again, so each gesture is checked against the real round trip.
 */
function Harness({
  initialRepos = [],
  initialTypes = [],
  onRepos,
  onTypes,
  ...rest
}: Partial<SidebarProps> & {
  initialRepos?: string[];
  initialTypes?: string[];
  onRepos?: (next: string[]) => void;
  onTypes?: (next: string[]) => void;
}) {
  const [repos, setRepos] = React.useState<string[]>(initialRepos);
  const [types, setTypes] = React.useState<string[]>(initialTypes);
  return (
    <FilterSidebar
      types={selectableTypes}
      repos={repoFacets}
      {...rest}
      activeType={types}
      activeRepo={repos}
      onTypesChange={(next) => {
        setTypes(next);
        onTypes?.(next);
      }}
      onReposChange={(next) => {
        setRepos(next);
        onRepos?.(next);
      }}
    />
  );
}

function row(name: string) {
  return screen.getByRole("button", { name: `Filter by ${name}` });
}

function box(name: string) {
  return screen.getByRole("checkbox", { name: `Select ${name}` });
}

function selectedRepos() {
  return ["acme/web", "other/docs", "acme/api"].filter(
    (n) => row(n).getAttribute("aria-pressed") === "true"
  );
}

describe("FilterSidebar selection", () => {
  test("plain click selects only that repository", () => {
    const onRepos = vi.fn();
    render(<Harness onRepos={onRepos} />);
    fireEvent.click(row("acme/web"));
    expect(onRepos).toHaveBeenLastCalledWith(["acme--web"]);
    fireEvent.click(row("other/docs"));
    expect(onRepos).toHaveBeenLastCalledWith(["other--docs"]);
    expect(selectedRepos()).toEqual(["other/docs"]);
  });

  test("plain click on a selected row replaces a multi-selection", () => {
    render(<Harness initialRepos={["acme--web", "other--docs"]} />);
    fireEvent.click(row("other/docs"));
    expect(selectedRepos()).toEqual(["other/docs"]);
  });

  test("plain click on the only selected row changes nothing", () => {
    const onRepos = vi.fn();
    render(<Harness initialRepos={["acme--web"]} onRepos={onRepos} />);
    fireEvent.click(row("acme/web"));
    expect(onRepos).not.toHaveBeenCalled();
  });

  test("the row checkbox adds and removes without touching the rest", () => {
    render(<Harness />);
    fireEvent.click(box("acme/web"));
    fireEvent.click(box("other/docs"));
    expect(selectedRepos()).toEqual(["acme/web", "other/docs"]);
    expect(box("acme/web")).toHaveAttribute("aria-checked", "true");
    fireEvent.click(box("acme/web"));
    expect(selectedRepos()).toEqual(["other/docs"]);
  });

  test("Ctrl+click and Cmd+click toggle rows", () => {
    render(<Harness />);
    fireEvent.click(row("acme/web"), { ctrlKey: true });
    fireEvent.click(row("other/docs"), { metaKey: true });
    expect(selectedRepos()).toEqual(["acme/web", "other/docs"]);
    fireEvent.click(row("acme/web"), { metaKey: true });
    expect(selectedRepos()).toEqual(["other/docs"]);
  });

  test("macOS Ctrl+click toggles instead of opening a menu", () => {
    render(<Harness onSnooze={vi.fn()} />);
    fireEvent.click(row("acme/web"));
    // macOS sends Ctrl+click as a primary-button context-menu event.
    fireEvent.contextMenu(row("other/docs"), { ctrlKey: true, button: 0 });
    expect(selectedRepos()).toEqual(["acme/web", "other/docs"]);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    // A trailing click with Ctrl held must not undo the toggle.
    fireEvent.click(row("other/docs"), { ctrlKey: true });
    expect(selectedRepos()).toEqual(["acme/web", "other/docs"]);
  });

  test("Shift+click selects a range in display order and can shrink it", () => {
    render(<Harness />);
    fireEvent.click(row("acme/web"));
    // Display order is regular rows, then snoozed rows.
    fireEvent.click(row("acme/api"), { shiftKey: true });
    expect(selectedRepos()).toEqual(["acme/web", "other/docs", "acme/api"]);
    fireEvent.click(row("other/docs"), { shiftKey: true });
    expect(selectedRepos()).toEqual(["acme/web", "other/docs"]);
  });

  test("Shift+click on a checkbox extends the range too", () => {
    render(<Harness />);
    fireEvent.click(box("acme/web"));
    fireEvent.click(box("acme/api"), { shiftKey: true });
    expect(selectedRepos()).toEqual(["acme/web", "other/docs", "acme/api"]);
  });

  test("Shift+click after a filter set elsewhere ranges from that repository", () => {
    render(<Harness initialRepos={["acme--web"]} />);
    fireEvent.click(row("acme/api"), { shiftKey: true });
    expect(selectedRepos()).toEqual(["acme/web", "other/docs", "acme/api"]);
  });

  test("Enter selects only, Space and Ctrl+Enter toggle", () => {
    render(<Harness initialRepos={["acme--api"]} />);
    fireEvent.keyDown(row("acme/web"), { key: "Enter" });
    expect(selectedRepos()).toEqual(["acme/web"]);
    fireEvent.keyDown(row("other/docs"), { key: " " });
    expect(selectedRepos()).toEqual(["acme/web", "other/docs"]);
    fireEvent.keyDown(row("acme/web"), { key: "Enter", ctrlKey: true });
    expect(selectedRepos()).toEqual(["other/docs"]);
  });

  test("arrow keys move focus and Shift+Arrow extends the range", () => {
    render(<Harness />);
    fireEvent.click(row("acme/web"));
    row("acme/web").focus();
    fireEvent.keyDown(row("acme/web"), { key: "ArrowDown" });
    expect(row("other/docs")).toHaveFocus();
    expect(selectedRepos()).toEqual(["acme/web"]);
    fireEvent.keyDown(row("other/docs"), { key: "ArrowDown", shiftKey: true });
    expect(row("acme/api")).toHaveFocus();
    expect(selectedRepos()).toEqual(["acme/web", "other/docs", "acme/api"]);
  });

  test("arrow keys stay inside the sidebar", () => {
    const onOuterKeyDown = vi.fn();
    render(
      <div onKeyDown={onOuterKeyDown}>
        <Harness />
      </div>
    );
    fireEvent.keyDown(row("acme/web"), { key: "ArrowDown" });
    fireEvent.keyDown(row("acme/web"), { key: "ArrowDown", shiftKey: true });
    expect(onOuterKeyDown).not.toHaveBeenCalled();
    fireEvent.keyDown(row("acme/web"), { key: "j" });
    expect(onOuterKeyDown).toHaveBeenCalledTimes(1);
  });

  test("All repositories and Clear both reset to everything", () => {
    render(<Harness initialRepos={["acme--web", "other--docs"]} />);
    fireEvent.click(screen.getByRole("button", { name: "Clear repository selection" }));
    expect(selectedRepos()).toEqual([]);
    expect(screen.getByRole("button", { name: "Show all repositories" })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    fireEvent.click(row("acme/web"));
    fireEvent.click(screen.getByRole("button", { name: "Show all repositories" }));
    expect(selectedRepos()).toEqual([]);
  });

  test("the selection count is announced as it changes", () => {
    render(<Harness />);
    const live = screen
      .getAllByRole("status")
      .find((s) => s.closest('section[aria-label="Repository filters"]'))!;
    expect(live).toBeEmptyDOMElement();
    fireEvent.click(row("acme/web"));
    expect(live).toHaveTextContent("1 selected repository");
    fireEvent.click(box("other/docs"));
    expect(live).toHaveTextContent("2 selected repositories");
  });

  test("type filters use the same gestures", () => {
    const onTypes = vi.fn();
    render(<Harness onTypes={onTypes} />);
    fireEvent.click(row("Pull requests"));
    expect(onTypes).toHaveBeenLastCalledWith(["pr"]);
    fireEvent.click(row("Release"), { metaKey: true });
    expect(onTypes).toHaveBeenLastCalledWith(["pr", "release"]);
    fireEvent.click(row("Mention"));
    expect(onTypes).toHaveBeenLastCalledWith(["mention"]);
    fireEvent.click(row("Release"), { shiftKey: true });
    expect(onTypes).toHaveBeenLastCalledWith(["mention", "release"]);
    fireEvent.click(box("Pull requests"));
    expect(onTypes).toHaveBeenLastCalledWith(["pr", "mention", "release"]);
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(onTypes).toHaveBeenLastCalledWith([]);
  });

  test("type and repository selections are independent", () => {
    render(<Harness />);
    fireEvent.click(row("acme/web"));
    fireEvent.click(row("Mention"));
    expect(selectedRepos()).toEqual(["acme/web"]);
    expect(row("Mention")).toHaveAttribute("aria-pressed", "true");
  });
});

describe("FilterSidebar group actions", () => {
  function renderGroup(overrides: Partial<React.ComponentProps<typeof Harness>> = {}) {
    const props = {
      onSnooze: vi.fn(),
      onRhythm: vi.fn(),
      onBulkSnooze: vi.fn(),
      onBulkRhythm: vi.fn(),
      onBulkDone: vi.fn(),
      onBulkRead: vi.fn(),
      onBulkCopied: vi.fn(),
    };
    render(<Harness {...props} {...overrides} />);
    return props;
  }

  function selectTwo() {
    fireEvent.click(row("acme/web"));
    fireEvent.click(row("other/docs"), { metaKey: true });
  }

  test("the selection bar offers actions once two repositories are selected", () => {
    renderGroup();
    fireEvent.click(row("acme/web"));
    expect(screen.queryByRole("button", { name: /^Actions for \d+ repositories$/ })).toBeNull();
    fireEvent.click(row("other/docs"), { metaKey: true });
    const bar = screen.getAllByRole("button", { name: "Actions for 2 repositories" })[0]!;
    expect(bar).toHaveTextContent("Actions");
    fireEvent.click(bar);
    expect(screen.getByRole("menu", { name: "Actions for 2 repositories" })).toBeInTheDocument();
  });

  test("right-click on a selected row opens one menu for the whole selection", () => {
    renderGroup();
    selectTwo();
    fireEvent.contextMenu(row("acme/web"));
    expect(screen.getByRole("menu", { name: "Actions for 2 repositories" })).toBeInTheDocument();
  });

  test("right-click on an unselected row targets that row and keeps the selection", () => {
    const props = renderGroup();
    selectTwo();
    fireEvent.contextMenu(row("acme/api"));
    expect(screen.getByRole("menu", { name: "Actions for acme/api" })).toBeInTheDocument();
    expect(selectedRepos()).toEqual(["acme/web", "other/docs"]);
    expect(props.onBulkSnooze).not.toHaveBeenCalled();
  });

  test("a single selected repository keeps the single-row menu", () => {
    renderGroup();
    fireEvent.click(row("acme/web"));
    fireEvent.contextMenu(row("acme/web"));
    expect(screen.getByRole("menu", { name: "Actions for acme/web" })).toBeInTheDocument();
  });

  test("choosing a snooze preset fans out to every selected repository", () => {
    const props = renderGroup();
    selectTwo();
    fireEvent.contextMenu(row("acme/web"));
    fireEvent.click(screen.getByRole("menuitem", { name: /^In 1 hour/ }));
    expect(props.onBulkSnooze).toHaveBeenCalledTimes(1);
    const [ids, at] = props.onBulkSnooze.mock.calls[0]!;
    expect(ids).toEqual(["acme--web", "other--docs"]);
    expect(typeof at).toBe("number");
  });

  test("a pruned repository left in the filter is never an action target", () => {
    const props = renderGroup({ initialRepos: ["acme--web", "other--docs", "acme--old"] });
    // The filter still holds it, so the bar counts it and Clear can drop it.
    expect(
      within(screen.getByRole("region", { name: "Repository filters" })).getByRole("status")
    ).toHaveTextContent("3 selected");
    fireEvent.contextMenu(row("acme/web"));
    expect(screen.getByRole("menu", { name: "Actions for 2 repositories" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: /^In 1 hour/ }));
    expect(props.onBulkSnooze.mock.calls[0]![0]).toEqual(["acme--web", "other--docs"]);
  });

  test("rhythm, done, and read entries fan out to the whole selection", () => {
    const props = renderGroup();
    selectTwo();
    fireEvent.contextMenu(row("acme/web"));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Weekly" }));
    expect(props.onBulkRhythm.mock.calls[0]).toEqual([["acme--web", "other--docs"], "weekly"]);

    fireEvent.contextMenu(row("acme/web"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark all as done (5)" }));
    expect(props.onBulkDone.mock.calls[0]).toEqual([["acme--web", "other--docs"]]);

    fireEvent.contextMenu(row("acme/web"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark all as read (5)" }));
    expect(props.onBulkRead.mock.calls[0]).toEqual([["acme--web", "other--docs"]]);
  });

  test("group actions cover selections hidden by a collapsed section", () => {
    const props = renderGroup();
    selectTwo();
    fireEvent.click(screen.getByRole("button", { name: "Collapse repository filters" }));
    expect(screen.queryByRole("button", { name: "Filter by acme/web" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Actions for 2 repositories" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^In 1 hour/ }));
    expect(props.onBulkSnooze.mock.calls[0]![0]).toEqual(["acme--web", "other--docs"]);
  });

  test("Escape on a selected row's actions button keeps focus on the row", () => {
    renderGroup();
    selectTwo();
    const trigger = within(rowShell("acme/web")).getByRole("button", {
      name: "Actions for 2 repositories",
    });
    act(() => trigger.focus());
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(selectedRepos()).toEqual([]);
    // The group trigger is gone; focus stayed in the sidebar on the row.
    expect(row("acme/web")).toHaveFocus();
  });

  test("Escape on the row button itself leaves focus there", () => {
    renderGroup();
    selectTwo();
    act(() => row("other/docs").focus());
    fireEvent.keyDown(row("other/docs"), { key: "Escape" });
    expect(selectedRepos()).toEqual([]);
    expect(row("other/docs")).toHaveFocus();
  });

  test("disagreeing rhythms show as mixed", () => {
    const repos = [
      { id: "acme--web", fullName: "acme/web", main: 3, quiet: 0, isSnoozed: false, rhythm: "immediate" },
      { id: "other--docs", fullName: "other/docs", main: 2, quiet: 0, isSnoozed: false, rhythm: "weekly" },
    ];
    renderGroup({ repos });
    selectTwo();
    fireEvent.contextMenu(row("acme/web"));
    expect(screen.getByText("Mixed")).toBeInTheDocument();
  });

  test("partially known rhythm keeps the known choice enabled", () => {
    const repos = [
      { id: "acme--web", fullName: "acme/web", main: 3, quiet: 0, isSnoozed: false, rhythm: "immediate" },
      { id: "other--docs", fullName: "other/docs", main: 2, quiet: 0, isSnoozed: false },
    ];
    renderGroup({ repos });
    selectTwo();
    fireEvent.contextMenu(row("acme/web"));
    const menu = screen.getByRole("menu", { name: "Actions for 2 repositories" });
    expect(within(menu).getByRole("menuitemradio", { name: "Immediate" })).toBeEnabled();
    expect(within(menu).queryByText("Mixed")).not.toBeInTheDocument();
  });

  test("unsnooze appears when any selected repo is snoozed", () => {
    const props = renderGroup();
    fireEvent.click(row("acme/web"));
    fireEvent.click(row("acme/api"), { metaKey: true });
    fireEvent.contextMenu(row("acme/web"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Unsnooze all" }));
    expect(props.onBulkSnooze.mock.calls[0]).toEqual([["acme--web", "acme--api"], null]);
  });

  test("copy joins every selected link and open targets the clicked row", async () => {
    const props = renderGroup();
    const writeSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText: writeSpy },
      configurable: true,
    });
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    try {
      selectTwo();
      fireEvent.contextMenu(row("other/docs"));
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy 2 links" }));
      await waitFor(() => {
        expect(writeSpy).toHaveBeenCalledWith(
          "https://github.com/acme/web\nhttps://github.com/other/docs"
        );
      });
      expect(props.onBulkCopied).toHaveBeenCalledWith(["acme--web", "other--docs"], true);

      fireEvent.contextMenu(row("other/docs"));
      fireEvent.click(screen.getByRole("menuitem", { name: /Open repo/ }));
      expect(openSpy).toHaveBeenCalledWith("https://github.com/other/docs", "_blank", "noopener");
    } finally {
      openSpy.mockRestore();
    }
  });

  test("menu keystrokes never reshape the selection, Escape keeps it", () => {
    renderGroup();
    selectTwo();
    fireEvent.contextMenu(row("acme/web"));
    const menu = screen.getByRole("menu", { name: "Actions for 2 repositories" });
    const done = within(menu).getByRole("menuitem", { name: "Mark all as done (5)" });
    done.focus();
    fireEvent.keyDown(done, { key: "ArrowDown", shiftKey: true });
    fireEvent.keyDown(done, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(selectedRepos()).toEqual(["acme/web", "other/docs"]);
  });

  test("arrow keys move focus between combined entries", () => {
    renderGroup();
    selectTwo();
    fireEvent.contextMenu(row("acme/web"));
    const menu = screen.getByRole("menu", { name: "Actions for 2 repositories" });
    const done = within(menu).getByRole("menuitem", { name: "Mark all as done (5)" });
    const read = within(menu).getByRole("menuitem", { name: "Mark all as read (5)" });
    done.focus();
    fireEvent.keyDown(done, { key: "ArrowDown" });
    expect(read).toHaveFocus();
    fireEvent.keyDown(read, { key: "ArrowUp" });
    expect(done).toHaveFocus();
  });

  test("clicking outside or scrolling closes the combined menu", () => {
    renderGroup();
    selectTwo();
    fireEvent.contextMenu(row("acme/web"));
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    fireEvent.contextMenu(row("acme/web"));
    fireEvent.scroll(screen.getByRole("menu", { name: "Actions for 2 repositories" }));
    expect(screen.getByRole("menu", { name: "Actions for 2 repositories" })).toBeInTheDocument();
    fireEvent.scroll(window);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  test("single-repo updates disable bulk snooze and rhythm entries", () => {
    renderGroup({ snoozeDisabled: true });
    selectTwo();
    fireEvent.contextMenu(row("acme/web"));
    const menu = screen.getByRole("menu", { name: "Actions for 2 repositories" });
    expect(within(menu).getByRole("menuitem", { name: /^In 1 hour/ })).toBeDisabled();
    expect(within(menu).getByRole("menuitemradio", { name: "Weekly" })).toBeDisabled();
  });

  test("busy targets disable bulk triage entries", () => {
    renderGroup({ busyRepoIds: new Set(["acme--web"]) });
    selectTwo();
    fireEvent.contextMenu(row("other/docs"));
    const menu = screen.getByRole("menu", { name: "Actions for 2 repositories" });
    expect(within(menu).getByRole("menuitem", { name: "Mark all as done (5)" })).toBeDisabled();
    expect(within(menu).getByRole("menuitem", { name: "Mark all as read (5)" })).toBeDisabled();
  });

  test("Force sync fans out from the bulk menu and disables while syncing", () => {
    const onBulkForceSync = vi.fn();
    const { rerender } = render(
      <Harness
        onSnooze={vi.fn()}
        onRhythm={vi.fn()}
        onBulkSnooze={vi.fn()}
        onBulkRhythm={vi.fn()}
        onBulkDone={vi.fn()}
        onBulkRead={vi.fn()}
        onBulkForceSync={onBulkForceSync}
      />
    );
    selectTwo();
    fireEvent.contextMenu(row("acme/web"));
    const menu = screen.getByRole("menu", { name: "Actions for 2 repositories" });
    const entry = within(menu).getByRole("menuitem", { name: "Force sync" });
    expect(entry).toHaveAccessibleDescription("Applies to 2 repositories");
    fireEvent.click(entry);
    expect(onBulkForceSync).toHaveBeenCalledWith(["acme--web", "other--docs"]);

    rerender(
      <Harness
        onSnooze={vi.fn()}
        onRhythm={vi.fn()}
        onBulkSnooze={vi.fn()}
        onBulkRhythm={vi.fn()}
        onBulkDone={vi.fn()}
        onBulkRead={vi.fn()}
        onBulkForceSync={onBulkForceSync}
        syncingRepoIds={new Set(["acme--web"])}
      />
    );
    expect(screen.getByRole("status", { name: "Syncing acme/web" })).toBeInTheDocument();
    fireEvent.contextMenu(row("acme/web"));
    const busyMenu = screen.getByRole("menu", { name: "Actions for 2 repositories" });
    expect(within(busyMenu).getByRole("menuitem", { name: "Syncing…" })).toBeDisabled();
  });
});

describe("CommandPalette repository filtering", () => {
  test("offers a sidebar-list handoff after the repo hits without stealing Enter", async () => {
    installFetch();
    renderPalette();
    act(() => {
      useUIStore.getState().openPalette();
    });
    const input = await screen.findByRole("combobox");
    fireEvent.change(input, { target: { value: "acme" } });

    const handoff = await screen.findByRole("option", {
      name: /Filter repository list to/,
    });
    expect(handoff).toBeInTheDocument();

    // The top hit keeps Enter: a thread still opens in the drawer.
    const options = screen.getAllByRole("option");
    expect(options[0]).toHaveTextContent("Fix flaky login redirect");

    fireEvent.click(handoff);
    await waitFor(() => {
      expect(useUIStore.getState().paletteOpen).toBe(false);
    });
    expect(useUIStore.getState().repoListFilter).toBe("acme");
  });

  test("repo: scopes the palette to repos only", async () => {
    installFetch();
    renderPalette();
    act(() => {
      useUIStore.getState().openPalette();
    });
    const input = await screen.findByRole("combobox");
    fireEvent.change(input, { target: { value: "repo:acme" } });

    await waitFor(() => {
      expect(screen.queryByRole("option", { name: /Fix flaky/ })).not.toBeInTheDocument();
    });
    expect(screen.getByRole("option", { name: /acme\/web/ })).toBeInTheDocument();
    expect(screen.getByText("repo: repos only")).toBeInTheDocument();
  });

  test("repo rows offer Select, not Filter", async () => {
    installFetch();
    renderPalette();
    act(() => {
      useUIStore.getState().openPalette();
    });
    const input = await screen.findByRole("combobox");
    fireEvent.change(input, { target: { value: "repo:acme" } });

    const row = await screen.findByRole("option", { name: /acme\/web/ });
    expect(row).toHaveTextContent("Select this repo");
    expect(row).toHaveTextContent("Select");
    expect(row).not.toHaveTextContent("Filter");
  });

  test("bg#862 finds the thread instead of scoping", async () => {
    installFetch();
    renderPalette();
    act(() => {
      useUIStore.getState().openPalette();
    });
    const input = await screen.findByRole("combobox");
    fireEvent.change(input, { target: { value: "bg#862" } });

    // No repo scope: the PR-number query finds its thread.
    expect(
      await screen.findByRole("option", { name: /release bg 0\.92 \(#862\)/ })
    ).toBeInTheDocument();
    expect(screen.queryByText(/repos only/)).not.toBeInTheDocument();
  });

  test("scope tabs toggle between all results and repos only", async () => {
    installFetch();
    renderPalette();
    act(() => {
      useUIStore.getState().openPalette();
    });
    const input = (await screen.findByRole("combobox")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "acme" } });
    await screen.findByRole("option", { name: /Fix flaky login redirect/ });

    const reposTab = screen.getByRole("button", { name: /^Repos/ });
    expect(reposTab).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(reposTab);

    expect(input.value).toBe("repo:acme");
    expect(screen.getByRole("button", { name: /^Repos/ })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    expect(screen.queryByRole("option", { name: /Fix flaky/ })).not.toBeInTheDocument();
    expect(screen.getByText("repo: repos only")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^All/ }));
    expect(input.value).toBe("acme");
    await screen.findByRole("option", { name: /Fix flaky login redirect/ });
  });

  test("Shift+Enter on a thread filters the inbox to its repo", async () => {
    installFetch();
    renderPalette();
    act(() => {
      useUIStore.getState().openPalette();
    });
    const input = await screen.findByRole("combobox");
    fireEvent.change(input, { target: { value: "flaky" } });

    await screen.findByRole("option", { name: /Fix flaky login redirect/ });
    // The active thread names both actions: Enter opens, Shift+Enter filters.
    expect(screen.getByText("Open", { exact: false })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });

    expect(historyMock).toHaveBeenCalledWith("/?repo=acme--web", "push");
    expect(pushMock).not.toHaveBeenCalled();
  });

  test("from another page, Shift+Enter navigates to the filtered inbox", async () => {
    route.pathname = "/repos";
    installFetch();
    renderPalette();
    act(() => {
      useUIStore.getState().openPalette();
    });
    const input = await screen.findByRole("combobox");
    fireEvent.change(input, { target: { value: "flaky" } });
    await screen.findByRole("option", { name: /Fix flaky login redirect/ });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });

    expect(pushMock).toHaveBeenCalledWith("/?repo=acme--web");
    expect(historyMock).not.toHaveBeenCalled();
  });

  test("typing the qualifier suggests it GitHub-style and Enter completes it", async () => {
    installFetch();
    renderPalette();
    act(() => {
      useUIStore.getState().openPalette();
    });
    const input = (await screen.findByRole("combobox")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "r" } });

    const syntax = await screen.findByRole("option", { name: /^repo:/ });
    expect(syntax).toHaveTextContent("Search only repositories");
    fireEvent.keyDown(input, { key: "Enter" });

    expect(input.value).toBe("repo:");
    expect(useUIStore.getState().paletteOpen).toBe(true);
  });

  test("Syntax tips closes the palette and opens help", async () => {
    installFetch();
    renderPalette();
    act(() => {
      useUIStore.getState().openPalette();
    });
    await screen.findByRole("combobox");

    fireEvent.click(screen.getByRole("button", { name: "Syntax tips" }));

    await waitFor(() => {
      expect(useUIStore.getState().paletteOpen).toBe(false);
    });
    expect(useUIStore.getState().helpOpen).toBe(true);
  });

  test("typing filter shows dimensions with current values; Repository drills into repos", async () => {
    installFetch();
    renderPalette();
    act(() => {
      useUIStore.getState().openPalette();
    });
    const input = (await screen.findByRole("combobox")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "filter" } });

    const repo = await screen.findByRole("option", { name: /^Repository/ });
    expect(repo).toHaveTextContent("Currently: All repositories");
    expect(
      screen.getByRole("option", { name: /^Type/ })
    ).toHaveTextContent("Currently: All types");
    expect(
      screen.getByRole("option", { name: /^State/ })
    ).toHaveTextContent("Currently: Unread");
    expect(
      screen.getByRole("option", { name: /^Age/ })
    ).toHaveTextContent("Currently: All time");

    fireEvent.click(repo);
    expect(input.value).toBe("repo:");
    expect(screen.getByRole("button", { name: /^Repos/ })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
  });

  test("type: lists server types and filters the inbox preserving other filters", async () => {
    installFetch();
    renderPalette();
    act(() => {
      useUIStore.getState().openPalette();
    });
    const input = await screen.findByRole("combobox");
    fireEvent.change(input, { target: { value: "type:rel" } });

    fireEvent.click(await screen.findByRole("option", { name: /^Release/ }));
    expect(historyMock).toHaveBeenCalledWith("/?type=release", "push");
    expect(pushMock).not.toHaveBeenCalled();
  });

  test("state: and age: scopes filter the inbox too", async () => {
    installFetch();
    renderPalette();
    act(() => {
      useUIStore.getState().openPalette();
    });
    const input = await screen.findByRole("combobox");

    fireEvent.change(input, { target: { value: "state:don" } });
    fireEvent.click(await screen.findByRole("option", { name: /^Done/ }));
    expect(historyMock).toHaveBeenCalledWith("/?state=done", "push");
    expect(pushMock).not.toHaveBeenCalled();

    act(() => {
      useUIStore.getState().openPalette();
    });
    const reopened = await screen.findByRole("combobox");
    fireEvent.change(reopened, { target: { value: "age:7" } });
    fireEvent.click(await screen.findByRole("option", { name: /Last 7 days/ }));
    expect(historyMock).toHaveBeenCalledWith("/?age=7d", "push");
    expect(pushMock).not.toHaveBeenCalled();

    // Picking a different age from the palette replaces the active one.
    window.history.replaceState({}, "", "/?age=7d");
    act(() => {
      useUIStore.getState().openPalette();
    });
    const replaced = await screen.findByRole("combobox");
    fireEvent.change(replaced, { target: { value: "age:24" } });
    fireEvent.click(await screen.findByRole("option", { name: /Last 24 hours/ }));
    expect(historyMock).toHaveBeenCalledWith("/?age=24h", "push");
    expect(pushMock).not.toHaveBeenCalled();
    window.history.replaceState({}, "", "/");
  });

  test("Types tab scopes an empty query to type values", async () => {
    installFetch();
    renderPalette();
    act(() => {
      useUIStore.getState().openPalette();
    });
    const input = (await screen.findByRole("combobox")) as HTMLInputElement;

    fireEvent.click(screen.getByRole("button", { name: /^Types/ }));
    expect(input.value).toBe("type:");
    expect(await screen.findByRole("option", { name: /^Release/ })).toBeInTheDocument();
  });
});

function rowShell(name: string) {
  return row(name).parentElement as HTMLElement;
}

describe("FilterSidebar previews, undo, and list keys", () => {
  test("holding Shift over a row previews the range it would select", () => {
    render(<Harness initialRepos={["acme--web"]} />);
    fireEvent.mouseEnter(row("acme/api"), { shiftKey: true });
    expect(rowShell("other/docs")).toHaveAttribute("data-preview", "add");
    expect(rowShell("acme/api")).toHaveAttribute("data-preview", "add");
    expect(rowShell("acme/web")).not.toHaveAttribute("data-preview");
    expect(screen.getByText("→ 3")).toBeInTheDocument();
    // Nothing changes until the click.
    expect(selectedRepos()).toEqual(["acme/web"]);
  });

  test("the preview follows the modifier keys and the pointer", () => {
    render(<Harness initialRepos={["acme--web", "other--docs"]} />);
    fireEvent.mouseEnter(row("other/docs"));
    expect(rowShell("other/docs")).not.toHaveAttribute("data-preview");
    fireEvent.keyDown(window, { key: "Meta", metaKey: true });
    expect(rowShell("other/docs")).toHaveAttribute("data-preview", "remove");
    fireEvent.keyUp(window, { key: "Meta", metaKey: false });
    expect(rowShell("other/docs")).not.toHaveAttribute("data-preview");
    fireEvent.keyDown(window, { key: "Meta", metaKey: true });
    fireEvent.mouseLeave(row("other/docs"));
    expect(rowShell("other/docs")).not.toHaveAttribute("data-preview");
  });

  test("a plain click that wipes a multi-selection can be undone", () => {
    render(<Harness initialRepos={["acme--web", "other--docs", "acme--api"]} />);
    fireEvent.click(row("other/docs"));
    expect(selectedRepos()).toEqual(["other/docs"]);
    fireEvent.click(screen.getByRole("button", { name: "Undo: restore 3 repositories" }));
    expect(selectedRepos()).toEqual(["acme/web", "other/docs", "acme/api"]);
    expect(screen.queryByRole("button", { name: /^Undo/ })).not.toBeInTheDocument();
  });

  test("Cmd+Z in the sidebar undoes a cleared selection", () => {
    render(<Harness initialRepos={["acme--web", "other--docs"]} />);
    fireEvent.click(screen.getByRole("button", { name: "Clear repository selection" }));
    expect(selectedRepos()).toEqual([]);
    expect(screen.getByText("Selection cleared")).toBeInTheDocument();
    fireEvent.keyDown(row("acme/web"), { key: "z", metaKey: true });
    expect(selectedRepos()).toEqual(["acme/web", "other/docs"]);
  });

  test("dropping a single row offers no undo", () => {
    render(<Harness initialRepos={["acme--web", "other--docs"]} />);
    fireEvent.click(box("acme/web"));
    expect(selectedRepos()).toEqual(["other/docs"]);
    expect(screen.queryByRole("button", { name: /^Undo/ })).not.toBeInTheDocument();
  });

  test("undo expires after ten seconds", () => {
    vi.useFakeTimers();
    try {
      render(<Harness initialRepos={["acme--web", "other--docs"]} />);
      fireEvent.click(row("acme/api"));
      expect(screen.getByRole("button", { name: /^Undo/ })).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(screen.queryByRole("button", { name: /^Undo/ })).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  test("the undo countdown pauses while the pointer is on the bar", () => {
    vi.useFakeTimers();
    try {
      render(<Harness initialRepos={["acme--web", "other--docs"]} />);
      fireEvent.click(row("acme/api"));
      const undo = screen.getByRole("button", { name: /^Undo/ });
      act(() => {
        vi.advanceTimersByTime(4_000);
      });
      fireEvent.mouseEnter(undo);
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      expect(screen.getByRole("button", { name: /^Undo/ })).toBeInTheDocument();
      fireEvent.mouseLeave(undo);
      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(screen.getByRole("button", { name: /^Undo/ })).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(1_500);
      });
      expect(screen.queryByRole("button", { name: /^Undo/ })).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  test("the undo countdown stays paused while Undo keeps focus", () => {
    vi.useFakeTimers();
    try {
      render(<Harness initialRepos={["acme--web", "other--docs"]} />);
      fireEvent.click(row("acme/api"));
      const undo = screen.getByRole("button", { name: /^Undo/ });
      act(() => undo.focus());
      fireEvent.mouseEnter(undo);
      fireEvent.mouseLeave(undo);
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      expect(screen.getByRole("button", { name: /^Undo/ })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  test("plain hover previews nothing until a modifier is pressed", () => {
    render(<Harness initialRepos={["acme--web"]} />);
    fireEvent.mouseEnter(row("acme/api"));
    expect(document.querySelector("[data-preview]")).toBeNull();
    fireEvent.keyDown(window, { key: "Shift", shiftKey: true });
    expect(rowShell("other/docs")).toHaveAttribute("data-preview", "add");
    fireEvent.mouseLeave(row("acme/api"));
    expect(document.querySelector("[data-preview]")).toBeNull();
  });

  test("Escape on a row clears the list, then falls through when empty", () => {
    const onRepos = vi.fn();
    render(<Harness initialRepos={["acme--web"]} onRepos={onRepos} />);
    fireEvent.keyDown(row("acme/web"), { key: "Escape" });
    expect(onRepos).toHaveBeenLastCalledWith([]);
    const outer = vi.fn();
    window.addEventListener("keydown", outer);
    try {
      fireEvent.keyDown(row("acme/web"), { key: "Escape" });
      expect(outer).toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", outer);
    }
  });

  test("Cmd+A selects every visible row of that list only", () => {
    render(<Harness initialTypes={["mention"]} />);
    fireEvent.keyDown(row("acme/web"), { key: "a", metaKey: true });
    expect(selectedRepos()).toEqual(["acme/web", "other/docs", "acme/api"]);
    expect(row("Mention")).toHaveAttribute("aria-pressed", "true");
  });

  test("Home and End jump to the ends of the list", () => {
    render(<Harness />);
    row("other/docs").focus();
    fireEvent.keyDown(row("other/docs"), { key: "End" });
    expect(row("acme/api")).toHaveFocus();
    fireEvent.keyDown(row("acme/api"), { key: "Home", shiftKey: true });
    expect(row("acme/web")).toHaveFocus();
    expect(selectedRepos()).toEqual(["acme/web", "other/docs", "acme/api"]);
  });

  test("Shift+Down with nothing selected takes the row it started on", () => {
    render(<Harness />);
    row("acme/web").focus();
    fireEvent.keyDown(row("acme/web"), { key: "ArrowDown", shiftKey: true });
    expect(selectedRepos()).toEqual(["acme/web", "other/docs"]);
  });

  test("fast Shift+Down repeats build on the update still in flight", () => {
    // The page applies filters through the router, so the prop can lag.
    const sent: string[][] = [];
    function Deferred() {
      const [repos, setRepos] = React.useState<string[]>([]);
      const queue = React.useRef<string[] | null>(null);
      React.useEffect(() => {
        flush = () => {
          if (queue.current) setRepos(queue.current);
        };
      });
      return (
        <FilterSidebar
          types={selectableTypes}
          repos={repoFacets}
          activeType={[]}
          activeRepo={repos}
          onTypesChange={() => {}}
          onReposChange={(next) => {
            sent.push(next);
            queue.current = next;
          }}
        />
      );
    }
    let flush = () => {};
    render(<Deferred />);
    row("acme/web").focus();
    fireEvent.keyDown(row("acme/web"), { key: "ArrowDown", shiftKey: true });
    fireEvent.keyDown(row("other/docs"), { key: "ArrowDown", shiftKey: true });
    expect(sent.at(-1)).toEqual(["acme--web", "other--docs", "acme--api"]);
    act(() => flush());
    fireEvent.keyDown(row("acme/api"), { key: "ArrowUp", shiftKey: true });
    expect(sent.at(-1)).toEqual(["acme--web", "other--docs"]);
  });

  /** Sidebar whose repo prop only changes when the test delivers a value. */
  function routed(initial: string[] = []) {
    const sent: string[][] = [];
    let deliver: (next: string[]) => void = () => {};
    function Routed() {
      const [repos, setRepos] = React.useState<string[]>(initial);
      deliver = (next) => act(() => setRepos(next));
      return (
        <FilterSidebar
          types={selectableTypes}
          repos={repoFacets}
          activeType={[]}
          activeRepo={repos}
          onTypesChange={() => {}}
          onReposChange={(next) => sent.push(next)}
        />
      );
    }
    render(<Routed />);
    return { sent, deliver: (next: string[]) => deliver(next) };
  }

  test("a cleared selection is not revived by the next toggle", () => {
    const { sent, deliver } = routed();
    fireEvent.click(row("acme/web"));
    deliver(["acme--web"]);
    // "All" (or Clear, Undo, the palette) changes the filter elsewhere.
    deliver([]);
    fireEvent.click(box("other/docs"));
    expect(sent.at(-1)).toEqual(["other--docs"]);
  });

  test("an intermediate router update keeps the range anchor", () => {
    const { sent, deliver } = routed();
    row("acme/web").focus();
    fireEvent.keyDown(row("acme/web"), { key: "ArrowDown", shiftKey: true });
    fireEvent.keyDown(row("other/docs"), { key: "ArrowDown", shiftKey: true });
    deliver(["acme--web", "other--docs"]);
    deliver(["acme--web", "other--docs", "acme--api"]);
    fireEvent.keyDown(row("acme/api"), { key: "ArrowUp", shiftKey: true });
    expect(sent.at(-1)).toEqual(["acme--web", "other--docs"]);
  });

  test("a gesture between router updates builds on the newest selection", () => {
    const { sent, deliver } = routed();
    row("acme/web").focus();
    fireEvent.keyDown(row("acme/web"), { key: "ArrowDown", shiftKey: true });
    fireEvent.keyDown(row("other/docs"), { key: "ArrowDown", shiftKey: true });
    deliver(["acme--web", "other--docs"]);
    fireEvent.keyDown(row("acme/api"), { key: "ArrowUp", shiftKey: true });
    expect(sent.at(-1)).toEqual(["acme--web", "other--docs"]);
  });

  test("Clear from the keyboard hands focus to Undo", () => {
    render(<Harness initialRepos={["acme--web", "other--docs"]} />);
    const clear = screen.getByRole("button", { name: "Clear repository selection" });
    act(() => clear.focus());
    // Enter/Space activation fires a click with detail 0.
    fireEvent.click(clear, { detail: 0 });
    expect(screen.getByRole("button", { name: /^Undo/ })).toHaveFocus();
  });

  test("Clear from the keyboard with nothing to undo focuses All repositories", () => {
    render(<Harness initialRepos={["acme--web"]} />);
    const clear = screen.getByRole("button", { name: "Clear repository selection" });
    act(() => clear.focus());
    fireEvent.click(clear, { detail: 0 });
    expect(screen.getByRole("button", { name: "Show all repositories" })).toHaveFocus();
  });

  test("a pointer Clear leaves focus alone", () => {
    render(<Harness initialRepos={["acme--web", "other--docs"]} />);
    const search = screen.getByRole("searchbox", { name: "Filter repositories" });
    act(() => search.focus());
    fireEvent.click(screen.getByRole("button", { name: "Clear repository selection" }), {
      detail: 1,
    });
    expect(screen.getByRole("button", { name: /^Undo/ })).toBeInTheDocument();
    expect(search).toHaveFocus();
  });

  test("a keyboard Clear does not take focus back once the user moved on", () => {
    const { deliver } = routed(["acme--web", "other--docs"]);
    const clear = screen.getByRole("button", { name: "Clear repository selection" });
    act(() => clear.focus());
    fireEvent.click(clear, { detail: 0 });
    // Tab to the search box before the route shows the cleared selection.
    const search = screen.getByRole("searchbox", { name: "Filter repositories" });
    act(() => search.focus());
    deliver([]);
    expect(screen.getByRole("button", { name: /^Undo/ })).toBeInTheDocument();
    expect(search).toHaveFocus();
  });

  test("the undo countdown starts when Undo appears, not at the click", () => {
    vi.useFakeTimers();
    try {
      const { deliver } = routed(["acme--web", "other--docs"]);
      fireEvent.click(screen.getByRole("button", { name: "Clear repository selection" }), {
        detail: 1,
      });
      // The route is slow: nothing to undo yet, and the clock is not running.
      act(() => {
        vi.advanceTimersByTime(12_000);
      });
      expect(screen.queryByRole("button", { name: /^Undo/ })).not.toBeInTheDocument();
      deliver([]);
      expect(screen.getByRole("button", { name: /^Undo/ })).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(9_000);
      });
      expect(screen.getByRole("button", { name: /^Undo/ })).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(1_500);
      });
      expect(screen.queryByRole("button", { name: /^Undo/ })).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  test("undo restores the selection a click replaced before the route caught up", () => {
    const { sent, deliver } = routed();
    fireEvent.click(row("acme/web"));
    fireEvent.click(row("other/docs"), { metaKey: true });
    // The filter still shows All; the click replaces the pending two rows.
    fireEvent.click(row("acme/api"));
    expect(sent.at(-1)).toEqual(["acme--api"]);
    deliver(["acme--api"]);
    fireEvent.click(screen.getByRole("button", { name: "Undo: restore 2 repositories" }));
    expect(sent.at(-1)).toEqual(["acme--web", "other--docs"]);
  });

  test("undo is retired once the list moves on, and does not come back", () => {
    const { deliver } = routed(["acme--web", "acme--api"]);
    fireEvent.click(row("other/docs"));
    deliver(["other--docs"]);
    expect(screen.getByRole("button", { name: /^Undo/ })).toBeInTheDocument();
    // Another entry point (the palette, a thread menu) picks something else,
    // then lands back on the same row.
    deliver(["acme--web"]);
    expect(screen.queryByRole("button", { name: /^Undo/ })).not.toBeInTheDocument();
    deliver(["other--docs"]);
    expect(screen.queryByRole("button", { name: /^Undo/ })).not.toBeInTheDocument();
  });

  test("the preview and the next click agree after an intermediate router update", () => {
    const { sent, deliver } = routed();
    fireEvent.click(row("acme/web"), { metaKey: true });
    fireEvent.click(row("other/docs"), { metaKey: true });
    fireEvent.mouseEnter(row("acme/api"), { metaKey: true });
    // The route shows the first selection while the second is still on its way.
    deliver(["acme--web"]);
    expect(screen.getByText("→ 3")).toBeInTheDocument();
    fireEvent.click(row("acme/api"), { metaKey: true });
    expect(sent.at(-1)).toEqual(["acme--web", "other--docs", "acme--api"]);
  });

  test("an outside change drops the range anchor even if the selection comes back", () => {
    const { sent, deliver } = routed();
    fireEvent.click(row("acme/web"));
    deliver(["acme--web"]);
    fireEvent.click(row("acme/api"), { metaKey: true });
    deliver(["acme--web", "acme--api"]);
    // The palette picks docs, then puts the same two back.
    deliver(["other--docs"]);
    deliver(["acme--web", "acme--api"]);
    fireEvent.click(row("acme/web"), { shiftKey: true });
    expect(sent.at(-1)).toEqual(["acme--web", "acme--api"]);
  });

  test("a toggle right after Clear builds on the cleared selection", () => {
    const { sent } = routed(["acme--web"]);
    fireEvent.click(screen.getByRole("button", { name: "Clear repository selection" }), {
      detail: 1,
    });
    fireEvent.click(row("other/docs"), { metaKey: true });
    expect(sent).toEqual([[], ["other--docs"]]);
  });

  test("an undo still waiting for the route is retired by an outside change", () => {
    const { deliver } = routed(["acme--web", "other--docs", "acme--api"]);
    fireEvent.click(row("acme/web"));
    // The palette replaces the selection before the route shows the click,
    // and later lands on the same row.
    deliver(["other--docs"]);
    deliver(["acme--web"]);
    expect(screen.queryByRole("button", { name: /^Undo/ })).not.toBeInTheDocument();
  });

  test("pressing Clear with the pointer does not take focus", () => {
    render(<Harness initialRepos={["acme--web", "other--docs"]} />);
    const clear = screen.getByRole("button", { name: "Clear repository selection" });
    // fireEvent returns false when the default (focusing the button) was prevented.
    expect(fireEvent.mouseDown(clear)).toBe(false);
  });

  test("a full pointer click on Clear keeps focus in the search box", async () => {
    // user-event runs the whole pointer sequence and, like a browser, moves
    // focus on press unless the press is default-prevented.
    const user = userEvent.setup();
    render(<Harness initialRepos={["acme--web", "other--docs"]} />);
    const search = screen.getByRole("searchbox", { name: "Filter repositories" });
    await user.click(search);
    expect(search).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Clear repository selection" }));
    expect(selectedRepos()).toEqual([]);
    expect(screen.getByRole("button", { name: /^Undo/ })).toBeInTheDocument();
    expect(search).toHaveFocus();
  });

  test("Escape clears a selection the route has not shown yet", () => {
    const { sent } = routed();
    fireEvent.click(row("acme/web"));
    expect(sent.at(-1)).toEqual(["acme--web"]);
    const esc = fireEvent.keyDown(row("acme/web"), { key: "Escape" });
    expect(esc).toBe(false);
    expect(sent.at(-1)).toEqual([]);
  });

  test("a second modifier click on the hovered row sees the first one in its preview", () => {
    const { sent } = routed();
    fireEvent.mouseEnter(row("acme/api"), { metaKey: true });
    expect(rowShell("acme/api")).toHaveAttribute("data-preview", "add");
    fireEvent.click(row("acme/api"), { metaKey: true });
    // The route has not rendered the first click; the preview must still flip.
    expect(rowShell("acme/api")).toHaveAttribute("data-preview", "remove");
    fireEvent.click(row("acme/api"), { metaKey: true });
    expect(sent).toEqual([["acme--api"], []]);
  });

  test("the preview diffs against the pending selection, not the rendered one", () => {
    routed();
    fireEvent.click(row("acme/web"));
    // Held over the row the route has not shown as selected yet.
    fireEvent.mouseEnter(row("acme/web"), { metaKey: true });
    expect(rowShell("acme/web")).toHaveAttribute("data-preview", "remove");
    expect(screen.getByText("→ 0")).toBeInTheDocument();
  });

  test("Undo after Escape waits for the route to show the clear itself", () => {
    const { sent, deliver } = routed();
    fireEvent.click(row("acme/web"));
    fireEvent.click(row("other/docs"), { metaKey: true });
    fireEvent.keyDown(row("other/docs"), { key: "Escape" });
    expect(sent.at(-1)).toEqual([]);
    // The old [] render is not the clear being shown.
    expect(screen.queryByRole("button", { name: /^Undo/ })).not.toBeInTheDocument();
    deliver(["acme--web"]);
    expect(screen.queryByRole("button", { name: /^Undo/ })).not.toBeInTheDocument();
    deliver([]);
    expect(screen.getByRole("button", { name: "Undo: restore 2 repositories" })).toBeInTheDocument();
  });

  test("the All row takes the list keys: arrows, Escape, and Cmd+A", () => {
    render(<Harness initialRepos={["acme--web"]} />);
    const all = screen.getByRole("button", { name: "Show all repositories" });
    act(() => all.focus());
    fireEvent.keyDown(all, { key: "Escape" });
    expect(selectedRepos()).toEqual([]);
    expect(all).toHaveFocus();
    fireEvent.keyDown(all, { key: "a", metaKey: true });
    expect(selectedRepos()).toEqual(["acme/web", "other/docs", "acme/api"]);
    const down = fireEvent.keyDown(all, { key: "ArrowDown" });
    expect(down).toBe(false);
    expect(row("acme/web")).toHaveFocus();
    act(() => all.focus());
    fireEvent.keyDown(all, { key: "End" });
    expect(row("acme/api")).toHaveFocus();
  });

  test("clicking the shown row in the Quiet view still reports, to leave Quiet", () => {
    const onRepos = vi.fn();
    render(<Harness initialRepos={["acme--web"]} onRepos={onRepos} quietActive />);
    fireEvent.click(row("acme/web"));
    expect(onRepos).toHaveBeenCalledWith(["acme--web"]);
    fireEvent.keyDown(row("acme/web"), { key: "Enter" });
    expect(onRepos).toHaveBeenCalledTimes(2);
  });

  test("Shift+Down on a row's actions button stays in the sidebar", () => {
    const outer = vi.fn();
    render(<Harness onSnooze={vi.fn()} />);
    const trigger = screen.getByRole("button", { name: "Actions for acme/web" });
    trigger.focus();
    window.addEventListener("keydown", outer);
    try {
      fireEvent.keyDown(trigger, { key: "ArrowDown", shiftKey: true });
    } finally {
      window.removeEventListener("keydown", outer);
    }
    expect(outer).not.toHaveBeenCalled();
    expect(row("other/docs")).toHaveFocus();
    expect(selectedRepos()).toEqual(["acme/web", "other/docs"]);
  });

  test("macOS Ctrl+click on the checkbox toggles once", () => {
    render(<Harness />);
    fireEvent.contextMenu(box("acme/web"), { ctrlKey: true, button: 0 });
    fireEvent.click(box("acme/web"), { ctrlKey: true });
    expect(selectedRepos()).toEqual(["acme/web"]);
  });

  test("one selected row hints at the add gesture", () => {
    render(<Harness initialRepos={["acme--web"]} />);
    expect(screen.getByText("⌘-click to add more")).toBeInTheDocument();
  });

  test("type filters get their own clear and undo", () => {
    render(<Harness initialTypes={["mention", "pr"]} />);
    fireEvent.click(screen.getByRole("button", { name: "Clear type filters" }));
    fireEvent.click(screen.getByRole("button", { name: "Undo: restore 2 filters" }));
    expect(row("Mention")).toHaveAttribute("aria-pressed", "true");
  });
});
