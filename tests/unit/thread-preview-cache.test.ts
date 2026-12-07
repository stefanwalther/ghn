import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  THREAD_CACHE_LIMIT,
  THREAD_CACHE_TTL_MS,
  clearThreadCache,
  invalidateThreadCache,
  readThreadPreview,
  rememberThreadPreview,
} from "@/lib/thread-preview-cache";

/**
 * The drawer preview cache keeps the hundred most recently used previews
 * for a minute each.
 */

const BASE = "https://api.github.com";
const T0 = Date.parse("2026-01-15T12:00:00Z");

beforeEach(() => {
  clearThreadCache();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the thread preview cache", () => {
  test("keeps a preview for a minute", () => {
    rememberThreadPreview(BASE, "1", { title: "a" });
    vi.setSystemTime(T0 + THREAD_CACHE_TTL_MS - 1);
    expect(readThreadPreview(BASE, "1")).toEqual({ title: "a" });
    vi.setSystemTime(T0 + THREAD_CACHE_TTL_MS);
    expect(readThreadPreview(BASE, "1")).toBeUndefined();
  });

  test("keeps the hundred most recently used previews", () => {
    expect(THREAD_CACHE_LIMIT).toBe(100);
    for (let i = 0; i < THREAD_CACHE_LIMIT; i += 1) rememberThreadPreview(BASE, String(i), i);
    // Reading the first one makes it the most recently used.
    expect(readThreadPreview(BASE, "0")).toBe(0);
    rememberThreadPreview(BASE, "new", "new");
    expect(readThreadPreview(BASE, "0")).toBe(0);
    expect(readThreadPreview(BASE, "1")).toBeUndefined();
    expect(readThreadPreview(BASE, "new")).toBe("new");
  });

  test("the API base is part of the key", () => {
    rememberThreadPreview(BASE, "1", "github");
    expect(readThreadPreview("https://ghe.example.test/api/v3", "1")).toBeUndefined();
  });

  test("invalidating a thread drops it for every API base and nothing else", () => {
    rememberThreadPreview(BASE, "1", "a");
    rememberThreadPreview("https://ghe.example.test/api/v3", "1", "b");
    rememberThreadPreview(BASE, "11", "c");
    invalidateThreadCache("1");
    expect(readThreadPreview(BASE, "1")).toBeUndefined();
    expect(readThreadPreview("https://ghe.example.test/api/v3", "1")).toBeUndefined();
    expect(readThreadPreview(BASE, "11")).toBe("c");
  });
});
