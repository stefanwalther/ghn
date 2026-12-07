import { afterEach, describe, expect, test, vi } from "vitest";
import {
  DEFAULT_FEATURE_FLAGS,
  FEATURE_FLAGS_KEY,
  loadFeatureFlags,
  normalizeFeatureFlags,
  saveFeatureFlags,
} from "@/lib/feature-flags";

describe("normalizeFeatureFlags", () => {
  test("defaults to off for missing and malformed payloads", () => {
    expect(normalizeFeatureFlags(null)).toEqual({
      eventQueueProgressbar: false,
    });
    expect(normalizeFeatureFlags(undefined)).toEqual({
      eventQueueProgressbar: false,
    });
    expect(normalizeFeatureFlags("eventQueueProgressbar")).toEqual({
      eventQueueProgressbar: false,
    });
    expect(normalizeFeatureFlags(42)).toEqual({
      eventQueueProgressbar: false,
    });
    expect(normalizeFeatureFlags({})).toEqual({
      eventQueueProgressbar: false,
    });
    expect(normalizeFeatureFlags({ eventQueueProgressbar: "yes" })).toEqual({
      eventQueueProgressbar: false,
    });
    expect(normalizeFeatureFlags({ eventQueueProgressbar: 1 })).toEqual({
      eventQueueProgressbar: false,
    });
  });

  test("accepts an explicit true and drops unknown keys", () => {
    expect(normalizeFeatureFlags({ eventQueueProgressbar: true })).toEqual({
      eventQueueProgressbar: true,
    });
    expect(
      normalizeFeatureFlags({ eventQueueProgressbar: true, other: true })
    ).toEqual({
      eventQueueProgressbar: true,
    });
  });

  test("the default ships with the progressbar off", () => {
    expect(DEFAULT_FEATURE_FLAGS).toEqual({ eventQueueProgressbar: false });
  });
});

describe("loadFeatureFlags without a DOM", () => {
  test("falls back to the default and never throws on save", () => {
    expect(loadFeatureFlags()).toEqual({ eventQueueProgressbar: false });
    expect(() =>
      saveFeatureFlags({ eventQueueProgressbar: true })
    ).not.toThrow();
  });
});

describe("feature-flags persistence", () => {
  const store = new Map<string, string>();
  const listeners = new Map<string, Set<() => void>>();

  function installLocalStorage(): void {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) =>
          store.has(key) ? (store.get(key) as string) : null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
      },
      dispatchEvent: () => true,
      addEventListener: (type: string, fn: () => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: () => void) => {
        listeners.get(type)?.delete(fn);
      },
    });
  }

  afterEach(() => {
    store.clear();
    listeners.clear();
    vi.unstubAllGlobals();
  });

  test("round-trips the enabled flag through localStorage", () => {
    installLocalStorage();
    expect(loadFeatureFlags()).toEqual({ eventQueueProgressbar: false });
    saveFeatureFlags({ eventQueueProgressbar: true });
    expect(store.get(FEATURE_FLAGS_KEY)).toBe(
      JSON.stringify({ eventQueueProgressbar: true })
    );
    expect(loadFeatureFlags()).toEqual({ eventQueueProgressbar: true });
  });

  test("a corrupt payload reads as the default instead of throwing", () => {
    installLocalStorage();
    store.set(FEATURE_FLAGS_KEY, "{not json");
    expect(loadFeatureFlags()).toEqual({ eventQueueProgressbar: false });
  });
});
