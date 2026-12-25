import * as React from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { FilterSidebar, type RepoFacet } from "@/components/inbox/filter-sidebar";
import { DigestSection } from "@/components/inbox/digest-section";
import InboxPage from "@/app/page";
import { resetUIStore } from "@/lib/ui-store";
import { renderWithQuery } from "./support/render-with-query";

const nav = vi.hoisted(() => ({
  params: new URLSearchParams(""),
  replace: vi.fn(),
  push: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => nav.params,
  useRouter: () => ({ replace: nav.replace, push: nav.push }),
  usePathname: () => "/",
}));

const NOW = Date.parse("2026-06-15T12:00:00Z");

beforeEach(() => {
  nav.params = new URLSearchParams("");
  localStorage.clear();
  sessionStorage.clear();
  resetUIStore();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const baseRepos: RepoFacet[] = [
  {
    id: "acme--web",
    fullName: "acme/web",
    main: 3,
    quiet: 0,
    pending: 3,
    unread: 3,
    isSnoozed: false,
    pinned: true,
    rhythm: "immediate",
  },
  {
    id: "acme--api",
    fullName: "acme/api",
    main: 2,
    quiet: 0,
    pending: 2,
    unread: 2,
    isSnoozed: false,
    pinned: false,
    rhythm: "immediate",
  },
  {
    id: "acme--mobile",
    fullName: "acme/mobile",
    main: 0,
    quiet: 4,
    pending: 4,
    unread: 4,
    isSnoozed: true,
    pinned: true,
    rhythm: "weekly",
  },
  {
    id: "acme--empty-pin",
    fullName: "acme/empty-pin",
    main: 0,
    quiet: 0,
    pending: 0,
    unread: 0,
    isSnoozed: false,
    pinned: true,
    rhythm: "immediate",
  },
];

describe("FilterSidebar pinned repositories", () => {
  test("lists non-snoozed pinned repos in their own section above Repositories and omits zero-count pinned repos", () => {
    renderWithQuery(
      <FilterSidebar
        types={[{ value: "all", label: "All", count: 5 }]}
        activeType={[]}
        repos={baseRepos}
        activeRepo={[]}
        onTypesChange={vi.fn()}
        onReposChange={vi.fn()}
      />
    );

    const pinnedSection = screen.getByRole("region", { name: "Pinned repositories" });
    const repoSection = screen.getByRole("region", { name: "Repository filters" });
    const snoozedSection = screen.getByRole("region", { name: "Snoozed repositories" });

    // Pinned Repositories renders before Repositories in DOM order.
    expect(
      pinnedSection.compareDocumentPosition(repoSection) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    expect(
      within(pinnedSection).getByRole("button", { name: "Collapse pinned repositories" })
    ).toHaveTextContent("Pinned Repositories (1)");
    expect(
      within(pinnedSection).getByRole("button", { name: "Filter by acme/web" })
    ).toBeInTheDocument();
    expect(
      within(repoSection).queryByRole("button", { name: "Filter by acme/web" })
    ).not.toBeInTheDocument();
    expect(
      within(repoSection).getByRole("button", { name: "Filter by acme/api" })
    ).toBeInTheDocument();

    // Snoozed takes precedence over Pinned in the sidebar so no repo appears twice.
    expect(
      within(snoozedSection).getByRole("button", { name: "Filter by acme/mobile" })
    ).toBeInTheDocument();
    expect(
      within(pinnedSection).queryByRole("button", { name: "Filter by acme/mobile" })
    ).not.toBeInTheDocument();

    // Zero-count pinned repos stay hidden unless selected.
    expect(
      screen.queryByRole("button", { name: "Filter by acme/empty-pin" })
    ).not.toBeInTheDocument();

    // All repositories count still sums every repo's main count (3 + 2 = 5).
    expect(
      within(repoSection).getByRole("button", { name: "Show all repositories" })
    ).toHaveTextContent("5");
  });

  test("omits the Pinned Repositories section when nothing is pinned", () => {
    renderWithQuery(
      <FilterSidebar
        types={[{ value: "all", label: "All", count: 2 }]}
        activeType={[]}
        repos={baseRepos.map((r) => ({ ...r, pinned: false }))}
        activeRepo={[]}
        onTypesChange={vi.fn()}
        onReposChange={vi.fn()}
      />
    );

    expect(
      screen.queryByRole("region", { name: "Pinned repositories" })
    ).not.toBeInTheDocument();
  });

  test("collapses, expands, summarizes selection, and persists pinned section state", () => {
    renderWithQuery(
      <FilterSidebar
        types={[{ value: "all", label: "All", count: 5 }]}
        activeType={[]}
        repos={baseRepos}
        activeRepo={["acme--web"]}
        onTypesChange={vi.fn()}
        onReposChange={vi.fn()}
      />
    );

    const toggle = screen.getByRole("button", { name: "Collapse pinned repositories" });
    fireEvent.click(toggle);
    expect(
      screen.queryByRole("button", { name: "Filter by acme/web" })
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Expand pinned repositories" })
    ).toHaveTextContent("Pinned Repositories (1) · acme/web");
    expect(JSON.parse(localStorage.getItem("ghn:filter-sections") ?? "{}")).toMatchObject({
      pinned: true,
    });

    fireEvent.click(screen.getByRole("button", { name: "Expand pinned repositories" }));
    expect(screen.getByRole("button", { name: "Filter by acme/web" })).toBeInTheDocument();
  });

  test("repository search filters Pinned Repositories and hides the section when none match", () => {
    renderWithQuery(
      <FilterSidebar
        types={[{ value: "all", label: "All", count: 5 }]}
        activeType={[]}
        repos={baseRepos}
        activeRepo={[]}
        onTypesChange={vi.fn()}
        onReposChange={vi.fn()}
      />
    );

    const search = screen.getByRole("searchbox", { name: "Filter repositories" });
    fireEvent.change(search, { target: { value: "api" } });
    expect(
      screen.queryByRole("region", { name: "Pinned repositories" })
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Filter by acme/api" })).toBeInTheDocument();

    fireEvent.change(search, { target: { value: "web" } });
    expect(
      screen.getByRole("region", { name: "Pinned repositories" })
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Filter by acme/web" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Filter by acme/api" })
    ).not.toBeInTheDocument();
  });

  test("keyboard ArrowDown and Shift-click range cross from Pinned Repositories into Repositories", () => {
    const onReposChange = vi.fn();
    renderWithQuery(
      <FilterSidebar
        types={[{ value: "all", label: "All", count: 5 }]}
        activeType={[]}
        repos={baseRepos}
        activeRepo={["acme--web"]}
        onTypesChange={vi.fn()}
        onReposChange={onReposChange}
      />
    );

    const web = screen.getByRole("button", { name: "Filter by acme/web" });
    const api = screen.getByRole("button", { name: "Filter by acme/api" });
    act(() => web.focus());
    fireEvent.keyDown(web, { key: "ArrowDown" });
    expect(api).toHaveFocus();

    // Shift-click on api extends the selection from pinned web to regular api.
    fireEvent.click(api, { shiftKey: true });
    expect(onReposChange).toHaveBeenCalledWith(["acme--web", "acme--api"]);
  });

  test("All repositories ArrowDown moves down to regular repos and ArrowUp moves up to pinned repos", () => {
    renderWithQuery(
      <FilterSidebar
        types={[{ value: "all", label: "All", count: 5 }]}
        activeType={[]}
        repos={baseRepos}
        activeRepo={[]}
        onTypesChange={vi.fn()}
        onReposChange={vi.fn()}
      />
    );

    const all = screen.getByRole("button", { name: "Show all repositories" });
    const web = screen.getByRole("button", { name: "Filter by acme/web" });
    const api = screen.getByRole("button", { name: "Filter by acme/api" });
    const mobile = screen.getByRole("button", { name: "Filter by acme/mobile" });

    act(() => all.focus());
    fireEvent.keyDown(all, { key: "ArrowDown" });
    expect(api).toHaveFocus();

    act(() => all.focus());
    fireEvent.keyDown(all, { key: "ArrowUp" });
    expect(web).toHaveFocus();

    act(() => all.focus());
    fireEvent.keyDown(all, { key: "Home" });
    expect(web).toHaveFocus();

    act(() => all.focus());
    fireEvent.keyDown(all, { key: "End" });
    expect(mobile).toHaveFocus();

    // When Pinned Repositories is collapsed, ArrowUp stays put and ArrowDown still hits regular repos.
    fireEvent.click(screen.getByRole("button", { name: "Collapse pinned repositories" }));
    act(() => all.focus());
    fireEvent.keyDown(all, { key: "ArrowUp" });
    expect(all).toHaveFocus();
    fireEvent.keyDown(all, { key: "ArrowDown" });
    expect(api).toHaveFocus();
  });

  test("single-repo menu offers Pin/Unpin and bulk menu offers Pin all, Unpin all, or split counts", async () => {
    const onPin = vi.fn();
    const onBulkPin = vi.fn();
    const commonProps = {
      types: [{ value: "all", label: "All", count: 5 }],
      activeType: [] as string[],
      repos: baseRepos,
      onTypesChange: vi.fn(),
      onReposChange: vi.fn(),
      onSnooze: vi.fn(),
      onRhythm: vi.fn(),
      onPin,
      onMarkAllDone: vi.fn(),
      onMarkAllRead: vi.fn(),
      onBulkSnooze: vi.fn(),
      onBulkRhythm: vi.fn(),
      onBulkPin,
      onBulkDone: vi.fn(),
      onBulkRead: vi.fn(),
    };

    const { rerender } = renderWithQuery(
      <FilterSidebar {...commonProps} activeRepo={[]} />
    );

    // Unpinned repo shows Pin.
    fireEvent.click(screen.getByRole("button", { name: "Actions for acme/api" }));
    const apiMenu = await screen.findByRole("menu", { name: "Actions for acme/api" });
    fireEvent.click(within(apiMenu).getByRole("menuitem", { name: "Pin" }));
    expect(onPin).toHaveBeenCalledWith("acme--api", true);

    // Pinned repo shows Unpin (including when snoozed).
    fireEvent.click(screen.getByRole("button", { name: "Actions for acme/web" }));
    const webMenu = await screen.findByRole("menu", { name: "Actions for acme/web" });
    fireEvent.click(within(webMenu).getByRole("menuitem", { name: "Unpin" }));
    expect(onPin).toHaveBeenCalledWith("acme--web", false);

    fireEvent.click(screen.getByRole("button", { name: "Actions for acme/mobile" }));
    const mobileMenu = await screen.findByRole("menu", { name: "Actions for acme/mobile" });
    fireEvent.click(within(mobileMenu).getByRole("menuitem", { name: "Unpin" }));
    expect(onPin).toHaveBeenCalledWith("acme--mobile", false);

    // Mixed bulk selection (web pinned, api unpinned) offers Pin (1) and Unpin (1).
    rerender(<FilterSidebar {...commonProps} activeRepo={["acme--web", "acme--api"]} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Actions for 2 repositories" })[0]!);
    const mixedMenu = await screen.findByRole("menu", { name: "Actions for 2 repositories" });
    fireEvent.click(within(mixedMenu).getByRole("menuitem", { name: "Pin (1)" }));
    expect(onBulkPin).toHaveBeenCalledWith(["acme--api"], true);

    fireEvent.click(screen.getAllByRole("button", { name: "Actions for 2 repositories" })[0]!);
    const mixedMenu2 = await screen.findByRole("menu", { name: "Actions for 2 repositories" });
    fireEvent.click(within(mixedMenu2).getByRole("menuitem", { name: "Unpin (1)" }));
    expect(onBulkPin).toHaveBeenCalledWith(["acme--web"], false);

    // All-pinned bulk selection (web and mobile) offers Unpin all.
    rerender(<FilterSidebar {...commonProps} activeRepo={["acme--web", "acme--mobile"]} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Actions for 2 repositories" })[0]!);
    const allPinnedMenu = await screen.findByRole("menu", { name: "Actions for 2 repositories" });
    expect(
      within(allPinnedMenu).queryByRole("menuitem", { name: /^Pin/ })
    ).not.toBeInTheDocument();
    fireEvent.click(within(allPinnedMenu).getByRole("menuitem", { name: "Unpin all" }));
    expect(onBulkPin).toHaveBeenCalledWith(["acme--web", "acme--mobile"], false);

    // All-unpinned bulk selection offers Pin all.
    const twoUnpinned = baseRepos.map((r) => ({ ...r, pinned: false }));
    rerender(
      <FilterSidebar
        {...commonProps}
        repos={twoUnpinned}
        activeRepo={["acme--web", "acme--api"]}
      />
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Actions for 2 repositories" })[0]!);
    const allUnpinnedMenu = await screen.findByRole("menu", { name: "Actions for 2 repositories" });
    expect(
      within(allUnpinnedMenu).queryByRole("menuitem", { name: /^Unpin/ })
    ).not.toBeInTheDocument();
    fireEvent.click(within(allUnpinnedMenu).getByRole("menuitem", { name: "Pin all" }));
    expect(onBulkPin).toHaveBeenCalledWith(["acme--web", "acme--api"], true);
  });
});

describe("DigestSection pin action", () => {
  test("offers Pin and Unpin in the quiet repository row menu", async () => {
    const onPin = vi.fn();
    renderWithQuery(
      <DigestSection
        groups={[
          {
            repositoryId: "acme--slow",
            repositoryName: "acme/slow",
            rhythm: "weekly",
            nextDueAt: NOW + 86_400_000,
            nextDueLabel: "tomorrow",
            pendingCount: 2,
            unreadCount: 2,
            isSnoozed: false,
            pinned: false,
          },
        ]}
        onSnooze={vi.fn()}
        onPin={onPin}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Actions for acme/slow" }));
    const menu = await screen.findByRole("menu", { name: "Actions for acme/slow" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Pin" }));
    expect(onPin).toHaveBeenCalledWith("acme--slow", true);
  });
});

describe("InboxPage optimistic pin and rollback", () => {
  function inboxPayload(pinnedMap: Record<string, boolean>) {
    return {
      now: NOW,
      lastSyncAt: NOW,
      stale: false,
      queueDepth: 0,
      totalCount: 2,
      hasMore: false,
      nextCursor: null,
      mainFlow: [
        {
          id: "n_web",
          repositoryId: "acme--web",
          repositoryName: "acme/web",
          subject: "Web notification",
          reason: "mention",
          createdAt: NOW - 60_000,
          isRead: 0,
          isDone: 0,
          sourceUrl: "https://example.com/acme/web/issues/1",
          due: true,
          dueLabel: null,
          isWoke: false,
          wokeAt: null,
        },
        {
          id: "n_api",
          repositoryId: "acme--api",
          repositoryName: "acme/api",
          subject: "API notification",
          reason: "mention",
          createdAt: NOW - 120_000,
          isRead: 0,
          isDone: 0,
          sourceUrl: "https://example.com/acme/api/issues/2",
          due: true,
          dueLabel: null,
          isWoke: false,
          wokeAt: null,
        },
      ],
      collapsedSection: [],
      facets: {
        types: [{ value: "all", label: "All", count: 2 }],
        repos: [
          {
            id: "acme--web",
            fullName: "acme/web",
            main: 1,
            quiet: 0,
            pending: 1,
            unread: 1,
            snoozedUntil: null,
            isSnoozed: false,
            isWoke: false,
            wokeAt: null,
            pinned: Boolean(pinnedMap["acme--web"]),
            rhythm: "immediate",
          },
          {
            id: "acme--api",
            fullName: "acme/api",
            main: 1,
            quiet: 0,
            pending: 1,
            unread: 1,
            snoozedUntil: null,
            isSnoozed: false,
            isWoke: false,
            wokeAt: null,
            pinned: Boolean(pinnedMap["acme--api"]),
            rhythm: "immediate",
          },
        ],
      },
    };
  }

  test("pinning from the sidebar moves the repo optimistically and confirms with PATCH", async () => {
    const pinnedState: Record<string, boolean> = { "acme--web": false, "acme--api": false };
    const patchBodies: Array<{ id: string; body: unknown }> = [];
    let releasePatch: (() => void) | null = null;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("/api/sync/status")) {
          return Promise.resolve(
            Response.json({ connected: true, lastSyncAt: NOW, pollSecs: 60, stale: false })
          );
        }
        if (url.startsWith("/api/notifications")) {
          return Promise.resolve(Response.json(inboxPayload(pinnedState)));
        }
        if (url.startsWith("/api/repositories/") && init?.method === "PATCH") {
          const id = url.slice("/api/repositories/".length);
          const body = JSON.parse(String(init.body)) as { pinned?: boolean };
          patchBodies.push({ id, body });
          return new Promise<Response>((resolve) => {
            releasePatch = () => {
              if (typeof body.pinned === "boolean") pinnedState[id] = body.pinned;
              resolve(Response.json({ id, pinned: Boolean(body.pinned) }));
            };
          });
        }
        return Promise.resolve(Response.json({}));
      })
    );

    renderWithQuery(<InboxPage />);
    await screen.findByText("Web notification");
    expect(
      screen.queryByRole("region", { name: "Pinned repositories" })
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Actions for acme/web" }));
    const menu = await screen.findByRole("menu", { name: "Actions for acme/web" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Pin" }));

    // Optimistic update lands before PATCH resolves.
    const pinnedSection = await screen.findByRole("region", { name: "Pinned repositories" });
    expect(
      within(pinnedSection).getByRole("button", { name: "Filter by acme/web" })
    ).toBeInTheDocument();
    expect(patchBodies).toEqual([{ id: "acme--web", body: { pinned: true } }]);

    act(() => {
      releasePatch?.();
    });

    await waitFor(() => {
      const confirmed = screen.getByRole("region", { name: "Pinned repositories" });
      expect(
        within(confirmed).getByRole("button", { name: "Filter by acme/web" })
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Actions for acme/web" })
      ).not.toBeDisabled();
    });

    // Unpinning returns the repo to Repositories and hides the empty Pinned section.
    fireEvent.click(screen.getByRole("button", { name: "Actions for acme/web" }));
    const unpinMenu = await screen.findByRole("menu", { name: "Actions for acme/web" });
    fireEvent.click(within(unpinMenu).getByRole("menuitem", { name: "Unpin" }));

    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: "Pinned repositories" })
      ).not.toBeInTheDocument();
    });
    act(() => {
      releasePatch?.();
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Actions for acme/web" })
      ).not.toBeDisabled();
    });
    expect(patchBodies).toEqual([
      { id: "acme--web", body: { pinned: true } },
      { id: "acme--web", body: { pinned: false } },
    ]);
  });

  test("a failing single-repo pin rolls back and shows an error alert", async () => {
    const pinnedState: Record<string, boolean> = { "acme--web": false, "acme--api": false };
    let rejectPatch: (() => void) | null = null;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("/api/sync/status")) {
          return Promise.resolve(
            Response.json({ connected: true, lastSyncAt: NOW, pollSecs: 60, stale: false })
          );
        }
        if (url.startsWith("/api/notifications")) {
          return Promise.resolve(Response.json(inboxPayload(pinnedState)));
        }
        if (url.startsWith("/api/repositories/") && init?.method === "PATCH") {
          return new Promise<Response>((resolve) => {
            rejectPatch = () => resolve(Response.json({ error: "boom" }, { status: 500 }));
          });
        }
        return Promise.resolve(Response.json({}));
      })
    );

    renderWithQuery(<InboxPage />);
    await screen.findByText("Web notification");

    fireEvent.click(screen.getByRole("button", { name: "Actions for acme/web" }));
    const menu = await screen.findByRole("menu", { name: "Actions for acme/web" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Pin" }));

    await screen.findByRole("region", { name: "Pinned repositories" });
    act(() => {
      rejectPatch?.();
    });

    await waitFor(() => {
      expect(
        screen.queryByRole("region", { name: "Pinned repositories" })
      ).not.toBeInTheDocument();
      expect(
        screen.getByText("Pin change failed. Previous setting restored.")
      ).toBeInTheDocument();
    });
  });

  test("bulk pin succeeds cleanly and reports when all patches fail", async () => {
    const pinnedState: Record<string, boolean> = { "acme--web": false, "acme--api": false };
    let shouldFail = false;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("/api/sync/status")) {
          return Promise.resolve(
            Response.json({ connected: true, lastSyncAt: NOW, pollSecs: 60, stale: false })
          );
        }
        if (url.startsWith("/api/notifications")) {
          return Promise.resolve(Response.json(inboxPayload(pinnedState)));
        }
        if (url.startsWith("/api/repositories/") && init?.method === "PATCH") {
          const id = url.slice("/api/repositories/".length);
          const body = JSON.parse(String(init.body)) as { pinned?: boolean };
          if (shouldFail) {
            return Promise.resolve(Response.json({ error: "boom" }, { status: 500 }));
          }
          if (typeof body.pinned === "boolean") pinnedState[id] = body.pinned;
          return Promise.resolve(Response.json({ id, pinned: Boolean(body.pinned) }));
        }
        return Promise.resolve(Response.json({}));
      })
    );

    nav.params = new URLSearchParams("repo=acme--web,acme--api");
    renderWithQuery(<InboxPage />);
    await screen.findByText("Web notification");

    fireEvent.click(screen.getAllByRole("button", { name: "Actions for 2 repositories" })[0]!);
    const bulkMenu = await screen.findByRole("menu", { name: "Actions for 2 repositories" });
    fireEvent.click(within(bulkMenu).getByRole("menuitem", { name: "Pin all" }));

    await waitFor(() => {
      expect(screen.getByText("2 repositories pinned.")).toBeInTheDocument();
      const pinned = screen.getByRole("region", { name: "Pinned repositories" });
      expect(within(pinned).getByRole("button", { name: "Filter by acme/web" })).toBeInTheDocument();
      expect(within(pinned).getByRole("button", { name: "Filter by acme/api" })).toBeInTheDocument();
    });

    // Now fail bulk unpin for all selected repos.
    shouldFail = true;
    fireEvent.click(screen.getAllByRole("button", { name: "Actions for 2 repositories" })[0]!);
    const unpinMenu = await screen.findByRole("menu", { name: "Actions for 2 repositories" });
    fireEvent.click(within(unpinMenu).getByRole("menuitem", { name: "Unpin all" }));

    await waitFor(() => {
      expect(
        screen.getByText("Pin change failed. Previous setting restored.")
      ).toBeInTheDocument();
      const pinned = screen.getByRole("region", { name: "Pinned repositories" });
      expect(within(pinned).getByRole("button", { name: "Filter by acme/web" })).toBeInTheDocument();
      expect(within(pinned).getByRole("button", { name: "Filter by acme/api" })).toBeInTheDocument();
    });
  });

  test("bulk pin rolls back only failing repositories and reports the failure", async () => {
    const pinnedState: Record<string, boolean> = { "acme--web": false, "acme--api": false };
    const patchResolvers: Record<string, (ok: boolean) => void> = {};

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("/api/sync/status")) {
          return Promise.resolve(
            Response.json({ connected: true, lastSyncAt: NOW, pollSecs: 60, stale: false })
          );
        }
        if (url.startsWith("/api/notifications")) {
          return Promise.resolve(Response.json(inboxPayload(pinnedState)));
        }
        if (url.startsWith("/api/repositories/") && init?.method === "PATCH") {
          const id = url.slice("/api/repositories/".length);
          const body = JSON.parse(String(init.body)) as { pinned?: boolean };
          return new Promise<Response>((resolve) => {
            patchResolvers[id] = (ok: boolean) => {
              if (ok && typeof body.pinned === "boolean") pinnedState[id] = body.pinned;
              resolve(
                ok
                  ? Response.json({ id, pinned: Boolean(body.pinned) })
                  : Response.json({ error: "boom" }, { status: 500 })
              );
            };
          });
        }
        return Promise.resolve(Response.json({}));
      })
    );

    nav.params = new URLSearchParams("repo=acme--web,acme--api");
    renderWithQuery(<InboxPage />);
    await screen.findByText("Web notification");

    fireEvent.click(screen.getAllByRole("button", { name: "Actions for 2 repositories" })[0]!);
    const bulkMenu = await screen.findByRole("menu", { name: "Actions for 2 repositories" });
    fireEvent.click(within(bulkMenu).getByRole("menuitem", { name: "Pin all" }));

    // Both optimistically enter Pinned Repositories before either PATCH settles.
    await waitFor(() => {
      const pinned = screen.getByRole("region", { name: "Pinned repositories" });
      expect(within(pinned).getByRole("button", { name: "Filter by acme/web" })).toBeInTheDocument();
      expect(within(pinned).getByRole("button", { name: "Filter by acme/api" })).toBeInTheDocument();
    });

    // Fail web, succeed api -> web returns to Repositories, api stays pinned.
    act(() => {
      patchResolvers["acme--web"]!(false);
      patchResolvers["acme--api"]!(true);
    });

    await waitFor(() => {
      const pinned = screen.getByRole("region", { name: "Pinned repositories" });
      const regular = screen.getByRole("region", { name: "Repository filters" });
      expect(within(pinned).getByRole("button", { name: "Filter by acme/api" })).toBeInTheDocument();
      expect(within(regular).getByRole("button", { name: "Filter by acme/web" })).toBeInTheDocument();
    });
    expect(screen.getByText(/Failed for acme\/web/)).toBeInTheDocument();
  });
});
