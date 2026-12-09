import type { Locator, Page } from "@playwright/test";
import { expect, inboxRows, standInRequests, test } from "./fixtures";

/**
 * The row menus journey.
 *
 * Notification rows and repository rows share one menu each, opened from
 * the keyboard (`m` on the focused row) or with a right-click. Either way
 * the menu lands inside the viewport, steps with j/k and the arrow keys,
 * closes on Escape, and hands focus back to the row it came from.
 */

/** The id of the notification row that holds keyboard focus, or null. */
function focusedRowId(page: Page): Promise<string | null> {
  return page.evaluate(
    () => document.activeElement?.closest('li[id^="notification-"]')?.id ?? null
  );
}

/** Asserts the menu box lies fully inside the viewport. */
async function expectInsideViewport(page: Page, menu: Locator) {
  const box = await menu.boundingBox();
  const viewport = page.viewportSize();
  expect(box).not.toBeNull();
  expect(viewport).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewport!.width);
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport!.height);
}

/**
 * Asserts the menu opened at the pointer: its left edge on the pointer, and
 * the pointer within its height, since a menu that would run past the
 * bottom edge moves up.
 */
async function expectOpenedAt(menu: Locator, at: { x: number; y: number }) {
  const box = (await menu.boundingBox())!;
  expect(Math.abs(box.x - at.x)).toBeLessThanOrEqual(1);
  expect(box.y).toBeLessThanOrEqual(at.y + 1);
  expect(box.y + box.height).toBeGreaterThanOrEqual(at.y);
}

/** Steps through the first entries with j, ArrowDown, k and ArrowUp. */
async function expectKeyboardSteps(page: Page, menu: Locator) {
  const items = menu.getByRole("menuitem");
  await expect(items.first()).toBeFocused();
  await page.keyboard.press("j");
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(items.nth(2)).toBeFocused();
  await page.keyboard.press("k");
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(items.first()).toBeFocused();
}

test.describe("notification row menu", () => {
  test("m opens the focused row's menu next to its actions; Escape hands focus back", async ({
    page,
  }) => {
    // Tall enough for the menu to fit beside the first row's actions.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");
    await expect(inboxRows(page)).toHaveCount(30);
    await page.keyboard.press("j");
    await expect(page.locator("#notification-n_001")).toBeFocused();

    await page.keyboard.press("m");
    const menu = page.getByRole("menu", { name: "Actions for Fix flaky login redirect" });
    await expect(menu).toBeVisible();
    await expectInsideViewport(page, menu);
    // Keyboard-opened, it sits next to the row's own actions button, below
    // it or above it when the space below is short, and never over it.
    const trigger = page
      .locator("#notification-n_001")
      .getByRole("button", { name: "Actions for Fix flaky login redirect" });
    const [menuBox, triggerBox] = [(await menu.boundingBox())!, (await trigger.boundingBox())!];
    const below = menuBox.y >= triggerBox.y + triggerBox.height;
    const above = menuBox.y + menuBox.height <= triggerBox.y;
    expect(below || above).toBe(true);

    await expectKeyboardSteps(page, menu);

    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(await focusedRowId(page)).toBe("notification-n_001");

    // The list keys still work from there.
    await page.keyboard.press("j");
    await expect(page.locator("#notification-n_002")).toBeFocused();
  });

  test("right-click opens the menu at the pointer; Escape hands focus to the row", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(inboxRows(page)).toHaveCount(30);
    const row = page.locator("#notification-n_003");
    await row.scrollIntoViewIfNeeded();
    const box = (await row.boundingBox())!;
    const at = { x: box.width / 3, y: box.height / 2 };
    await row.click({ button: "right", position: at });

    const menu = page.getByRole("menu");
    await expect(menu).toHaveCount(1);
    await expect(menu).toBeVisible();
    await expectInsideViewport(page, menu);
    await expectOpenedAt(menu, { x: box.x + at.x, y: box.y + at.y });

    await expectKeyboardSteps(page, menu);

    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    expect(await focusedRowId(page)).toBe("notification-n_003");
  });

  test("a right-click near the bottom edge keeps the menu inside the viewport", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 600 });
    await page.goto("/");
    await expect(inboxRows(page)).toHaveCount(30);
    // The lowest row on screen, clicked near its bottom edge.
    const rows = await inboxRows(page).evaluateAll((elements) =>
      elements
        .map((el) => ({ id: el.id, rect: el.getBoundingClientRect() }))
        .filter(({ rect }) => rect.bottom <= window.innerHeight)
        .map(({ id }) => id)
    );
    const row = page.locator(`#${rows[rows.length - 1]}`);
    const box = (await row.boundingBox())!;
    await row.click({ button: "right", position: { x: box.width - 20, y: box.height - 4 } });

    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await expectInsideViewport(page, menu);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  });
});

test.describe("repository row menu", () => {
  test("right-click opens the menu at the pointer; Escape hands focus back to the row", async ({
    page,
  }) => {
    await page.goto("/");
    const sidebar = page.locator('section[aria-label="Repository filters"]');
    const web = sidebar.getByRole("button", { name: "Filter by acme/web" });
    await web.scrollIntoViewIfNeeded();
    const box = (await web.boundingBox())!;
    const at = { x: box.width / 2, y: box.height / 2 };
    await web.click({ button: "right", position: at });

    const menu = page.getByRole("menu", { name: "Actions for acme/web" });
    await expect(menu).toBeVisible();
    await expectInsideViewport(page, menu);
    await expectOpenedAt(menu, { x: box.x + at.x, y: box.y + at.y });

    await expectKeyboardSteps(page, menu);

    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    // Focus returns to the row's actions button, inside the same row.
    const focusedRow = await page.evaluate(
      () =>
        document.activeElement
          ?.closest("[data-actions-row]")
          ?.querySelector("[data-repo-row]")
          ?.getAttribute("data-repo-row") ?? null
    );
    expect(focusedRow).toBe("acme--web");
  });

  test("Force sync in the repository menu syncs that repository directly from GitHub", async ({
    page,
  }) => {
    await page.goto("/");
    const sidebar = page.locator('section[aria-label="Repository filters"]');
    const web = sidebar.getByRole("button", { name: "Filter by acme/web" });
    await web.scrollIntoViewIfNeeded();
    await web.click({ button: "right" });

    const menu = page.getByRole("menu", { name: "Actions for acme/web" });
    await expect(menu).toBeVisible();
    const syncResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/repositories/acme--web/sync") &&
        response.request().method() === "POST"
    );
    await menu.getByRole("menuitem", { name: "Force sync" }).click();

    expect((await syncResponse).status()).toBe(200);
    await expect(page.getByText(/^Synced acme\/web/)).toBeVisible();

    const requests = await standInRequests();
    expect(requests.some((r) => r.method === "GET" && r.path === "/repos/acme/web/notifications")).toBe(
      true
    );
    expect(requests.some((r) => r.method === "GET" && r.path === "/notifications")).toBe(false);
  });
});
