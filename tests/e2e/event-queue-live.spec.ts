import { expect, scriptStandIn, test } from "./fixtures";

/**
 * End-to-end checks for the live-updating `/event-queue` viewer against the
 * built Next.js server and offline GitHub stand-in.
 */

const FEATURE_FLAGS_KEY = "ghn:feature-flags";

test.describe("event queue live updates", () => {
  test("stays dormant when the feature flag is off", async ({ page }) => {
    const queueRequests: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("/api/queue")) queueRequests.push(req.url());
    });

    await page.goto("/event-queue");
    await expect(page.getByText(/hidden until you turn it on/)).toBeVisible();
    await page.waitForTimeout(300);
    expect(queueRequests).toEqual([]);
  });

  test("updates live over SSE when rows enqueue, fail, and clear without clicking Refresh", async ({
    page,
    request,
  }) => {
    await page.addInitScript((key) => {
      window.localStorage.setItem(key, JSON.stringify({ eventQueue: true }));
    }, FEATURE_FLAGS_KEY);

    await page.goto("/event-queue");
    await expect(page.getByText("Queue is empty.", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Live updates connected")).toHaveText("Live");

    // Force remote failure on n_001 so the queued row remains pending for inspection.
    await scriptStandIn("/notifications/threads/n_001", 500);

    const enqueueRes = await request.post("/api/notifications/bulk", {
      data: { ids: ["n_001"], action: "done" },
    });
    expect(enqueueRes.ok()).toBe(true);

    // Appears automatically without clicking Refresh.
    await expect(page.getByText("n_001")).toBeVisible();
    await expect(page.getByLabel("1 pending")).toBeVisible();

    // Marking unread clears the queued retry and updates the open viewer live.
    const unreadRes = await request.post("/api/notifications/bulk", {
      data: { ids: ["n_001"], action: "unread" },
    });
    expect(unreadRes.ok()).toBe(true);

    await expect(page.getByText("Queue is empty.", { exact: true })).toBeVisible();
    await expect(page.getByLabel("0 pending")).toBeVisible();
  });

  test("falls back to short polling when SSE fails and recovers to Live once restored", async ({
    page,
    request,
  }) => {
    await page.addInitScript((key) => {
      window.localStorage.setItem(key, JSON.stringify({ eventQueue: true }));
    }, FEATURE_FLAGS_KEY);

    await page.route("**/api/queue/stream", (route) => route.abort("failed"));

    await page.goto("/event-queue");
    await expect(page.getByText("Queue is empty.", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Fallback polling active")).toHaveText("Polling");

    // Enqueue a failing row while SSE is blocked -> polling fallback picks it up.
    await scriptStandIn("/notifications/threads/n_001", 500);
    const enqueueRes = await request.post("/api/notifications/bulk", {
      data: { ids: ["n_001"], action: "done" },
    });
    expect(enqueueRes.ok()).toBe(true);

    // Triggering manual Refresh or waiting for fallback poll shows the row.
    await page.getByRole("button", { name: "Refresh event queue" }).click();
    await expect(page.getByText("n_001")).toBeVisible();

    // Restoring the SSE endpoint recovers Live mode automatically within bounded backoff.
    await page.unroute("**/api/queue/stream");
    await expect(page.getByLabel("Live updates connected")).toHaveText("Live", {
      timeout: 10_000,
    });
  });
});
