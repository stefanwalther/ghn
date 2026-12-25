import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  AUTO_SYNC_FAILURE_BACKOFF_MS,
  AUTO_SYNC_OPTIONS,
  DEFAULT_AUTO_SYNC_MODE,
  FOCUS_AUTO_SYNC_MIN_AGE_MS,
  STALE_THRESHOLD_MS,
  SYNC_SETTINGS_EVENT,
  SYNC_SETTINGS_KEY,
  autoSyncIntervalMs,
  autoSyncMinAgeMs,
  isSyncStale,
  loadAutoSyncMode,
  nextAutoSyncDelayMs,
  normalizeAutoSyncMode,
  saveAutoSyncMode,
  shouldTriggerAutoSync,
} from "@/lib/sync-settings";

const NOW = Date.parse("2026-01-15T12:00:00Z");

describe("sync settings normalization and storage", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    if (typeof window !== "undefined") window.localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("normalizes valid modes and falls back to focus for invalid input", () => {
    expect(normalizeAutoSyncMode("manual")).toBe("manual");
    expect(normalizeAutoSyncMode("focus")).toBe("focus");
    expect(normalizeAutoSyncMode("5m")).toBe("5m");
    expect(normalizeAutoSyncMode("15m")).toBe("15m");
    expect(normalizeAutoSyncMode({ mode: "15m" })).toBe("15m");
    expect(normalizeAutoSyncMode({ mode: "bogus" })).toBe(DEFAULT_AUTO_SYNC_MODE);
    expect(normalizeAutoSyncMode(null)).toBe(DEFAULT_AUTO_SYNC_MODE);
    expect(normalizeAutoSyncMode(42)).toBe(DEFAULT_AUTO_SYNC_MODE);
    expect(AUTO_SYNC_OPTIONS.map((o) => o.id)).toEqual(["focus", "5m", "15m", "manual"]);
  });

  test("maps modes to polling intervals and minimum auto-sync ages", () => {
    expect(autoSyncIntervalMs("manual")).toBeNull();
    expect(autoSyncIntervalMs("focus")).toBeNull();
    expect(autoSyncIntervalMs("5m")).toBe(5 * 60_000);
    expect(autoSyncIntervalMs("15m")).toBe(15 * 60_000);

    expect(autoSyncMinAgeMs("manual")).toBeNull();
    expect(autoSyncMinAgeMs("focus")).toBe(FOCUS_AUTO_SYNC_MIN_AGE_MS);
    expect(autoSyncMinAgeMs("5m")).toBe(5 * 60_000);
    expect(autoSyncMinAgeMs("15m")).toBe(15 * 60_000);
  });

  test("loadAutoSyncMode returns default without window or on malformed storage", () => {
    expect(loadAutoSyncMode()).toBe(DEFAULT_AUTO_SYNC_MODE);

    const store = new Map<string, string>();
    const dispatchEvent = vi.fn();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
      },
      dispatchEvent,
    });

    expect(saveAutoSyncMode("15m")).toBe(true);
    expect(store.get(SYNC_SETTINGS_KEY)).toBe(JSON.stringify({ mode: "15m" }));
    expect(dispatchEvent).toHaveBeenCalledTimes(1);
    expect((dispatchEvent.mock.calls[0]?.[0] as CustomEvent).type).toBe(SYNC_SETTINGS_EVENT);
    expect(loadAutoSyncMode()).toBe("15m");

    store.set(SYNC_SETTINGS_KEY, "{not-json");
    expect(loadAutoSyncMode()).toBe(DEFAULT_AUTO_SYNC_MODE);
  });

  test("saveAutoSyncMode reports false when storage throws and tolerates dispatch errors", () => {
    vi.stubGlobal("window", {
      localStorage: {
        setItem: () => {
          throw new Error("quota exceeded");
        },
      },
      dispatchEvent: vi.fn(),
    });
    expect(saveAutoSyncMode("manual")).toBe(false);

    vi.stubGlobal("window", {
      localStorage: {
        setItem: vi.fn(),
      },
      dispatchEvent: () => {
        throw new Error("dispatch blocked");
      },
    });
    expect(saveAutoSyncMode("5m")).toBe(true);
  });
});

describe("isSyncStale", () => {
  test("never flags unsynced state and applies the 30-minute baseline", () => {
    expect(isSyncStale(null, 60, NOW)).toBe(false);
    expect(isSyncStale(NOW - 2 * 60_000, 60, NOW)).toBe(false);
    expect(isSyncStale(NOW - STALE_THRESHOLD_MS, 60, NOW)).toBe(false);
    expect(isSyncStale(NOW - STALE_THRESHOLD_MS - 1, 60, NOW)).toBe(true);
  });

  test("honors poll intervals wider than the baseline", () => {
    expect(isSyncStale(NOW - 3500 * 1000, 1800, NOW)).toBe(false);
    expect(isSyncStale(NOW - 3601 * 1000, 1800, NOW)).toBe(true);
  });
});

