import type { Page } from "@playwright/test";
import { expect, inboxRows, test } from "./fixtures";

/**
 * Counts mounts of the full-list loading placeholder from here on. Call it
 * once the list has loaded, so the first load does not count.
 */
async function countLoadingFlashes(page: Page): Promise<() => Promise<number>> {
  await page.evaluate(() => {
    const w = window as unknown as { __loadingFlashes: number };
    w.__loadingFlashes = 0;
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (
            node instanceof Element &&
            (node.matches('[aria-label="Loading inbox"]') ||
              node.querySelector('[aria-label="Loading inbox"]'))
          ) {
            w.__loadingFlashes += 1;
          }
        }
      }
    }).observe(document.body, { childList: true, subtree: true });
  });
  return () =>
    page.evaluate(() => (window as unknown as { __loadingFlashes: number }).__loadingFlashes);
}

/**
 * The sidebar multi-select journey.
 *
 * One selection per list, and that selection is the inbox filter: what is
 * highlighted is what the inbox shows and what group actions act on. Group
 * actions fan out through the existing per-repository mutations, so the
 * PATCH and bulk responses are asserted like the single-repo journeys in
 * triage.spec.ts.
 */
test.describe("sidebar multi-select", () => {
  test("click, Cmd/Ctrl+click, and Shift+click shape one filter", async ({ page }) => {
    await page.goto("/");

    const sidebar = page.locator('section[aria-label="Repository filters"]');
    const web = sidebar.getByRole("button", { name: "Filter by acme/web" });
    const api = sidebar.getByRole("button", { name: "Filter by acme/api" });
    const mobile = sidebar.getByRole("button", { name: "Filter by acme/mobile" });

    await web.click();
    await expect(page).toHaveURL(/\?repo=acme--web$/);

    await mobile.click({ modifiers: ["ControlOrMeta"] });
    await expect(web).toHaveAttribute("aria-pressed", "true");
    await expect(mobile).toHaveAttribute("aria-pressed", "true");
    await expect(api).toHaveAttribute("aria-pressed", "false");
    // acme/web has 10 resolved receipts and acme/mobile has 9 actionable + 1 resolved.
    await expect(inboxRows(page)).toHaveCount(9);
    await expect(sidebar.getByRole("status").first()).toHaveText(/2 selected/);

    // Shift+click ranges from the last anchor (mobile) up to web.
    await web.click({ modifiers: ["Shift"] });
    await expect(api).toHaveAttribute("aria-pressed", "true");
    await expect(inboxRows(page)).toHaveCount(17);

    await sidebar.getByRole("button", { name: "Clear repository selection" }).click();
    await expect(web).toHaveAttribute("aria-pressed", "false");
    await expect(page).not.toHaveURL(/repo=/);
  });

  test("snoozes every selected repository from the selection bar", async ({ page }) => {
    await page.goto("/");

    const sidebar = page.locator('section[aria-label="Repository filters"]');
    await sidebar.getByRole("button", { name: "Filter by acme/web" }).click();
    await sidebar.getByRole("checkbox", { name: "Select acme/mobile" }).click();
    await expect(inboxRows(page)).toHaveCount(9);
    const flashes = await countLoadingFlashes(page);

    const patchResponses: string[] = [];
    page.on("response", (response) => {
      if (
        response.url().includes("/api/repositories/") &&
        response.request().method() === "PATCH"
      ) {
        patchResponses.push(response.url());
      }
    });
    await sidebar
      .getByRole("button", { name: "Actions for 2 repositories" })
      .filter({ hasText: "Actions" })
      .click();
    const menu = page.getByRole("menu", { name: "Actions for 2 repositories" });
    await expect(menu).toBeVisible();
    await menu.getByRole("menuitem", { name: /^In 1 hour/ }).click();

    await expect(page.getByText("2 repositories snoozed.")).toBeVisible();
    expect(patchResponses).toHaveLength(2);
    // Snoozed repositories leave the open list, without a loading flash.
    await expect(inboxRows(page)).toHaveCount(0);
    expect(await flashes()).toBe(0);
    await expect(page.getByRole("button", { name: /snoozed repositories/i })).toContainText(
      "Snoozed (2)"
    );
  });

  test("combined done above the threshold confirms once, cancel keeps state", async ({
    page,
  }) => {
    await page.goto("/");

    const sidebar = page.locator('section[aria-label="Repository filters"]');
    await sidebar.getByRole("button", { name: "Filter by acme/web" }).click();
    await sidebar
      .getByRole("button", { name: "Filter by acme/mobile" })
      .click({ modifiers: ["Shift"] });
    await expect(sidebar.getByRole("status").first()).toHaveText(/3 selected/);

    // The status updates before the filtered list finishes loading; wait for
    // the rows so the baseline is the loaded list, not the loading state.
    await expect(inboxRows(page)).toHaveCount(17);
    const before = await inboxRows(page).count();
    await sidebar
      .getByRole("button", { name: "Filter by acme/api" })
      .click({ button: "right" });
    const menu = page.getByRole("menu", { name: "Actions for 3 repositories" });
    await expect(menu).toBeVisible();
    await menu.getByRole("menuitem", { name: /^Mark all as done/ }).click();

    // One combined confirmation naming the totals, not three per-repo ones.
    const confirm = page.getByRole("alertdialog", { name: /Mark \d+ as done/ });
    await expect(confirm).toBeVisible();
    await expect(confirm.getByText(/3 repositor/)).toBeVisible();
    await confirm.getByRole("button", { name: "Cancel" }).click();

    await expect(inboxRows(page)).toHaveCount(before);
  });

  test("combined done above the threshold, confirmed, clears the rows before the server answers", async ({
    page,
  }) => {
    await page.goto("/");

    const sidebar = page.locator('section[aria-label="Repository filters"]');
    await sidebar.getByRole("button", { name: "Filter by acme/web" }).click();
    await sidebar
      .getByRole("button", { name: "Filter by acme/mobile" })
      .click({ modifiers: ["Shift"] });
    await expect(sidebar.getByRole("status").first()).toHaveText(/3 selected/);
    await expect(inboxRows(page)).toHaveCount(17);
    const flashes = await countLoadingFlashes(page);

    // Hold the write back, so only a local update can clear the rows.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const bulkBodies: unknown[] = [];
    await page.route("**/api/notifications/bulk", async (route) => {
      bulkBodies.push(route.request().postDataJSON());
      await held;
      await route.continue();
    });

    await sidebar
      .getByRole("button", { name: "Filter by acme/api" })
      .click({ button: "right" });
    const menu = page.getByRole("menu", { name: "Actions for 3 repositories" });
    await menu.getByRole("menuitem", { name: /^Mark all as done/ }).click();
    const confirm = page.getByRole("alertdialog", { name: "Mark 30 as done?" });
    await expect(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "Mark 30 done" }).click();

    await expect(inboxRows(page)).toHaveCount(0);
    // One request for all three repositories, scoped to the open view.
    await expect.poll(() => bulkBodies.length).toBe(1);
    expect(bulkBodies[0]).toEqual({
      repositoryIds: expect.arrayContaining(["acme--web", "acme--api", "acme--mobile"]),
      action: "done",
      states: ["unread"],
    });

    const answered = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/notifications/bulk") &&
        response.request().method() === "POST"
    );
    release();
    expect((await answered).status()).toBe(200);
    await expect(inboxRows(page)).toHaveCount(0);
    expect(await flashes()).toBe(0);
  });

  test("right-click on an unselected row acts on that row only", async ({ page }) => {
    await page.goto("/");

    const sidebar = page.locator('section[aria-label="Repository filters"]');
    await sidebar.getByRole("button", { name: "Filter by acme/web" }).click();
    await sidebar.getByRole("checkbox", { name: "Select acme/api" }).click();
    await sidebar
      .getByRole("button", { name: "Filter by acme/mobile" })
      .click({ button: "right" });
    await expect(page.getByRole("menu", { name: "Actions for acme/mobile" })).toBeVisible();
    await expect(page).toHaveURL(/repo=acme--web/);
    await expect(page).toHaveURL(/repo=acme--api/);
  });

  test("mark-done confirmation defaults to OK so Escape cancels and Enter confirms", async ({
    page,
  }) => {
    await page.goto("/");

    const sidebar = page.locator('section[aria-label="Repository filters"]');
    await sidebar.getByRole("button", { name: "Filter by acme/web" }).click();
    await sidebar
      .getByRole("button", { name: "Filter by acme/mobile" })
      .click({ modifiers: ["Shift"] });
    await expect(sidebar.getByRole("status").first()).toHaveText(/3 selected/);
    await expect(inboxRows(page)).toHaveCount(17);

    await sidebar
      .getByRole("button", { name: "Filter by acme/api" })
      .click({ button: "right" });
    const menu = page.getByRole("menu", { name: "Actions for 3 repositories" });
    await menu.getByRole("menuitem", { name: /^Mark all as done/ }).click();

    const confirm = page.getByRole("alertdialog", { name: "Mark 30 as done?" });
    await expect(confirm).toBeVisible();
    await expect(confirm.getByRole("button", { name: "Mark 30 done" })).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(confirm).toHaveCount(0);
    await expect(inboxRows(page)).toHaveCount(17);

    await sidebar
      .getByRole("button", { name: "Filter by acme/api" })
      .click({ button: "right" });
    await page
      .getByRole("menu", { name: "Actions for 3 repositories" })
      .getByRole("menuitem", { name: /^Mark all as done/ })
      .click();

    const retry = page.getByRole("alertdialog", { name: "Mark 30 as done?" });
    await expect(retry).toBeVisible();
    await expect(retry.getByRole("button", { name: "Mark 30 done" })).toBeFocused();

    const answered = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/notifications/bulk") &&
        response.request().method() === "POST"
    );
    await page.keyboard.press("Enter");
    await expect(retry).toHaveCount(0);
    expect((await answered).status()).toBe(200);
    await expect(inboxRows(page)).toHaveCount(0);
  });
});
