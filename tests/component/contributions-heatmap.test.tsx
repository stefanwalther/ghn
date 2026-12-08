import { render, screen, fireEvent, within, cleanup, waitFor, act } from "@testing-library/react";
import { describe, expect, test, vi, afterEach } from "vitest";
import { ContributionsChip } from "@/components/contributions-chip";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mockFetch(days: { date: string; count: number }[]) {
  (globalThis as Record<string, unknown>).fetch = vi.fn((url: unknown) => {
    const u = String(url);
    if (u.includes("?days=180")) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ days, cached: false, login: "someone" }),
      });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ count: 84, login: "someone" }) });
  });
}

describe("contributions heatmap overlay", () => {
  test("hover loads 180 days and renders one cell per day plus legend", async () => {
    const days = Array.from({ length: 180 }, (_, i) => {
      const base = Date.parse("2026-10-23T00:00:00Z") - (179 - i) * 86400000;
      return { date: new Date(base).toISOString().slice(0, 10), count: i % 7 };
    });
    mockFetch(days);
    render(<ContributionsChip />);
    expect(await screen.findByText("84 today")).toBeTruthy();

    fireEvent.mouseEnter(screen.getByText("84 today"));
    expect(await screen.findByText("Last 180 days")).toBeTruthy();
    const expectedTotal = days.reduce((s, d) => s + d.count, 0);
    expect(screen.getByText(`${expectedTotal} contributions`)).toBeTruthy();

    // 180 day cells render without native title tooltips (instant shadcn tooltips instead); pad cells have no marker
    const cells = document.querySelectorAll("span[data-day-cell]");
    expect(cells.length).toBe(180);
    expect(document.querySelector('span[title*="contribution"]')).toBeNull();

    // hovering a day cell shows its tooltip instantly (no native delay);
    // fixture day 0 is Apr 27 with count 0
    const firstCell = cells[0] as HTMLElement;
    fireEvent.pointerEnter(firstCell, { pointerType: "mouse" });
    fireEvent.mouseOver(firstCell);
    fireEvent.focus(firstCell);
    expect(
      await screen.findByText("Apr 27: 0 contributions", undefined, { timeout: 3000 })
    ).toBeTruthy();

    // weekday labels + month labels + legend + range all render
    expect(screen.getByText("Mon")).toBeTruthy();
    expect(screen.getByText("Wed")).toBeTruthy();
    expect(screen.getByText("Fri")).toBeTruthy();
    expect(screen.getByText("Less", { exact: false })).toBeTruthy();
    expect(screen.getByText("More", { exact: false })).toBeTruthy();

    // single-column leading month is skipped so labels never collide
    // (180 days ending Oct 23 start Apr 27, a single-column April)
    expect(screen.queryByText("Apr")).toBeNull();
    expect(screen.getByText("May")).toBeTruthy();
    expect(screen.getByText("Jun")).toBeTruthy();
    expect(screen.getByText("Jul")).toBeTruthy();
    expect(screen.getByText("Aug")).toBeTruthy();
    expect(screen.getByText("Sep")).toBeTruthy();
    expect(screen.getByText("Oct")).toBeTruthy();

    // cells use GitHub palette classes
    const html = document.body.innerHTML;
    expect(html).toContain("bg-[#eff2f5]");
    expect(html).toContain("dark:bg-[#151b23]");
  });

  test("click toggles the overlay for touch and keyboard users", async () => {
    mockFetch([]);
    render(<ContributionsChip />);
    const trigger = await screen.findByRole("button", { name: /GitHub contributions/ });
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(trigger);
    expect(await screen.findByRole("region", { name: "Contributions in the last 180 days" })).toBeTruthy();
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(trigger);
    expect(screen.queryByRole("region", { name: "Contributions in the last 180 days" })).toBeNull();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  test("a click right after hover keeps the overlay open", async () => {
    mockFetch([]);
    render(<ContributionsChip />);
    const trigger = await screen.findByRole("button", { name: /GitHub contributions/ });

    fireEvent.mouseEnter(trigger);
    expect(await screen.findByRole("region", { name: "Contributions in the last 180 days" })).toBeTruthy();

    fireEvent.click(trigger);
    expect(screen.getByRole("region", { name: "Contributions in the last 180 days" })).toBeTruthy();
    expect(trigger).toHaveAttribute("aria-expanded", "true");
  });

  test("the profile link shows even when the graph days fail to load", async () => {
    (globalThis as Record<string, unknown>).fetch = vi.fn((url: unknown) => {
      const u = String(url);
      if (u.includes("?days=180")) {
        return Promise.resolve({ ok: false, json: () => Promise.resolve(null) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ count: 84, login: "someone" }) });
    });
    render(<ContributionsChip />);
    const trigger = await screen.findByRole("button", { name: /GitHub contributions/ });
    fireEvent.click(trigger);

    const region = await screen.findByRole("region", { name: "Contributions in the last 180 days" });
    expect(within(region).getByText("Contributions unavailable (offline or not signed in).")).toBeTruthy();
    expect(within(region).getByRole("link", { name: /Full graph on github\.com\/someone/ })).toBeTruthy();
  });

  test("Escape closes the overlay and returns focus to the trigger", async () => {
    mockFetch([]);
    render(<ContributionsChip />);
    const trigger = await screen.findByRole("button", { name: /GitHub contributions/ });
    fireEvent.click(trigger);
    expect(await screen.findByRole("region", { name: "Contributions in the last 180 days" })).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape", bubbles: true });
    expect(screen.queryByRole("region", { name: "Contributions in the last 180 days" })).toBeNull();
    expect(trigger).toHaveFocus();
  });

  test("window focus refetches today's count", async () => {
    mockFetch([]);
    render(<ContributionsChip />);
    expect(await screen.findByText("84 today")).toBeTruthy();

    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    const callsBefore = fetchMock.mock.calls.length;
    fireEvent(window, new Event("focus"));
    await waitFor(() => {
      expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBefore);
    });
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes("?date="))
    ).toBe(true);
  });

  test("a notification sync settles refetches today's count", async () => {
    mockFetch([]);
    render(<ContributionsChip />);
    expect(await screen.findByText("84 today")).toBeTruthy();

    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    const callsBefore = fetchMock.mock.calls.length;
    window.dispatchEvent(new CustomEvent("ghn:sync-settled"));
    await waitFor(() => {
      expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBefore);
    });
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes("?date="))
    ).toBe(true);
  });

  test("hovering syncs the badge from the 180-day range", async () => {
    const pad = (n: number) => String(n).padStart(2, "0");
    const d = new Date();
    const today = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const days = Array.from({ length: 180 }, (_, i) => {
      const base = Date.parse("2026-10-23T00:00:00Z") - (179 - i) * 86400000;
      const date = new Date(base).toISOString().slice(0, 10);
      return { date, count: date === today ? 7 : 1 };
    });
    // Today may fall outside the fixed fixture window; pin it in.
    if (!days.some((day) => day.date === today)) days[days.length - 1] = { date: today, count: 7 };
    mockFetch(days);
    render(<ContributionsChip />);
    expect(await screen.findByText("84 today")).toBeTruthy();

    fireEvent.mouseEnter(screen.getByText("84 today"));
    expect(await screen.findByText("7 today")).toBeTruthy();
  });

  test("visible tab refetches today's count", async () => {
    mockFetch([]);
    render(<ContributionsChip />);
    expect(await screen.findByText("84 today")).toBeTruthy();

    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    const callsBefore = fetchMock.mock.calls.length;
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    try {
      document.dispatchEvent(new Event("visibilitychange"));
      await waitFor(() => {
        expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBefore);
      });
    } finally {
      vi.restoreAllMocks();
    }
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes("?date="))
    ).toBe(true);
  });

  test("focus and a visible tab within two seconds refresh once", async () => {
    const start = new Date(2026, 2, 10, 9, 0, 0).getTime();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    try {
      mockFetch([]);
      render(<ContributionsChip />);
      expect(await screen.findByText("84 today")).toBeTruthy();

      const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
      const todayFetches = () =>
        fetchMock.mock.calls.filter(([url]) => String(url).includes("?date=")).length;
      const before = todayFetches();

      // Returning to the tab fires both events back to back.
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      fireEvent(window, new Event("focus"));
      expect(todayFetches()).toBe(before + 1);

      vi.setSystemTime(start + 1_999);
      fireEvent(window, new Event("focus"));
      expect(todayFetches()).toBe(before + 1);

      vi.setSystemTime(start + 2_000);
      fireEvent(window, new Event("focus"));
      expect(todayFetches()).toBe(before + 2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a focus right after midnight refreshes even inside the guard window", async () => {
    const beforeMidnight = new Date(2026, 2, 10, 23, 59, 59, 500).getTime();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(beforeMidnight);
    try {
      mockFetch([]);
      render(<ContributionsChip />);
      expect(await screen.findByText("84 today")).toBeTruthy();
      const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;

      fireEvent(window, new Event("focus"));
      vi.setSystemTime(beforeMidnight + 1_000);
      fireEvent(window, new Event("focus"));

      expect(
        fetchMock.mock.calls.some(([url]) => String(url).includes("date=2026-03-11"))
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("midnight rollover refetches for the new day", async () => {
    const pad = (n: number) => String(n).padStart(2, "0");
    const fmt = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const tomorrowDate = new Date(Date.now() + 86400000);
    const tomorrow = fmt(tomorrowDate);
    (globalThis as Record<string, unknown>).fetch = vi.fn((url: unknown) => {
      const u = String(url);
      if (u.includes(`date=${tomorrow}`)) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ count: 5, login: "someone" }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ count: 84, login: "someone" }) });
    });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<ContributionsChip />);
      expect(await screen.findByText("84 today")).toBeTruthy();

      const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
      // Same-day tick exercises the no-change path without refetching.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(
        fetchMock.mock.calls.some(([url]) => String(url).includes(`date=${tomorrow}`))
      ).toBe(false);
      await act(async () => {
        vi.setSystemTime(tomorrowDate);
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(
        fetchMock.mock.calls.some(([url]) => String(url).includes(`date=${tomorrow}`))
      ).toBe(true);
      expect(await screen.findByText("5 today")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the heatmap day tooltip", () => {
  function days180() {
    return Array.from({ length: 180 }, (_, i) => {
      const base = Date.parse("2026-10-23T00:00:00Z") - (179 - i) * 86400000;
      return { date: new Date(base).toISOString().slice(0, 10), count: i % 7 };
    });
  }

  // One tooltip serves every day cell. Wrapping each of the 180 cells in
  // its own tooltip mounted 180 trigger subtrees on every hover.
  test("one shared tooltip follows the hovered day", async () => {
    mockFetch(days180());
    render(<ContributionsChip />);
    fireEvent.mouseEnter(await screen.findByText("84 today"));
    expect(await screen.findByText("Last 180 days")).toBeTruthy();

    const cells = Array.from(document.querySelectorAll<HTMLElement>("span[data-day-cell]"));
    expect(cells).toHaveLength(180);
    // No cell is a tooltip trigger of its own.
    expect(cells.filter((c) => c.hasAttribute("data-state"))).toHaveLength(0);
    expect(screen.queryByRole("tooltip")).toBeNull();

    fireEvent.mouseOver(cells[0]!);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Apr 27: 0 contributions");

    fireEvent.mouseOver(cells[1]!);
    expect(screen.getAllByRole("tooltip")).toHaveLength(1);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Apr 28: 1 contribution");

    fireEvent.mouseLeave(cells[1]!.parentElement!);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});
