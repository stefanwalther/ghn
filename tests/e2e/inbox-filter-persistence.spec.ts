import type { Page } from "@playwright/test";
import { expect, inboxRows, test } from "./fixtures";

/**
 * Filter memory: the last explicit inbox filter set is remembered in
 * localStorage and restored on the next bare visit. Explicit URLs win.
 */
test.describe("inbox filter persistence", () => {
  test("restores the last filters on the next bare visit", async ({ page }) => {
    await page.goto("/?repo=acme--web&age=7d");
    await expect(page.getByRole("button", { name: "Age: Last 7 days" })).toBeVisible();
    await expect(page).toHaveURL(/repo=acme--web/);

    const stored = await page.evaluate(() => localStorage.getItem("ghn:inbox-filters"));
    expect(stored).toContain("acme--web");

    await page.goto("/");
    await expect(page).toHaveURL(/repo=acme--web/);
    await expect(page).toHaveURL(/age=7d/);
    await page.getByRole("button", { name: "Age: Last 7 days" }).click();
    await expect(page.getByRole("radio", { name: "Filter by age Last 7 days" })).toBeChecked();
  });

  test("an explicit URL wins and becomes the new memory", async ({ page }) => {
    await page.goto("/");
    await page.evaluate(() => {
      localStorage.setItem(
        "ghn:inbox-filters",
        JSON.stringify({
          version: 2,
          filters: {
            repos: ["acme--web"],
            states: ["unread"],
            types: [],
            ages: ["7d"],
          },
        })
      );
    });
    await page.goto("/?repo=acme--api&state=all");
    await expect(page).toHaveURL(/repo=acme--api/);
    await expect(page.getByRole("button", { name: "State: Unread, Done" })).toBeVisible();

    await page.goto("/");
    await expect(page).toHaveURL(/repo=acme--api/);
    await page.getByRole("button", { name: "State: Unread, Done" }).click();
    await expect(page.getByRole("checkbox", { name: "Filter by state Done" })).toBeChecked();
    await expect(page.getByRole("checkbox", { name: "Filter by state Unread" })).toBeChecked();
  });

  test("restores multi-select defaults", async ({ page }) => {
    await page.goto("/?repo=acme--web&repo=acme--api&type=mention&type=release&age=7d");
    await expect(page).toHaveURL(/repo=acme--web/);
    await expect(page).toHaveURL(/repo=acme--api/);

    await page.goto("/");
    await expect(page).toHaveURL(/repo=acme--web/);
    await expect(page).toHaveURL(/repo=acme--api/);
    await expect(page).toHaveURL(/type=mention/);
    await expect(page).toHaveURL(/type=release/);
    await expect(page).toHaveURL(/age=7d/);
    await page.getByRole("button", { name: "Age: Last 7 days" }).click();
    await expect(page.getByRole("radio", { name: "Filter by age Last 7 days" })).toBeChecked();
  });

  test("corrupt memory falls back to defaults", async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("ghn:inbox-filters", "{oops");
    });
    await page.goto("/");
    await expect(page).not.toHaveURL(/repo=/);
    await expect(page).not.toHaveURL(/age=/);
    await expect(page.getByRole("button", { name: "Age: All time" })).toBeVisible();
    await page.getByRole("button", { name: "State: Unread" }).click();
    await expect(page.getByRole("checkbox", { name: "Filter by state Unread" })).toBeChecked();
    await expect(page.getByRole("checkbox", { name: "Filter by state Done" })).not.toBeChecked();
    await expect(page.getByRole("heading", { name: "Notifications", level: 1 })).toBeVisible();
  });

  test("filter clicks keep the list on screen with no loading placeholder", async ({ page }) => {
    await countLoadingPlaceholders(page);
    await page.goto("/");
    await expect(inboxRows(page)).toHaveCount(30);
    await page.evaluate(() => {
      (window as unknown as { __loadingMounts: number }).__loadingMounts = 0;
    });

    const repos = page.locator('section[aria-label="Repository filters"]');
    const types = page.locator('section[aria-label="Type filters"]');
    await repos.getByRole("button", { name: "Filter by acme/web" }).click();
    await expect(page).toHaveURL(/\?repo=acme--web$/);
    await types.getByRole("button", { name: "Filter by Release" }).click();
    await expect(page).toHaveURL(/type=release/);
    await repos.getByRole("button", { name: "Show all repositories" }).click();
    await expect(page).not.toHaveURL(/repo=/);
    await expect(inboxRows(page).first()).toBeVisible();

    const mounts = await page.evaluate(
      () => (window as unknown as { __loadingMounts: number }).__loadingMounts
    );
    expect(mounts).toBe(0);
  });

  test("Back, Forward and reload show the filter in the URL", async ({ page }) => {
    const repos = page.locator('section[aria-label="Repository filters"]');
    const web = repos.getByRole("button", { name: "Filter by acme/web" });
    const api = repos.getByRole("button", { name: "Filter by acme/api" });

    await page.goto("/?repo=acme--web");
    await expect(web).toHaveAttribute("aria-pressed", "true");
    await page.goto("/?repo=acme--api");
    await expect(api).toHaveAttribute("aria-pressed", "true");

    await page.goBack();
    await expect(page).toHaveURL(/\?repo=acme--web$/);
    await expect(web).toHaveAttribute("aria-pressed", "true");
    await expect(api).toHaveAttribute("aria-pressed", "false");

    await page.goForward();
    await expect(page).toHaveURL(/\?repo=acme--api$/);
    await expect(api).toHaveAttribute("aria-pressed", "true");
    await expect(web).toHaveAttribute("aria-pressed", "false");

    // A sidebar click rewrites the URL in place; a reload keeps that filter.
    await web.click();
    await expect(page).toHaveURL(/\?repo=acme--web$/);
    await page.reload();
    await expect(page).toHaveURL(/\?repo=acme--web$/);
    await expect(web).toHaveAttribute("aria-pressed", "true");
    await expect(api).toHaveAttribute("aria-pressed", "false");
  });
});

/** Counts every mount of the inbox loading placeholder from page load on. */
async function countLoadingPlaceholders(page: Page) {
  await page.addInitScript(() => {
    const state = window as unknown as { __loadingMounts: number };
    state.__loadingMounts = 0;
    const watch = () =>
      new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (!(node instanceof Element)) continue;
            if (
              node.matches('[aria-label="Loading inbox"]') ||
              node.querySelector('[aria-label="Loading inbox"]')
            ) {
              state.__loadingMounts += 1;
            }
          }
        }
      }).observe(document.documentElement, { childList: true, subtree: true });
    if (document.documentElement) watch();
    else document.addEventListener("DOMContentLoaded", watch);
  });
}
