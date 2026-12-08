import * as React from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithQuery } from "./support/render-with-query";
import { simulateWindowScroll } from "./support/simulate-window-scroll";
import { resetUIStore, useUIStore } from "@/lib/ui-store";

/**
 * Heavy, rarely opened UI loads on demand, and the repositories page shares
 * work across rows instead of repeating it per row.
 */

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

// Each heavy overlay counts the moments its module is first loaded. A static
// import loads it with its parent; a dynamic one waits for the first open.
const loads = vi.hoisted(() => ({ update: 0, palette: 0, help: 0, drawer: 0 }));
vi.mock("@/components/update-popover", async (importOriginal) => {
  loads.update += 1;
  return importOriginal();
});
vi.mock("@/components/search/command-palette-dialog", async (importOriginal) => {
  loads.palette += 1;
  return importOriginal();
});
vi.mock("@/components/inbox/shortcuts-help", async (importOriginal) => {
  loads.help += 1;
  return importOriginal();
});
vi.mock("@/components/inbox/item-drawer", async (importOriginal) => {
  loads.drawer += 1;
  return importOriginal();
});

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/repos",
}));

import ReposPage from "@/app/repos/page";
import InboxPage from "@/app/page";
import { AppShell } from "@/components/app-shell";
import { VersionIndicator } from "@/components/version-indicator";

function repositories(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `org--repo-${i}`,
    fullName: `org/repo-${i}`,
    ownership: "watched",
    rhythm: "weekly",
    nextDueLabel: "Jan 20",
    pendingCount: 1,
    snoozedUntil: null,
    isSnoozed: false,
    snoozeLabel: "Not snoozed",
    pinned: i < 2,
  }));
}

const inboxItem = {
  id: "n_001",
  repositoryId: "acme--web",
  repositoryName: "acme/web",
  subject: "Fix flaky login redirect",
  subjectType: "PullRequest",
  subjectState: "open",
  reason: "mention",
  prMerged: false,
  createdAt: Date.parse("2026-01-15T10:00:00Z"),
  isRead: 0,
  isDone: 0,
  sourceUrl: "https://github.com/acme/web/pull/1",
  due: true,
  dueLabel: null,
};

function installFetch(count: number) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/repositories")) {
        return Response.json({ repositories: repositories(count) });
      }
      if (url.startsWith("/api/version")) {
        return Response.json({
          current: "0.16.0",
          latest: "0.17.0",
          updateAvailable: true,
          releaseUrl: "https://github.com/stefanwalther/ghn/releases/tag/v0.17.0",
          checkedAt: "2026-01-15T10:00:00Z",
          releaseName: "v0.17.0",
          releaseBody: "## Highlights\n\n- faster",
          publishedAt: "2026-01-14T10:00:00Z",
        });
      }
      if (url.startsWith("/api/notifications")) {
        return Response.json({
          lastSyncAt: null,
          stale: false,
          mainFlow: [inboxItem],
          collapsedSection: [],
          facets: { types: [], repos: [] },
        });
      }
      if (url.startsWith("/api/thread")) {
        return Response.json({ content: null, comments: [], checks: null, runs: [] });
      }
      return Response.json({});
    })
  );
}

beforeEach(() => {
  presets.calls = 0;
  resetUIStore();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the repositories page", () => {
  // Every row offers the same snooze presets; the page computes them once
  // and shares them instead of formatting six dates per row.
  test("rows share one set of snooze presets", async () => {
    installFetch(30);
    renderWithQuery(<ReposPage />);
    expect(await screen.findByRole("combobox", { name: "Snooze org/repo-29" })).toBeInTheDocument();
    expect(presets.calls).toBeLessThanOrEqual(1);
    const options = screen.getAllByRole("option", { name: /^In 1 hour/ });
    expect(options.length).toBe(30);
  });
});

