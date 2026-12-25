import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { renderHook, act } from "@testing-library/react";
import { AppShell } from "@/components/app-shell";
import { CommandPalette } from "@/components/search/command-palette";
import SettingsPage from "@/app/settings/page";
import EventQueuePage from "@/app/event-queue/page";
import { FEATURE_FLAGS_KEY, useEventQueueEnabled } from "@/lib/feature-flags";
import { useUIStore, resetUIStore } from "@/lib/ui-store";
import { createTestQueryClient } from "./support/render-with-query";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), back: vi.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(""),
}));

function installFetch() {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/notifications")) {
      return Response.json({ mainFlow: [], collapsedSection: [], facets: { types: [], repos: [] } });
    }
    if (url.startsWith("/api/repositories")) return Response.json({ repositories: [] });
    if (url.startsWith("/api/settings/database")) {
      return Response.json({
        database: { configPath: "/tmp/ghn.json", databasePath: "/tmp/ghn.db", sizeBytes: 42 },
      });
    }
    if (url.startsWith("/api/settings/github")) {
      return Response.json({
        github: {
          connected: true,
          viewerLogin: "test-user",
          reason: null,
          tokenPresent: true,
          tokenSource: "GHN_TOKEN",
          ghCliAuthenticated: true,
          ghCliDetail: null,
        },
      });
    }
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function renderWithClient(ui: React.ReactElement) {
  const client = createTestQueryClient();
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetUIStore();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("event queue feature flag", () => {
  test("the sidebar hides the entry while the flag is off", () => {
    installFetch();
    renderWithClient(
      <AppShell>
        <div>child</div>
      </AppShell>
    );

    expect(screen.queryByRole("link", { name: "Event queue" })).not.toBeInTheDocument();
  });

  test("the sidebar shows the entry while the flag is on", () => {
    installFetch();
    localStorage.setItem(FEATURE_FLAGS_KEY, JSON.stringify({ eventQueue: true }));
    renderWithClient(
      <AppShell>
        <div>child</div>
      </AppShell>
    );

    expect(screen.getByRole("link", { name: "Event queue" })).toHaveAttribute(
      "href",
      "/event-queue"
    );
  });

  test("the settings toggle writes the flag to storage", async () => {
    installFetch();
    renderWithClient(<SettingsPage />);

    const checkbox = (await screen.findByRole("checkbox", {
      name: "Show the Event queue menu entry",
    })) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    fireEvent.click(checkbox);

    expect(checkbox.checked).toBe(true);
    expect(JSON.parse(localStorage.getItem(FEATURE_FLAGS_KEY) ?? "{}")).toEqual({
      eventQueue: true,
      eventQueueProgressbar: false,
    });
  });

  test("the palette hides the navigation entry while the flag is off", async () => {
    installFetch();
    useUIStore.getState().openPalette();
    renderWithClient(<CommandPalette />);

    const input = await screen.findByRole("combobox");
    fireEvent.change(input, { target: { value: "queue" } });

    expect(screen.queryByText("Go to Event queue")).not.toBeInTheDocument();
  });

  test("the palette offers the navigation entry while the flag is on", async () => {
    installFetch();
    localStorage.setItem(FEATURE_FLAGS_KEY, JSON.stringify({ eventQueue: true }));
    useUIStore.getState().openPalette();
    renderWithClient(<CommandPalette />);

    const input = await screen.findByRole("combobox");
    fireEvent.change(input, { target: { value: "queue" } });

    expect(await screen.findByText("Go to Event queue")).toBeInTheDocument();
  });

  test("the hook picks up an out-of-band flag change", () => {
    const { result } = renderHook(() => useEventQueueEnabled());
    expect(result.current.mounted).toBe(true);
    expect(result.current.enabled).toBe(false);

    act(() => {
      localStorage.setItem(FEATURE_FLAGS_KEY, JSON.stringify({ eventQueue: true }));
      window.dispatchEvent(new CustomEvent("ghn:feature-flags"));
    });

    expect(result.current.enabled).toBe(true);

    act(() => {
      result.current.setEnabled(false);
    });

    expect(result.current.enabled).toBe(false);
    expect(JSON.parse(localStorage.getItem(FEATURE_FLAGS_KEY) ?? "{}")).toEqual({
      eventQueue: false,
      eventQueueProgressbar: false,
    });
  });

  test("a failed toggle rolls back to the last confirmed value, not the default", () => {
    localStorage.setItem(FEATURE_FLAGS_KEY, JSON.stringify({ eventQueue: true }));
    const { result } = renderHook(() => useEventQueueEnabled());
    expect(result.current.enabled).toBe(true);

    // Storage breaks after the value was confirmed: both reads and
    // writes fail, so a re-read would return the default off.
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {},
    };
    vi.stubGlobal("localStorage", broken);

    act(() => {
      result.current.setEnabled(false);
    });

    expect(result.current.enabled).toBe(true);
  });

  test("toggling the event queue flag off from Settings closes any live stream and stops queue fetches", async () => {
    const closeSpy = vi.fn();
    const openedUrls: string[] = [];
    class SpyEventSource {
      constructor(url: string) {
        openedUrls.push(url);
      }
      addEventListener() {}
      removeEventListener() {}
      close = closeSpy;
    }
    vi.stubGlobal("EventSource", SpyEventSource);
    localStorage.setItem(FEATURE_FLAGS_KEY, JSON.stringify({ eventQueue: true }));
    const fetchMock = installFetch();

    renderWithClient(
      <>
        <SettingsPage />
        <EventQueuePage />
      </>
    );

    const checkbox = (await screen.findByRole("checkbox", {
      name: "Show the Event queue menu entry",
    })) as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    expect(openedUrls).toEqual(["/api/queue/stream"]);
    expect(closeSpy).not.toHaveBeenCalled();

    const queueFetchesBefore = fetchMock.mock.calls.filter((c) =>
      String(c[0]).startsWith("/api/queue")
    ).length;

    fireEvent.click(checkbox);

    expect(checkbox.checked).toBe(false);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/hidden until you turn it on/)).toBeInTheDocument();
    const queueFetchesAfter = fetchMock.mock.calls.filter((c) =>
      String(c[0]).startsWith("/api/queue")
    ).length;
    expect(queueFetchesAfter).toBe(queueFetchesBefore);
  });
});
