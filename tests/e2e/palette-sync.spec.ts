import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { E2E_NOW } from "../../playwright.config";

/** Opens the command palette reliably after client hydration. */
async function openPalette(page: Page) {
  const box = page.getByRole("combobox", { name: /Search threads/ });
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.keyboard.press("ControlOrMeta+k");
    try {
      await expect(box).toBeVisible({ timeout: 2000 });
      return box;
    } catch {
      // Retry once client listeners are attached.
    }
  }
  await expect(box).toBeVisible();
  return box;
}

function palette(page: Page) {
  return page.getByRole("dialog", { name: "Search and commands" });
}

test.describe("palette sync across routes", () => {
  test("Refresh from GitHub runs from /repos, updates status, and does not replay on /", async ({
    page,
  }) => {
    const syncBodies: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/api/sync") && request.method() === "POST") {
        syncBodies.push(request.postData() ?? "");
      }
    });

    await page.goto("/repos");
    await expect(page.getByRole("heading", { name: "Repositories", level: 1 })).toBeVisible();
    await expect(page.getByTestId("demo-banner")).toBeVisible();

    await openPalette(page);
    const syncResponse = page.waitForResponse(
      (res) => res.url().endsWith("/api/sync") && res.request().method() === "POST"
    );
    await palette(page).getByRole("option", { name: /Refresh from GitHub/ }).click();

    const response = await syncResponse;
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({
      now: Date.parse(E2E_NOW),
      lastSyncAt: Date.parse(E2E_NOW),
      fresh: true,
    });
    expect(syncBodies).toEqual(["{}"]);
    await expect(page).toHaveURL(/\/repos$/);
    await expect(page.getByText("Synced from GitHub.", { exact: true })).toBeVisible();
    await expect(page.getByTestId("demo-banner")).toHaveCount(0);

    // Navigating back to Inbox shows the synced timestamp without replaying /api/sync.
    await page.getByRole("link", { name: "Inbox", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Notifications", level: 1 })).toBeVisible();
    await expect(page.getByText(/Synced (.+ ago|just now)/)).toBeVisible();
    expect(syncBodies).toEqual(["{}"]);
  });

  test("Full sync from GitHub runs from /rate-limits and /settings without dropping or replaying", async ({
    page,
  }) => {
    const syncBodies: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/api/sync") && request.method() === "POST") {
        syncBodies.push(request.postData() ?? "");
      }
    });

    await page.goto("/rate-limits");
    await expect(
      page.getByRole("heading", { name: "GitHub rate limits", level: 1 })
    ).toBeVisible();

    await openPalette(page);
    const firstSync = page.waitForResponse(
      (res) => res.url().endsWith("/api/sync") && res.request().method() === "POST"
    );
    await palette(page).getByRole("option", { name: /Full sync from GitHub/ }).click();
    expect((await firstSync).status()).toBe(200);
    expect(syncBodies).toEqual([JSON.stringify({ full: true })]);
    await expect(page).toHaveURL(/\/rate-limits$/);
    await expect(page.getByText("Full sync complete.", { exact: true })).toBeVisible();

    // Navigate to /settings and trigger another full sync from the palette.
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();

    await openPalette(page);
    const secondSync = page.waitForResponse(
      (res) => res.url().endsWith("/api/sync") && res.request().method() === "POST"
    );
    await palette(page).getByRole("option", { name: /Full sync from GitHub/ }).click();
    expect((await secondSync).status()).toBe(200);
    expect(syncBodies).toEqual([
      JSON.stringify({ full: true }),
      JSON.stringify({ full: true }),
    ]);
    await expect(page).toHaveURL(/\/settings$/);
    await expect(page.getByText("Full sync complete.", { exact: true })).toBeVisible();

    // Navigating to / must not replay any sync request.
    await page.getByRole("link", { name: "Inbox", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Notifications", level: 1 })).toBeVisible();
    await expect(page.getByText(/Synced (.+ ago|just now)/)).toBeVisible();
    expect(syncBodies).toHaveLength(2);
  });

  test("Refresh and Full sync from the palette on / run once and do not replay after remount", async ({
    page,
  }) => {
    const syncBodies: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/api/sync") && request.method() === "POST") {
        syncBodies.push(request.postData() ?? "");
      }
    });

    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Notifications", level: 1 })).toBeVisible();

    await openPalette(page);
    const refreshRes = page.waitForResponse(
      (res) => res.url().endsWith("/api/sync") && res.request().method() === "POST"
    );
    await palette(page).getByRole("option", { name: /Refresh from GitHub/ }).click();
    expect((await refreshRes).status()).toBe(200);
    expect(syncBodies).toEqual(["{}"]);
    await expect(page.getByText(/Synced (.+ ago|just now)/)).toBeVisible();

    await openPalette(page);
    const fullRes = page.waitForResponse(
      (res) => res.url().endsWith("/api/sync") && res.request().method() === "POST"
    );
    await palette(page).getByRole("option", { name: /Full sync from GitHub/ }).click();
    expect((await fullRes).status()).toBe(200);
    expect(syncBodies).toEqual(["{}", JSON.stringify({ full: true })]);

    // Leave Inbox and return: remounting InboxView must not replay either sync.
    await page.getByRole("link", { name: "Repositories", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Repositories", level: 1 })).toBeVisible();
    await page.getByRole("link", { name: "Inbox", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Notifications", level: 1 })).toBeVisible();
    expect(syncBodies).toHaveLength(2);
  });
});
