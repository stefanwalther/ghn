import {
  expect,
  inboxNotificationIds,
  inboxRows,
  scriptStandIn,
  standInRequests,
  test,
} from "./fixtures";

/**
 * The write journey.
 *
 * Every triage action commits locally and answers at once; the write to the
 * GitHub stand-in follows in the background. A write the stand-in refuses
 * stays queued, the inbox says so in a persistent banner, and "Retry now"
 * pushes it again. The responses are asserted exactly, and the stand-in's
 * request log shows the write really arrived.
 */

/** The identifiers of the seventeen actionable visible items, in list order. */
const ACTIONABLE_IDS = [
  "n_002",
  "n_003",
  "n_006",
  "n_008",
  "n_009",
  "n_011",
  "n_014",
  "n_015",
  "n_017",
  "n_018",
  "n_020",
  "n_021",
  "n_023",
  "n_024",
  "n_027",
  "n_029",
  "n_030",
];

test.describe("triage writes", () => {
  test("marks an item as done and the stand-in acknowledges it", async ({ page }) => {
    await page.goto("/");

    await page.getByRole("button", { name: "Actions for Bump dependency range" }).first().click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();

    const bulkResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/notifications/bulk") &&
        response.request().method() === "POST"
    );
    await menu.getByRole("menuitem", { name: /^Mark as done/ }).click();

    // Committed locally; the delete reaches the stand-in in the background.
    const response = await bulkResponse;
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual({
      updated: 1,
      action: "done",
      remote: "background",
      queued: 1,
    });
    await expect
      .poll(async () => (await standInRequests()).filter((r) => r.method === "DELETE"))
      .toEqual([{ method: "DELETE", path: "/notifications/threads/n_002" }]);

    await expect(inboxRows(page)).toHaveCount(16);
    await expect(page.getByText("16 items", { exact: true })).toBeVisible();
    await expect(page.locator("#notification-n_002")).toHaveCount(0);
    await expect.poll(() => inboxNotificationIds(page)).toEqual(ACTIONABLE_IDS.slice(1));
  });

  test("unsubscribes an item and the stand-in acknowledges it", async ({ page }) => {
    await page.goto("/");

    await page.getByRole("button", { name: "Actions for Add empty state for inbox" }).first().click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();

    const bulkResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/notifications/bulk") &&
        response.request().method() === "POST"
    );
    await menu.getByRole("menuitem", { name: /^Unsubscribe and mute/ }).click();

    // Unsubscribe asks for confirmation: the shift slip (u vs Shift+U) is
    // the one mis-triage that cannot be undone from here.
    const confirm = page.getByRole("alertdialog", { name: /Unsubscribe from/ });
    await expect(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "Unsubscribe", exact: true }).click();

    const response = await bulkResponse;
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual({
      updated: 1,
      action: "unsubscribe",
      remote: "background",
      queued: 1,
    });
    await expect
      .poll(async () => (await standInRequests()).filter((r) => r.method === "PUT"))
      .toEqual([{ method: "PUT", path: "/notifications/threads/n_003/subscription" }]);

    await expect(inboxRows(page)).toHaveCount(16);
    await expect(page.getByText("16 items", { exact: true })).toBeVisible();
    await expect(page.locator("#notification-n_003")).toHaveCount(0);
    await expect
      .poll(() => inboxNotificationIds(page))
      .toEqual(ACTIONABLE_IDS.filter((id) => id !== "n_003"));
  });

  test("shows the triaged items under the done filter afterwards", async ({ page }) => {
    await page.goto("/");

    await page.getByRole("button", { name: "Actions for Bump dependency range" }).first().click();
    await page.getByRole("menu").getByRole("menuitem", { name: /^Mark as done/ }).click();
    await expect(inboxRows(page)).toHaveCount(16);

    await page.getByRole("button", { name: "Actions for Add empty state for inbox" }).first().click();
    await page
      .getByRole("menu")
      .getByRole("menuitem", { name: /^Unsubscribe and mute/ })
      .click();
    const confirm = page.getByRole("alertdialog", { name: /Unsubscribe from/ });
    await expect(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "Unsubscribe", exact: true }).click();
    await expect(inboxRows(page)).toHaveCount(15);
    await expect(page.getByText("15 items", { exact: true })).toBeVisible();

    // The state survives in the application: both items are done now.
    await page.getByRole("button", { name: "State: Unread" }).click();
    await page.getByRole("checkbox", { name: "Filter by state Done" }).click();
    await page.getByRole("checkbox", { name: "Filter by state Unread" }).click();
    await expect(page).toHaveURL(/\?state=done/);
    await expect(inboxRows(page)).toHaveCount(2);
    await expect.poll(() => inboxNotificationIds(page)).toEqual(["n_002", "n_003"]);
  });

  test("a write GitHub refuses waits in a banner until Retry now pushes it", async ({ page }) => {
    await scriptStandIn("/notifications/threads/n_002", 500);
    await page.goto("/");

    await page.getByRole("button", { name: "Actions for Bump dependency range" }).first().click();
    await page.getByRole("menu").getByRole("menuitem", { name: /^Mark as done/ }).click();
    // The row leaves at once, and a routine action raises no notice.
    await expect(page.locator("#notification-n_002")).toHaveCount(0);
    await expect(page.getByText(/syncing to GitHub/)).toHaveCount(0);

    // Once the background push has failed, the inbox reports it.
    const banner = page.getByText("1 change waiting for GitHub.", { exact: false });
    await expect(async () => {
      await page.reload();
      await expect(banner).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    await expect(page.locator("#notification-n_002")).toHaveCount(0);

    // Retry now pushes the refused write again, and this time it lands.
    await scriptStandIn("/notifications/threads/n_002", null);
    await page.getByRole("button", { name: "Retry now" }).click();
    await expect(banner).toHaveCount(0);
    expect(
      (await standInRequests()).filter(
        (r) => r.method === "DELETE" && r.path === "/notifications/threads/n_002"
      )
    ).toHaveLength(2);
  });

  test("a refused d waits in the banner, and unread from Done withdraws it for good", async ({
    page,
  }) => {
    const deletes = async () =>
      (await standInRequests()).filter(
        (r) => r.method === "DELETE" && r.path === "/notifications/threads/n_002"
      ).length;
    await scriptStandIn("/notifications/threads/n_002", 500);
    await page.goto("/");
    await expect(inboxRows(page)).toHaveCount(17);

    // d on the focused row: it leaves at once, while GitHub refuses the write.
    await page.keyboard.press("j");
    await expect(page.locator("#notification-n_002")).toBeFocused();
    await page.keyboard.press("d");
    await expect(page.locator("#notification-n_002")).toHaveCount(0);
    const banner = page.getByText("1 change waiting for GitHub.", { exact: false });
    await expect(async () => {
      await page.reload();
      await expect(banner).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    expect(await deletes()).toBeGreaterThan(0);

    // Unread from the Done view takes the queued write back.
    await page.goto("/?state=done");
    await expect(page.locator("#notification-n_002")).toHaveCount(1);
    await page.getByRole("button", { name: "Actions for Bump dependency range" }).first().click();
    const unread = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/notifications/bulk") &&
        response.request().method() === "POST"
    );
    await page.getByRole("menu").getByRole("menuitem", { name: /^Mark as unread/ }).click();
    expect((await unread).status()).toBe(200);
    await expect(page.locator("#notification-n_002")).toHaveCount(0);
    await page.reload();
    await expect(banner).toHaveCount(0);
    const refused = await deletes();

    // Back online, a sync drains the queue first. The withdrawn write is
    // not in it, so GitHub never hears about it.
    await scriptStandIn("/notifications/threads/n_002", null);
    await page.goto("/?state=unread");
    await expect(page.locator("#notification-n_002")).toHaveCount(1);
    const synced = page.waitForResponse(
      (response) => response.url().endsWith("/api/sync") && response.request().method() === "POST"
    );
    await page.getByRole("button", { name: "Refresh inbox from GitHub" }).click();
    const sync = await synced;
    expect(sync.status()).toBe(200);
    expect(await sync.json()).toMatchObject({ queueDepth: 0 });
    expect(await deletes()).toBe(refused);
    await expect(page.locator("#notification-n_002")).toHaveCount(1);
    await expect(banner).toHaveCount(0);
  });

  test("marking a done item unread brings it back and it stays back", async ({ page }) => {
    const bulkPosted = () =>
      page.waitForResponse(
        (response) =>
          response.url().endsWith("/api/notifications/bulk") &&
          response.request().method() === "POST"
      );
    await page.goto("/");

    await page.getByRole("button", { name: "Actions for Bump dependency range" }).first().click();
    const done = bulkPosted();
    await page.getByRole("menu").getByRole("menuitem", { name: /^Mark as done/ }).click();
    await expect(page.locator("#notification-n_002")).toHaveCount(0);
    // Navigating away cancels a request still in flight, so wait for it.
    expect((await done).status()).toBe(200);

    await page.goto("/?state=done");
    await expect(page.locator("#notification-n_002")).toHaveCount(1);
    await page.getByRole("button", { name: "Actions for Bump dependency range" }).first().click();
    const unread = bulkPosted();
    await page.getByRole("menu").getByRole("menuitem", { name: /^Mark as unread/ }).click();
    await expect(page.locator("#notification-n_002")).toHaveCount(0);
    expect(await (await unread).json()).toEqual({ updated: 1, action: "unread" });

    // A bare "/" would reopen the remembered done view.
    await page.goto("/?state=unread");
    await expect(page.locator("#notification-n_002")).toHaveCount(1);
    await page.reload();
    await expect(page.locator("#notification-n_002")).toHaveCount(1);
    await expect(inboxRows(page)).toHaveCount(17);
  });
});