describe("shouldTriggerAutoSync", () => {
  const base = {
    mode: "focus" as const,
    lastSyncAt: NOW - 10 * 60_000,
    serverNow: NOW,
    fetchedAt: NOW,
    nowMs: NOW,
    pollSecs: 60,
    syncing: false,
    connected: true as boolean | null,
    visible: true,
    lastFailureAt: null as number | null,
  };

  test("triggers when overdue in focus, 5m, and 15m modes", () => {
    expect(shouldTriggerAutoSync(base)).toBe(true);
    expect(shouldTriggerAutoSync({ ...base, mode: "5m" })).toBe(true);
    expect(shouldTriggerAutoSync({ ...base, mode: "15m" })).toBe(false);
    expect(
      shouldTriggerAutoSync({ ...base, mode: "15m", lastSyncAt: NOW - 15 * 60_000 })
    ).toBe(true);
  });

  test("skips in manual mode, hidden tabs, disconnected state, or while syncing", () => {
    expect(shouldTriggerAutoSync({ ...base, mode: "manual" })).toBe(false);
    expect(shouldTriggerAutoSync({ ...base, visible: false })).toBe(false);
    expect(shouldTriggerAutoSync({ ...base, connected: false })).toBe(false);
    expect(shouldTriggerAutoSync({ ...base, syncing: true })).toBe(false);
    expect(shouldTriggerAutoSync({ ...base, lastSyncAt: null })).toBe(false);
    expect(shouldTriggerAutoSync({ ...base, serverNow: null })).toBe(false);
    expect(shouldTriggerAutoSync({ ...base, fetchedAt: null })).toBe(false);
  });

  test("anchors age to serverNow so frozen test clocks do not misfire", () => {
    const wallClockMonthsLater = NOW + 90 * 24 * 60 * 60_000;
    // Server says lastSyncAt === serverNow, fetched right now on real wall clock.
    expect(
      shouldTriggerAutoSync({
        ...base,
        lastSyncAt: NOW,
        serverNow: NOW,
        fetchedAt: wallClockMonthsLater,
        nowMs: wallClockMonthsLater + 10_000,
      })
    ).toBe(false);
    // Once 5 real minutes elapse since the fetch, it becomes overdue.
    expect(
      shouldTriggerAutoSync({
        ...base,
        lastSyncAt: NOW,
        serverNow: NOW,
        fetchedAt: wallClockMonthsLater,
        nowMs: wallClockMonthsLater + 5 * 60_000,
      })
    ).toBe(true);
  });

  test("respects poll window, completion cooldown, and failure backoff", () => {
    expect(shouldTriggerAutoSync({ ...base, pollSecs: 900 })).toBe(false);
    expect(
      shouldTriggerAutoSync({
        ...base,
        lastCompletedAt: NOW - 5 * 60_000 + 1_000,
      })
    ).toBe(false);
    expect(
      shouldTriggerAutoSync({
        ...base,
        lastCompletedAt: NOW - 5 * 60_000,
      })
    ).toBe(true);
    expect(
      shouldTriggerAutoSync({
        ...base,
        lastFailureAt: NOW - AUTO_SYNC_FAILURE_BACKOFF_MS + 1_000,
      })
    ).toBe(false);
    expect(
      shouldTriggerAutoSync({
        ...base,
        lastFailureAt: NOW - AUTO_SYNC_FAILURE_BACKOFF_MS,
      })
    ).toBe(true);
  });
});

describe("nextAutoSyncDelayMs", () => {
  const base = {
    mode: "5m" as const,
    lastSyncAt: NOW,
    serverNow: NOW,
    fetchedAt: NOW,
    nowMs: NOW,
    pollSecs: 60,
    syncing: false,
    connected: true as boolean | null,
    visible: true,
    lastFailureAt: null as number | null,
  };

  test("returns null outside timed modes or when inactive", () => {
    expect(nextAutoSyncDelayMs({ ...base, mode: "manual" })).toBeNull();
    expect(nextAutoSyncDelayMs({ ...base, mode: "focus" })).toBeNull();
    expect(nextAutoSyncDelayMs({ ...base, visible: false })).toBeNull();
    expect(nextAutoSyncDelayMs({ ...base, syncing: true })).toBeNull();
    expect(nextAutoSyncDelayMs({ ...base, connected: false })).toBeNull();
    expect(nextAutoSyncDelayMs({ ...base, lastSyncAt: null })).toBeNull();
    expect(nextAutoSyncDelayMs({ ...base, serverNow: null })).toBeNull();
  });

  test("computes exact remaining delay from lastSyncAt, completion cooldown, and failure backoff", () => {
    expect(nextAutoSyncDelayMs(base)).toBe(5 * 60_000);
    // Sync finished 400ms after lastSyncAt: next fire is 299_600ms away.
    expect(
      nextAutoSyncDelayMs({
        ...base,
        serverNow: NOW + 400,
        fetchedAt: NOW + 400,
        nowMs: NOW + 400,
      })
    ).toBe(5 * 60_000 - 400);
    // Stale snapshot after a just-completed sync waits a full interval instead of returning 0.
    expect(
      nextAutoSyncDelayMs({
        ...base,
        lastSyncAt: NOW - 10 * 60_000,
        lastCompletedAt: NOW - 1_000,
      })
    ).toBe(5 * 60_000 - 1_000);
    // If the local clock moves backward after completion, delay matches shouldTriggerAutoSync.
    expect(
      nextAutoSyncDelayMs({
        ...base,
        lastSyncAt: NOW - 10 * 60_000,
        lastCompletedAt: NOW + 60_000,
      })
    ).toBe(6 * 60_000);
    // Overdue but inside a failure backoff waits until backoff ends.
    expect(
      nextAutoSyncDelayMs({
        ...base,
        lastSyncAt: NOW - 10 * 60_000,
        lastFailureAt: NOW - 60_000,
      })
    ).toBe(AUTO_SYNC_FAILURE_BACKOFF_MS - 60_000);
    expect(nextAutoSyncDelayMs({ ...base, mode: "15m" })).toBe(15 * 60_000);
  });
});
