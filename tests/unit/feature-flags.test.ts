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
    expect(normalizeFeatureFlags(null)).toEqual({ eventQueue: false, eventQueueProgressbar: false });
    expect(normalizeFeatureFlags(undefined)).toEqual({ eventQueue: false, eventQueueProgressbar: false });
    expect(normalizeFeatureFlags("eventQueue")).toEqual({ eventQueue: false, eventQueueProgressbar: false });
    expect(normalizeFeatureFlags(42)).toEqual({ eventQueue: false, eventQueueProgressbar: false });
    expect(normalizeFeatureFlags({})).toEqual({ eventQueue: false, eventQueueProgressbar: false });
    expect(normalizeFeatureFlags({ eventQueue: "yes" })).toEqual({ eventQueue: false, eventQueueProgressbar: false });
    expect(normalizeFeatureFlags({ eventQueue: 1 })).toEqual({ eventQueue: false, eventQueueProgressbar: false });
  });

  test("accepts an explicit true and drops unknown keys", () => {
    expect(normalizeFeatureFlags({ eventQueue: true })).toEqual({ eventQueue: true, eventQueueProgressbar: false });
    expect(normalizeFeatureFlags({ eventQueue: true, other: true })).toEqual({
      eventQueue: true,
      eventQueueProgressbar: false,
    });
    expect(normalizeFeatureFlags({ eventQueueProgressbar: true })).toEqual({
      eventQueue: false,
      eventQueueProgressbar: true,
    });
    expect(normalizeFeatureFlags({ eventQueue: true, eventQueueProgressbar: true, other: true })).toEqual(
      {
        eventQueue: true,
        eventQueueProgressbar: true,
      }
    );
  });

  test("the default ships with both flags off", () => {
    expect(DEFAULT_FEATURE_FLAGS).toEqual({ eventQueue: false, eventQueueProgressbar: false });
  });
});

describe("loadFeatureFlags without a DOM", () => {
  test("falls back to the default and never throws on save", () => {
    expect(loadFeatureFlags()).toEqual({ eventQueue: false, eventQueueProgressbar: false });
    expect(() => saveFeatureFlags({ eventQueue: true, eventQueueProgressbar: true })).not.toThrow();
  });
});

describe("feature-flags persistence", () => {
  const store = new Map<string, string>();
  const listeners = new Map<string, Set<() => void>>();

  function installLocalStorage(): void {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => (store.has(key) ? (store.get(key) as string) : null),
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

  test("round-trips both flags through localStorage", () => {
    installLocalStorage();
    expect(loadFeatureFlags()).toEqual({ eventQueue: false, eventQueueProgressbar: false });
    saveFeatureFlags({ eventQueue: true, eventQueueProgressbar: true });
    expect(store.get(FEATURE_FLAGS_KEY)).toBe(
      JSON.stringify({ eventQueue: true, eventQueueProgressbar: true })
    );
    expect(loadFeatureFlags()).toEqual({ eventQueue: true, eventQueueProgressbar: true });
  });

  test("toggling one flag preserves the other", () => {
    installLocalStorage();
    saveFeatureFlags({ eventQueue: true, eventQueueProgressbar: false });
    saveFeatureFlags({ ...loadFeatureFlags(), eventQueueProgressbar: true });
    expect(loadFeatureFlags()).toEqual({ eventQueue: true, eventQueueProgressbar: true });
  });

  test("a corrupt payload reads as the default instead of throwing", () => {
    installLocalStorage();
    store.set(FEATURE_FLAGS_KEY, "{not json");
    expect(loadFeatureFlags()).toEqual({ eventQueue: false, eventQueueProgressbar: false });
  });

  test("a failed write reports false and keeps the stored value", () => {
    installLocalStorage();
    saveFeatureFlags({ eventQueue: false, eventQueueProgressbar: false });
    const failing = {
      ...window.localStorage,
      setItem: () => {
        throw new Error("denied");
      },
    };
    vi.stubGlobal("window", {
      ...(window as unknown as Record<string, unknown>),
      localStorage: failing,
    });
    expect(saveFeatureFlags({ eventQueue: true, eventQueueProgressbar: true })).toBe(false);
    expect(loadFeatureFlags()).toEqual({ eventQueue: false, eventQueueProgressbar: false });
  });
});
