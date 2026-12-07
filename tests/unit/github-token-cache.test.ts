import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

/**
 * The credential and the connection check are cached for a minute.
 *
 * Every status route asked the local `gh` helper for the token, which spawns
 * a process, and then asked GitHub who the token belongs to. Both answers
 * change rarely, so each is kept for 60 seconds. Tokens from the environment
 * are read fresh every time and never cached, and an auth rejection drops
 * both caches so a fixed credential is picked up at once.
 */
const helper = vi.hoisted(() => ({
  calls: 0,
  output: "helper-token\n",
  gate: null as Promise<void> | null,
}));

vi.mock("bun", () => {
  const shell = () => ({
    quiet() {
      return this;
    },
    nothrow() {
      return this;
    },
    async text() {
      helper.calls += 1;
      if (helper.gate) await helper.gate;
      return helper.output;
    },
  });
  return { $: shell };
});

const github = await import("@/lib/github");
const {
  clearConnectionCache,
  clearTokenCache,
  connectionCacheKey,
  getStoredToken,
  probeConnection,
} = github;

const KEYS = ["GHN_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "GHN_API_BASE"] as const;
const saved: Record<string, string | undefined> = {};
const T0 = Date.parse("2026-01-15T12:00:00Z");

function stubUser(responses: Array<number | "network">) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String((init?.headers as Record<string, string>)?.Authorization ?? ""));
      const next = responses.length > 1 ? responses.shift()! : responses[0]!;
      if (next === "network") throw new TypeError("fetch failed");
      if (next !== 200) return new Response("{}", { status: next });
      return Response.json({ login: "octocat" });
    })
  );
  return calls;
}

beforeEach(() => {
  for (const key of KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  helper.calls = 0;
  helper.output = "helper-token\n";
  helper.gate = null;
  clearTokenCache();
  clearConnectionCache();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the helper token cache", () => {
  test("the helper is asked once a minute", async () => {
    await expect(getStoredToken()).resolves.toBe("helper-token");
    await expect(getStoredToken()).resolves.toBe("helper-token");
    expect(helper.calls).toBe(1);

    vi.setSystemTime(T0 + 59_999);
    await getStoredToken();
    expect(helper.calls).toBe(1);

    vi.setSystemTime(T0 + 60_000);
    await getStoredToken();
    expect(helper.calls).toBe(2);
  });

  test("concurrent callers share one helper call", async () => {
    let release!: () => void;
    helper.gate = new Promise<void>((resolve) => (release = resolve));
    const all = Promise.all([getStoredToken(), getStoredToken(), getStoredToken()]);
    release();
    await expect(all).resolves.toEqual(["helper-token", "helper-token", "helper-token"]);
    expect(helper.calls).toBe(1);
  });

  test("a missing helper token is not kept, so a new login is seen at once", async () => {
    helper.output = "\n";
    await expect(getStoredToken()).resolves.toBeNull();
    helper.output = "fresh-login\n";
    await expect(getStoredToken()).resolves.toBe("fresh-login");
    expect(helper.calls).toBe(2);
  });

  test("tokens from the environment are read fresh and never cached", async () => {
    process.env.GH_TOKEN = "first";
    await expect(getStoredToken()).resolves.toBe("first");
    process.env.GH_TOKEN = "second";
    await expect(getStoredToken()).resolves.toBe("second");
    delete process.env.GH_TOKEN;
    process.env.GITHUB_TOKEN = "third";
    await expect(getStoredToken()).resolves.toBe("third");
    process.env.GHN_TOKEN = "override";
    await expect(getStoredToken()).resolves.toBe("override");
    expect(helper.calls).toBe(0);
  });

  test("an empty GHN_TOKEN means no token, even with a cached helper token", async () => {
    await getStoredToken();
    process.env.GHN_TOKEN = "";
    await expect(getStoredToken()).resolves.toBeNull();
    expect(helper.calls).toBe(1);
  });

  test("clearing the cache asks the helper again", async () => {
    await getStoredToken();
    clearTokenCache();
    await getStoredToken();
    expect(helper.calls).toBe(2);
  });

  test("a lookup still in flight when the cache is cleared is not stored", async () => {
    let release!: () => void;
    helper.gate = new Promise<void>((resolve) => (release = resolve));
    const pending = getStoredToken();
    clearTokenCache();
    release();
    await pending;
    helper.gate = null;
    await getStoredToken();
    expect(helper.calls).toBe(2);
  });
});

describe("the connection check cache", () => {
  test("a connected answer is kept for a minute per token", async () => {
    const calls = stubUser([200]);
    await expect(probeConnection("a")).resolves.toEqual({
      connected: true,
      viewerLogin: "octocat",
    });
    await probeConnection("a");
    expect(calls).toHaveLength(1);

    await probeConnection("b");
    expect(calls).toHaveLength(2);

    vi.setSystemTime(T0 + 60_000);
    await probeConnection("a");
    expect(calls).toHaveLength(3);
  });

  test("a network failure is kept for five seconds only", async () => {
    const calls = stubUser(["network"]);
    await expect(probeConnection("a")).resolves.toMatchObject({
      connected: false,
      reason: "network",
    });
    vi.setSystemTime(T0 + 4_999);
    await probeConnection("a");
    expect(calls).toHaveLength(1);

    vi.setSystemTime(T0 + 5_000);
    await probeConnection("a");
    expect(calls).toHaveLength(2);
  });

  test("an auth rejection is not kept and drops the cached helper token", async () => {
    const calls = stubUser([401]);
    const token = await getStoredToken();
    await expect(probeConnection(token)).resolves.toMatchObject({
      connected: false,
      reason: "auth",
    });
    await probeConnection(token);
    expect(calls).toHaveLength(2);

    await getStoredToken();
    expect(helper.calls).toBe(2);
  });

  test("fresh asks GitHub again and refreshes the cached answer", async () => {
    const calls = stubUser([200, 401]);
    await probeConnection("a");
    await expect(probeConnection("a", { fresh: true })).resolves.toMatchObject({
      connected: false,
      reason: "auth",
    });
    expect(calls).toHaveLength(2);
    // The rejection replaced the cached success.
    await probeConnection("a");
    expect(calls).toHaveLength(3);
  });

  test("the API base is part of the key", async () => {
    const calls = stubUser([200]);
    await probeConnection("a");
    process.env.GHN_API_BASE = "http://127.0.0.1:9";
    await probeConnection("a");
    expect(calls).toHaveLength(2);
  });

  test("clearing the cache asks GitHub again", async () => {
    const calls = stubUser([200]);
    await probeConnection("a");
    clearConnectionCache();
    await probeConnection("a");
    expect(calls).toHaveLength(2);
  });

  test("no token means no request and nothing cached", async () => {
    const calls = stubUser([200]);
    await expect(probeConnection(null)).resolves.toEqual({
      connected: false,
      viewerLogin: null,
      reason: "auth",
    });
    expect(calls).toHaveLength(0);
  });

  test("the cache key never contains the token", async () => {
    const key = await connectionCacheKey("https://api.github.com", "ghp_secret_value");
    expect(key).not.toContain("ghp_secret_value");
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    await expect(connectionCacheKey("https://api.github.com", "ghp_secret_value")).resolves.toBe(key);
    await expect(connectionCacheKey("https://example.test", "ghp_secret_value")).resolves.not.toBe(
      key
    );
  });
});