describe("overlays that load on first open", () => {
  test("the update dialog and its markdown load only when opened", async () => {
    installFetch(0);
    renderWithQuery(<VersionIndicator />);
    const badge = await screen.findByRole("button", { name: /New ghn version 0\.17\.0 available/ });
    expect(loads.update).toBe(0);
    fireEvent.click(badge);
    expect(await screen.findByRole("dialog", { name: "Update available" })).toBeInTheDocument();
    expect(loads.update).toBe(1);
  });

  test("the command palette dialog loads on Cmd+K", async () => {
    installFetch(0);
    renderWithQuery(
      <AppShell>
        <div />
      </AppShell>
    );
    expect(loads.palette).toBe(0);
    act(() => {
      fireEvent.keyDown(window, { key: "k", metaKey: true });
    });
    expect(await screen.findByRole("combobox")).toBeInTheDocument();
    expect(loads.palette).toBe(1);
    expect(useUIStore.getState().paletteOpen).toBe(true);

    // Cmd+K again closes it; the listener lives outside the dialog.
    act(() => {
      fireEvent.keyDown(window, { key: "k", metaKey: true });
    });
    expect(useUIStore.getState().paletteOpen).toBe(false);
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  test("slash opens the palette from outside any input", async () => {
    installFetch(0);
    renderWithQuery(
      <AppShell>
        <div />
      </AppShell>
    );
    act(() => {
      fireEvent.keyDown(document.body, { key: "/" });
    });
    expect(await screen.findByRole("combobox")).toBeInTheDocument();
  });

  test("the shortcuts help loads when it opens", async () => {
    installFetch(0);
    renderWithQuery(
      <AppShell>
        <div />
      </AppShell>
    );
    expect(loads.help).toBe(0);
    act(() => {
      useUIStore.getState().openHelp();
    });
    expect(await screen.findByRole("dialog", { name: "Keyboard shortcuts" })).toBeInTheDocument();
    expect(loads.help).toBe(1);
  });

  test("the preview drawer loads when a row opens it", async () => {
    installFetch(0);
    renderWithQuery(<InboxPage />);
    const subject = await screen.findByText("Fix flaky login redirect");
    expect(loads.drawer).toBe(0);
    fireEvent.click(subject);
    expect(await screen.findByRole("dialog", { name: "Preview drawer" })).toBeInTheDocument();
    expect(loads.drawer).toBe(1);
  });
});

describe("the repositories page with many rows", () => {
  // Past fifty rows the page renders only what the window shows, plus a
  // margin, instead of every repository at once.
  test("200 repositories render a window of rows, not all of them", async () => {
    installFetch(200);
    renderWithQuery(<ReposPage />);
    expect(await screen.findByRole("combobox", { name: "Snooze org/repo-0" })).toBeInTheDocument();
    const rendered = screen.getAllByRole("combobox", { name: /^Snooze org\/repo-/ }).length;
    expect(rendered).toBeGreaterThan(5);
    expect(rendered).toBeLessThan(60);
    expect(presets.calls).toBeLessThanOrEqual(1);
  });

  test("50 repositories still render every row", async () => {
    installFetch(50);
    renderWithQuery(<ReposPage />);
    expect(await screen.findByRole("combobox", { name: "Snooze org/repo-49" })).toBeInTheDocument();
    expect(screen.getAllByRole("combobox", { name: /^Snooze org\/repo-/ })).toHaveLength(50);
  });

  // The last repository is the only pinned one. Unpinning it moves it to the
  // end of a long list, far outside the rendered rows, and focus follows it.
  test("unpinning a repo that lands outside the window scrolls to it and keeps focus", async () => {
    let lastPinned = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          lastPinned = (JSON.parse(String(init.body)) as { pinned?: boolean }).pinned === true;
          return Response.json({ ok: true });
        }
        return Response.json({
          repositories: repositories(200).map((r, i) => ({
            ...r,
            pinned: i === 199 ? lastPinned : false,
          })),
        });
      })
    );
    simulateWindowScroll();
    renderWithQuery(<ReposPage />);
    const unpin = await screen.findByRole("button", { name: "Unpin org/repo-199" });
    expect(screen.queryByRole("button", { name: "Pin org/repo-150" })).not.toBeInTheDocument();

    unpin.focus();
    fireEvent.click(unpin);

    await waitFor(() => {
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Pin org/repo-199" })
      );
    });
  });
});
