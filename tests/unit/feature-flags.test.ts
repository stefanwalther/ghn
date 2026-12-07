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
    expect(normalizeFeatureFlags(null)).toEqual({ eventQueue: false });
    expect(normalizeFeatureFlags(undefined)).toEqual({ eventQueue: false });
    expect(normalizeFeatureFlags("eventQueue")).toEqual({ eventQueue: false });
    expect(normalizeFeatureFlags(42)).toEqual({ eventQueue: false });
    expect(normalizeFeatureFlags({})).toEqual({ eventQueue: false });
    expect(normalizeFeatureFlags({ eventQueue: "yes" })).toEqual({ eventQueue: false });
    expect(normalizeFeatureFlags({ eventQueue: 1 })).toEqual({ eventQueue: false });
  });

  test("accepts an explicit true and drops unknown keys", () => {
    expect(normalizeFeatureFlags({ eventQueue: true })).toEqual({ eventQueue: true });
    expect(normalizeFeatureFlags({ eventQueue: true, other: true })).toEqual({
      eventQueue: true,
    });
  });

  test("the default ships with the event queue off", () => {
    expect(DEFAULT_FEATURE_FLAGS).toEqual({ eventQueue: false });
  });
});

describe("loadFeatureFlags without a DOM", () => {
  test("falls back to the default and never throws on save", () => {
    expect(loadFeatureFlags()).toEqual({ eventQueue: false });
    expect(() => saveFeatureFlags({ eventQueue: true })).not.toThrow();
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

  test("round-trips the enabled flag through localStorage", () => {
    installLocalStorage();
    expect(loadFeatureFlags()).toEqual({ eventQueue: false });
    saveFeatureFlags({ eventQueue: true });
    expect(store.get(FEATURE_FLAGS_KEY)).toBe(JSON.stringify({ eventQueue: true }));
    expect(loadFeatureFlags()).toEqual({ eventQueue: true });
  });

  test("a corrupt payload reads as the default instead of throwing", () => {
    installLocalStorage();
    store.set(FEATURE_FLAGS_KEY, "{not json");
    expect(loadFeatureFlags()).toEqual({ eventQueue: false });
  });

  test("a failed write reports false and keeps the stored value", () => {
    installLocalStorage();
    saveFeatureFlags({ eventQueue: false });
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
    expect(saveFeatureFlags({ eventQueue: true })).toBe(false);
    expect(loadFeatureFlags()).toEqual({ eventQueue: false });
  });
});
