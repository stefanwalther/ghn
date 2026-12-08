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

/** The identifiers of the visible items from `first` to `last`, in list order. */
const idsFrom = (first: number, last: number) =>
  Array.from(
    { length: last - first + 1 },
    (_, index) => `n_${String(first + index).padStart(3, "0")}`
  );

test.describe("triage writes", () => {
  test("marks an item as done and the stand-in acknowledges it", async ({ page }) => {
    await page.goto("/");

    await page.getByRole("button", { name: "Actions for Fix flaky login redirect" }).first().click();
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
      .toEqual([{ method: "DELETE", path: "/notifications/threads/n_001" }]);

    await expect(inboxRows(page)).toHaveCount(29);
    await expect(page.getByText("29 items", { exact: true })).toBeVisible();
    await expect(page.locator("#notification-n_001")).toHaveCount(0);
    await expect.poll(() => inboxNotificationIds(page)).toEqual(idsFrom(2, 30));
  });

  test("unsubscribes an item and the stand-in acknowledges it", async ({ page }) => {
    await page.goto("/");

    await page.getByRole("button", { name: "Actions for Bump dependency range" }).first().click();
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
      .toEqual([{ method: "PUT", path: "/notifications/threads/n_002/subscription" }]);

    await expect(inboxRows(page)).toHaveCount(29);
    await expect(page.getByText("29 items", { exact: true })).toBeVisible();
    await expect(page.locator("#notification-n_002")).toHaveCount(0);
    await expect.poll(() => inboxNotificationIds(page)).toEqual(["n_001", ...idsFrom(3, 30)]);
  });

  test("shows the triaged items under the done filter afterwards", async ({ page }) => {
    await page.goto("/");

    await page.getByRole("button", { name: "Actions for Fix flaky login redirect" }).first().click();
    await page.getByRole("menu").getByRole("menuitem", { name: /^Mark as done/ }).click();
    await expect(inboxRows(page)).toHaveCount(29);

    await page.getByRole("button", { name: "Actions for Bump dependency range" }).first().click();
    await page
      .getByRole("menu")
      .getByRole("menuitem", { name: /^Unsubscribe and mute/ })
      .click();
    const confirm = page.getByRole("alertdialog", { name: /Unsubscribe from/ });
    await expect(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "Unsubscribe", exact: true }).click();
    await expect(inboxRows(page)).toHaveCount(28);
    await expect(page.getByText("28 items", { exact: true })).toBeVisible();

    // The state survives in the application: both items are done now.
    await page.getByRole("button", { name: "State: Unread" }).click();
    await page.getByRole("checkbox", { name: "Filter by state Done" }).click();
    await page.getByRole("checkbox", { name: "Filter by state Unread" }).click();
    await expect(page).toHaveURL(/\?state=done/);
    await expect(inboxRows(page)).toHaveCount(2);
    await expect.poll(() => inboxNotificationIds(page)).toEqual(["n_001", "n_002"]);
  });

  test("a write GitHub refuses waits in a banner until Retry now pushes it", async ({ page }) => {
    await scriptStandIn("/notifications/threads/n_001", 500);
    await page.goto("/");

    await page.getByRole("button", { name: "Actions for Fix flaky login redirect" }).first().click();
    await page.getByRole("menu").getByRole("menuitem", { name: /^Mark as done/ }).click();
    // The row leaves at once, and a routine action raises no notice.
    await expect(page.locator("#notification-n_001")).toHaveCount(0);
    await expect(page.getByText(/syncing to GitHub/)).toHaveCount(0);

    // Once the background push has failed, the inbox reports it.
    const banner = page.getByText("1 change waiting for GitHub.", { exact: false });
    await expect(async () => {
      await page.reload();
      await expect(banner).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    await expect(page.locator("#notification-n_001")).toHaveCount(0);

    // Retry now pushes the refused write again, and this time it lands.
    await scriptStandIn("/notifications/threads/n_001", null);
    await page.getByRole("button", { name: "Retry now" }).click();
    await expect(banner).toHaveCount(0);
    expect(
      (await standInRequests()).filter(
        (r) => r.method === "DELETE" && r.path === "/notifications/threads/n_001"
      )
    ).toHaveLength(2);
  });

  test("a refused d waits in the banner, and unread from Done withdraws it for good", async ({
    page,
  }) => {
    const deletes = async () =>
      (await standInRequests()).filter(
        (r) => r.method === "DELETE" && r.path === "/notifications/threads/n_001"
      ).length;
    await scriptStandIn("/notifications/threads/n_001", 500);
    await page.goto("/");
    await expect(inboxRows(page)).toHaveCount(30);

    // d on the focused row: it leaves at once, while GitHub refuses the write.
    await page.keyboard.press("j");
    await expect(page.locator("#notification-n_001")).toBeFocused();
    await page.keyboard.press("d");
    await expect(page.locator("#notification-n_001")).toHaveCount(0);
    const banner = page.getByText("1 change waiting for GitHub.", { exact: false });
    await expect(async () => {
      await page.reload();
      await expect(banner).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    expect(await deletes()).toBeGreaterThan(0);

    // Unread from the Done view takes the queued write back.
    await page.goto("/?state=done");
    await expect(page.locator("#notification-n_001")).toHaveCount(1);
    await page.getByRole("button", { name: "Actions for Fix flaky login redirect" }).first().click();
    const unread = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/notifications/bulk") &&
        response.request().method() === "POST"
    );
    await page.getByRole("menu").getByRole("menuitem", { name: /^Mark as unread/ }).click();
    expect((await unread).status()).toBe(200);
    await expect(page.locator("#notification-n_001")).toHaveCount(0);
    await page.reload();
    await expect(banner).toHaveCount(0);
    const refused = await deletes();

    // Back online, a sync drains the queue first. The withdrawn write is
    // not in it, so GitHub never hears about it.
    await scriptStandIn("/notifications/threads/n_001", null);
    await page.goto("/?state=unread");
    await expect(page.locator("#notification-n_001")).toHaveCount(1);
    const synced = page.waitForResponse(
      (response) => response.url().endsWith("/api/sync") && response.request().method() === "POST"
    );
    await page.getByRole("button", { name: "Refresh inbox from GitHub" }).click();
    const sync = await synced;
    expect(sync.status()).toBe(200);
    expect(await sync.json()).toMatchObject({ queueDepth: 0 });
    expect(await deletes()).toBe(refused);
    await expect(page.locator("#notification-n_001")).toHaveCount(1);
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

    await page.getByRole("button", { name: "Actions for Fix flaky login redirect" }).first().click();
    const done = bulkPosted();
    await page.getByRole("menu").getByRole("menuitem", { name: /^Mark as done/ }).click();
    await expect(page.locator("#notification-n_001")).toHaveCount(0);
    // Navigating away cancels a request still in flight, so wait for it.
    expect((await done).status()).toBe(200);

    await page.goto("/?state=done");
    await expect(page.locator("#notification-n_001")).toHaveCount(1);
    await page.getByRole("button", { name: "Actions for Fix flaky login redirect" }).first().click();
    const unread = bulkPosted();
    await page.getByRole("menu").getByRole("menuitem", { name: /^Mark as unread/ }).click();
    await expect(page.locator("#notification-n_001")).toHaveCount(0);
    expect(await (await unread).json()).toEqual({ updated: 1, action: "unread" });

    // A bare "/" would reopen the remembered done view.
    await page.goto("/?state=unread");
    await expect(page.locator("#notification-n_001")).toHaveCount(1);
    await page.reload();
    await expect(page.locator("#notification-n_001")).toHaveCount(1);
    await expect(inboxRows(page)).toHaveCount(30);
  });
});
