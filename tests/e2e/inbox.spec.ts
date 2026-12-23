import {
  expect,
  inboxNotificationIds,
  inboxRows,
  standInRequests,
  test,
} from "./fixtures";
import { APP_URL, E2E_NOW } from "../../playwright.config";

/**
 * The five core journeys of the inbox: load, filter, select, inspect, triage.
 *
 * Every assertion is exact. The dataset is deterministic, the server clock is
 * frozen, and the counts below are the ones the frozen dataset produces. The
 * browser clock is not frozen, so nothing here asserts on a rendered
 * relative time such as "3d ago"; the checks assert on counts, labels and
 * URLs instead.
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

/**
 * The actionable identifiers each age filter leaves in the Needs review list.
 * Resolved receipts matching each band remain counted in the Resolved & FYI tray.
 */
const AGE_CASES = [
  { value: "24h", label: "Last 24 hours", ids: ["n_002", "n_003", "n_006"] },
  {
    value: "48h",
    label: "Last 48 hours",
    ids: ["n_002", "n_003", "n_006", "n_008", "n_009", "n_011"],
  },
  {
    value: "7d",
    label: "Last 7 days",
    ids: ["n_002", "n_003", "n_006", "n_008", "n_009", "n_011", "n_014", "n_015"],
  },
  {
    value: "14d",
    label: "Last 14 days",
    ids: ["n_002", "n_003", "n_006", "n_008", "n_009", "n_011", "n_014", "n_015", "n_017", "n_018"],
  },
  {
    value: "30d",
    label: "Last 30 days",
    ids: [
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
    ],
  },
  {
    value: "year",
    label: "This year",
    ids: ["n_002", "n_003", "n_006", "n_008", "n_009", "n_011", "n_014", "n_015", "n_017", "n_018"],
  },
  { value: "older", label: "Older than a year", ids: ["n_027", "n_029", "n_030"] },
];

/** The identifiers each resolved type filter leaves in the flat list (tray dissolved). */
const RESOLVED_TYPE_CASES = [
  { label: "Filter by Merged", value: "merged", ids: ["n_001", "n_007", "n_013", "n_019", "n_025"] },
  { label: "Filter by Closed", value: "closed", ids: ["n_004", "n_010", "n_016", "n_022", "n_028"] },
  { label: "Filter by Release", value: "release", ids: ["n_005", "n_012", "n_019", "n_026"] },
];

test.describe("inbox load", () => {
  test("shows the seventeen actionable items below the Resolved & FYI tray", async ({ page }) => {
    await page.goto("/");

    await expect(page.getByRole("heading", { name: "Notifications", level: 1 })).toBeVisible();
    await expect(page.getByText("Needs review", { exact: true })).toBeVisible();
    await expect(page.getByText("17 items", { exact: true })).toBeVisible();
    await expect(inboxRows(page)).toHaveCount(17);
    await expect.poll(() => inboxNotificationIds(page)).toEqual(ACTIONABLE_IDS);

    // The 13 resolved receipts wait in the tray above Needs review.
    const tray = page.locator('section[aria-label="Resolved and FYI receipts"]');
    await expect(tray).toBeVisible();
    await expect(tray.getByRole("button", { name: "Releases (4)" })).toBeVisible();
    await expect(tray.getByRole("button", { name: "Merged (4)" })).toBeVisible();
    await expect(tray.getByRole("button", { name: "Closed (5)" })).toBeVisible();
    await expect(tray.getByRole("button", { name: "Clear 13" })).toBeVisible();

    // The first actionable row is n_002 in acme/api.
    const first = page.locator("#notification-n_002");
    await expect(first).toBeVisible();
    await expect(first.getByText("acme/api", { exact: true })).toBeVisible();
    await expect(first.getByText("review requested", { exact: true })).toBeVisible();
  });

  test("shows the quiet digest list after choosing All repositories", async ({ page }) => {
    await page.goto("/");

    const sidebar = page.locator('aside section[aria-label="Quiet digests"]');
    await expect(sidebar).toBeVisible();
    await expect(
      sidebar.getByText("Quiet until due (170 pending)", { exact: true })
    ).toBeVisible();

    // Only the sidebar section exists until the quiet view opens.
    const sections = page.locator('section[aria-label="Quiet digests"]');
    await expect(sections).toHaveCount(1);

    await sidebar.getByRole("button", { name: "Show all quiet repositories" }).click();

    await expect(sections).toHaveCount(2);
    const list = sections.nth(1);
    await expect(
      list.getByText("Quiet until due (170 pending)", { exact: true })
    ).toBeVisible();
    // Each group has a collapsible toggle plus a hover actions button, so
    // count only the toggles here (the actions buttons are icon-only with
    // an "Actions for ..." accessible name).
    const toggles = list.getByRole("button", { name: /^(?!Actions for )/ });
    await expect(toggles).toHaveCount(7);

    // The pending counts of the seven groups: two repositories with 25, five
    // with 24.
    await expect(list.getByText("25 pending", { exact: true })).toHaveCount(2);
    await expect(list.getByText("24 pending", { exact: true })).toHaveCount(5);

    for (const repo of [
      "vendor/slow-dep",
      "vendor/ui-kit",
      "oss/router",
      "oss/bundler",
      "oss/linter",
      "vendor/analytics",
      "oss/docs",
    ]) {
      await expect(list.getByRole("button", { name: new RegExp(`^${repo}\\b`) })).toBeVisible();
    }
  });

  test("lists every repository that has pending items", async ({ page }) => {
    await page.goto("/");

    const repositories = page.locator('section[aria-label="Repository filters"]');
    const entries = repositories.getByRole("button", { name: /^Filter by / });
    // The three immediate repositories have visible items and the other seven
    // are waiting for their digest. All ten are listed, and the count on each
    // says which is which.
    await expect(entries).toHaveCount(10);
    expect(
      await entries.evaluateAll((elements) =>
        elements.map((element) => element.getAttribute("aria-label"))
      )
    ).toEqual([
      "Filter by acme/web",
      "Filter by acme/api",
      "Filter by acme/mobile",
      "Filter by vendor/slow-dep",
      "Filter by vendor/ui-kit",
      "Filter by oss/router",
      "Filter by oss/bundler",
      "Filter by oss/linter",
      "Filter by vendor/analytics",
      "Filter by oss/docs",
    ]);

    const all = repositories.getByRole("button", { name: "Show all repositories" });
    await expect(all).toBeVisible();
    await expect(all).toContainText("17");
    await expect(all).toContainText("+13 fyi");
    await expect(repositories.getByRole("button", { name: "Filter by acme/web" })).toContainText(
      "10 fyi"
    );
    await expect(repositories.getByRole("button", { name: "Filter by acme/api" })).toContainText(
      "+2 fyi"
    );
  });

  test("keeps every browser request on the application origin", async ({ page }) => {
    const origins = new Set<string>();
    page.on("request", (request) => {
      origins.add(new URL(request.url()).origin);
    });

    await page.goto("/");
    await expect(inboxRows(page)).toHaveCount(17);

    // The preview is fetched from the stand-in, through the application.
    await page
      .locator("#notification-n_002")
      .getByText("Bump dependency range", { exact: true })
      .click();
    const drawer = page.getByRole("dialog", { name: "Preview drawer" });
    await expect(drawer.getByText("1 comment", { exact: true })).toBeVisible();

    expect([...origins]).toEqual([APP_URL]);
  });

  test("never offers demo-data seeding in the production UI", async ({ page }) => {
    await page.goto("/");
    await expect(inboxRows(page)).toHaveCount(17);

    // Demo data loads through `bun run db:seed` only. The UI keeps no
    // seeding control, before or after a sync.
    await expect(page.getByRole("button", { name: "Reseed demo data" })).toHaveCount(0);
  });

  test("reports the stand-in as connected and the data as demo data", async ({ page }) => {
    // The connection probe answers after the page has loaded, so the wait
    // has to come first.
    const probe = page.waitForResponse((response) =>
      response.url().endsWith("/api/connection")
    );
    await page.goto("/");
    await probe;

    // A count of zero is true before the application has even applied the
    // answer, so asserting the absence has to wait for the banner to show up
    // and require that it never does.
    const disconnected = await page
      .waitForSelector("text=GitHub disconnected.", { timeout: 2000 })
      .then(() => true, () => false);
    expect(disconnected).toBe(false);

    // The data is the seeded demo data.
    await expect(
      page.getByText("Demo data shown. Sync to load live GitHub notifications.", { exact: true })
    ).toBeVisible();
  });

  test("refreshes from the stand-in and reports the sync", async ({ page }) => {
    await page.goto("/");

    const refresh = page.getByRole("button", { name: "Refresh inbox from GitHub" });
    await expect(refresh).toBeEnabled();

    const syncResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/sync") && response.request().method() === "POST"
    );
    await refresh.click();

    // The application really talked to the stand-in: it took all two hundred
    // threads, marked nothing done and queued no writeback.
    const response = await syncResponse;
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual({
      now: Date.parse(E2E_NOW),
      lastSyncAt: Date.parse(E2E_NOW),
      fresh: true,
      pollIntervalSecs: 60,
      upserted: 200,
      markedDone: 0,
      discoveredRepos: 10,
      queueDepth: 0,
      queueOldestAgeMs: 0,
      queueReasonBreakdown: {},
    });

    // The header shows a relative age; the exact clock time stays in the
    // styled tooltip. The browser clock is real time while the fixture
    // instant is frozen, so only the tooltip text is exact.
    const synced = page.getByText(/Synced (.+ ago|just now)/);
    await expect(synced).toBeVisible();
    await synced.hover();
    await expect(page.getByRole("tooltip")).toContainText("Last synced 12:00 PM");
    await expect(page.getByRole("button", { name: "Reseed demo data" })).toHaveCount(0);

    // The sync leaves the seeded dataset alone. The stand-in serves the same
    // threads the database was seeded with, and the seeded repositories keep
    // their rhythm, so the inbox still shows the same rows afterwards.
    await expect(inboxRows(page)).toHaveCount(17);
    await expect.poll(() => inboxNotificationIds(page)).toEqual(ACTIONABLE_IDS);
  });
});

test.describe("inbox filter", () => {
  test("narrows the list to the exact rows of every age filter", async ({ page }) => {
    await page.goto("/");

    for (const age of AGE_CASES) {
      await page.getByRole("button", { name: /^Age:/ }).click();
      await page.getByRole("radio", { name: `Filter by age ${age.label}` }).click();

      await expect(page).toHaveURL(new RegExp(`\\?age=${age.value}$`));
      await expect(page.getByRole("button", { name: `Age: ${age.label}` })).toBeVisible();
      await expect(page.getByRole("dialog", { name: "Age filters" })).toHaveCount(0);
      await expect(inboxRows(page)).toHaveCount(age.ids.length);
      await expect.poll(() => inboxNotificationIds(page)).toEqual(age.ids);
    }

    await page.getByRole("button", { name: /^Age:/ }).click();
    await page.getByRole("radio", { name: "Filter by age All time" }).click();
    await expect(page).not.toHaveURL(/age=/);
    await expect(page.getByRole("button", { name: "Age: All time" })).toBeVisible();
    await expect(inboxRows(page)).toHaveCount(17);
    await expect.poll(() => inboxNotificationIds(page)).toEqual(ACTIONABLE_IDS);
  });

  test("picking a new age replaces the previous age and closes the dropdown", async ({ page }) => {
    await page.goto("/");

    await page.getByRole("button", { name: "Age: All time" }).click();
    await page.getByRole("radio", { name: "Filter by age Last 24 hours" }).click();
    await expect(page).toHaveURL(/\?age=24h$/);
    await expect(page.getByRole("dialog", { name: "Age filters" })).toHaveCount(0);

    await page.getByRole("button", { name: "Age: Last 24 hours" }).click();
    await page.getByRole("radio", { name: "Filter by age Last 7 days" }).click();

    await expect(page).toHaveURL(/\?age=7d$/);
    await expect(page.getByRole("button", { name: "Age: Last 7 days" })).toBeVisible();
    await expect(page.getByRole("dialog", { name: "Age filters" })).toHaveCount(0);
    const seven = AGE_CASES.find((a) => a.value === "7d")!;
    await expect(inboxRows(page)).toHaveCount(seven.ids.length);
  });

  test("narrows the list to the exact rows of every type filter", async ({ page }) => {
    await page.goto("/");

    // All seeded pull requests are closed/merged, so type=pull_request keeps
    // the Resolved & FYI tray with 10 receipts and 0 Needs review rows.
    await page.getByRole("button", { name: "Filter by Pull requests" }).click();
    await expect(page).toHaveURL(/\?type=pull_request/);
    await expect(inboxRows(page)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Clear 10" })).toBeVisible();

    // Selecting a resolved category filter dissolves the tray and shows the
    // matching rows directly in the main list.
    for (const type of RESOLVED_TYPE_CASES) {
      await page.getByRole("button", { name: "Show all", exact: true }).click();
      await page.getByRole("button", { name: type.label }).click();

      await expect(page).toHaveURL(new RegExp(`\\?type=${type.value}`));
      await expect(inboxRows(page)).toHaveCount(type.ids.length);
      await expect.poll(() => inboxNotificationIds(page)).toEqual(type.ids);
    }

    // Two types combine: click one, tick the other's checkbox.
    await page.getByRole("button", { name: "Show all", exact: true }).click();
    await page.getByRole("button", { name: "Filter by Pull requests" }).click();
    await page.getByRole("checkbox", { name: "Select Merged" }).click();
    await expect(page).toHaveURL(/type=merged/);
    await expect(page).toHaveURL(/type=pull_request/);
  });

  test("narrows the list to the exact rows of every repository filter", async ({ page }) => {
    await page.goto("/");

    // acme/web has 0 actionable items and 10 resolved receipts in the tray.
    await page.getByRole("button", { name: "Filter by acme/web" }).click();
    await expect(page).toHaveURL(/\?repo=acme--web/);
    await expect(inboxRows(page)).toHaveCount(0);
    await expect(page.getByText("Nothing needs review in acme/web")).toBeVisible();
    await expect(page.getByRole("button", { name: "Clear 10" })).toBeVisible();

    const actionableRepoCases = [
      {
        label: "Filter by acme/api",
        id: "acme--api",
        ids: ["n_002", "n_008", "n_011", "n_014", "n_017", "n_020", "n_023", "n_029"],
        resolved: 2,
      },
      {
        label: "Filter by acme/mobile",
        id: "acme--mobile",
        ids: ["n_003", "n_006", "n_009", "n_015", "n_018", "n_021", "n_024", "n_027", "n_030"],
        resolved: 1,
      },
    ];

    for (const repo of actionableRepoCases) {
      await page.getByRole("button", { name: "Show all repositories" }).click();
      await page.getByRole("button", { name: repo.label }).click();

      await expect(page).toHaveURL(new RegExp(`\\?repo=${repo.id}`));
      await expect(inboxRows(page)).toHaveCount(repo.ids.length);
      await expect.poll(() => inboxNotificationIds(page)).toEqual(repo.ids);
      await expect(page.getByRole("button", { name: `Clear ${repo.resolved}` })).toBeVisible();
    }

    // Two repos combine: acme/api (8) + acme/mobile (9) = 17 actionable rows.
    await page.getByRole("button", { name: "Show all repositories" }).click();
    await page.getByRole("button", { name: "Filter by acme/api" }).click();
    await page.getByRole("checkbox", { name: "Select acme/mobile" }).click();
    await expect(page).toHaveURL(/repo=acme--api/);
    await expect(page).toHaveURL(/repo=acme--mobile/);
    await expect(inboxRows(page)).toHaveCount(17);
  });

  test("switches the state filter between the open items and the done items", async ({ page }) => {
    await page.goto("/");

    await page.getByRole("button", { name: "State: Unread" }).click();
    await page.getByRole("checkbox", { name: "Filter by state Done" }).click();
    await page.getByRole("checkbox", { name: "Filter by state Unread" }).click();
    await expect(page).toHaveURL(/\?state=done/);
    await expect(page.getByRole("button", { name: "State: Done" })).toBeVisible();
    await expect(inboxRows(page)).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Nothing finished yet" })).toBeVisible();

    await page.getByRole("checkbox", { name: "Filter by state Unread" }).click();
    await expect(page).toHaveURL(/\?state=all/);
    await expect(page.getByRole("button", { name: "State: Unread, Done" })).toBeVisible();
    await expect(inboxRows(page)).toHaveCount(30);

    await page.getByRole("checkbox", { name: "Filter by state Done" }).click();
    await expect(page).not.toHaveURL(/state=/);
    await expect(page.getByRole("button", { name: "State: Unread" })).toBeVisible();
    await expect(inboxRows(page)).toHaveCount(17);
  });
});

test.describe("inbox select", () => {
  test("selects a single item and offers the bulk actions", async ({ page }) => {
    await page.goto("/");

    const checkbox = page.locator("#notification-n_002").getByRole("checkbox");
    await expect(checkbox).not.toBeChecked();
    await checkbox.click();

    await expect(checkbox).toBeChecked();
    await expect(page.getByText("1 selected", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Done", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Unsubscribe", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Mark as read", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Mark as unread", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Clear", exact: true })).toBeVisible();
  });

  test("selects every visible item with the select-all control", async ({ page }) => {
    await page.goto("/");

    await page.getByLabel("Select all visible").check();

    await expect(page.getByText("17 selected", { exact: true })).toBeVisible();
    const checked = await inboxRows(page)
      .getByRole("checkbox")
      .evaluateAll((elements) =>
        elements.map((element) => (element as HTMLInputElement).checked)
      );
    expect(checked).toEqual(Array.from({ length: 17 }, () => true));
  });

  test("clears the selection with the escape key", async ({ page }) => {
    await page.goto("/");

    await page.getByLabel("Select all visible").check();
    await expect(page.getByText("17 selected", { exact: true })).toBeVisible();

    await page.keyboard.press("Escape");

    await expect(page.getByText(/\d+ selected/)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Clear 13" })).toBeVisible();
  });
});

test.describe("inbox inspect", () => {
  test("opens the preview drawer with the thread content", async ({ page }) => {
    await page.goto("/");

    await page
      .locator("#notification-n_002")
      .getByText("Bump dependency range", { exact: true })
      .click();

    const drawer = page.getByRole("dialog", { name: "Preview drawer" });
    await expect(drawer).toBeVisible();

    // The source link is the item's own GitHub URL.
    const source = drawer.getByRole("link", { name: "Open source for Bump dependency range" });
    await expect(source).toBeVisible();
    await expect(source).toHaveAttribute("href", "https://github.com/acme/api/issues/1");
    await expect(source).toHaveAttribute("target", "_blank");

    // The creation instant is the frozen one, rendered in the pinned
    // timezone and locale.
    await expect(drawer).toContainText("unread · 1/15/2026, 10:00:00 AM");

    // The triage panel.
    await expect(drawer.getByRole("heading", { name: "Triage" })).toBeVisible();
    await expect(drawer.getByRole("button", { name: "Done", exact: true })).toBeVisible();
    await expect(drawer.getByRole("button", { name: "Mark as read", exact: true })).toBeVisible();
    await expect(drawer.getByRole("button", { name: "Unsubscribe", exact: true })).toBeVisible();

    // The preview, fetched from the stand-in. The payload is the item's
    // own, so the author is the item's author and not the viewer's login.
    await expect(drawer.getByText("octo · open", { exact: true })).toBeVisible();
    await expect(
      drawer.getByText("The redirect races the session load.", { exact: true })
    ).toBeVisible();
    await expect(drawer.getByText("1 comment", { exact: true })).toBeVisible();
    await expect(drawer.getByText("Looks good to me.", { exact: true })).toBeVisible();
  });

  test("closes the preview drawer with the escape key", async ({ page }) => {
    await page.goto("/");

    await page
      .locator("#notification-n_002")
      .getByText("Bump dependency range", { exact: true })
      .click();
    await expect(page.getByRole("dialog", { name: "Preview drawer" })).toBeVisible();

    await page.keyboard.press("Escape");

    await expect(page.getByRole("dialog", { name: "Preview drawer" })).toHaveCount(0);
  });
});

test.describe("inbox triage", () => {
  test("offers the triage actions in the item menu", async ({ page }) => {
    await page.goto("/");

    await page.getByRole("button", { name: "Actions for Bump dependency range" }).first().click();

    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();

    // The menu offers the triage actions, each with its shortcut hint.
    const items = menu.getByRole("menuitem");
    await expect(items).toHaveCount(8);
    expect(
      await items.evaluateAll((elements) =>
        elements.map((element) => element.querySelector("span")?.textContent ?? "")
      )
    ).toEqual([
      "Mark as done",
      "Mark as read",
      "Unsubscribe and mute",
      "Open details",
      "Open source",
      "Copy link",
      "Sync this item",
      "Select this repository",
    ]);
  });

  test("marks a selected item as read and the stand-in acknowledges it", async ({ page }) => {
    await page.goto("/");

    const row = page.locator("#notification-n_002");
    await expect(row.getByText("unread", { exact: true })).toHaveCount(1);

    await row.getByRole("checkbox").click();
    await expect(page.getByText("1 selected", { exact: true })).toBeVisible();

    const bulkResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/notifications/bulk") &&
        response.request().method() === "POST"
    );
    await page.getByRole("button", { name: "Mark as read", exact: true }).click();

    // The read commits locally at once; the write reaches the stand-in in
    // the background.
    const response = await bulkResponse;
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual({
      updated: 1,
      action: "read",
      remote: "background",
      queued: 1,
    });

    await expect(row.getByText("read", { exact: true })).toHaveCount(1);
    await expect(row.getByText("unread", { exact: true })).toHaveCount(0);
    await expect
      .poll(async () => (await standInRequests()).filter((r) => r.method === "PATCH"))
      .toEqual([{ method: "PATCH", path: "/notifications/threads/n_002" }]);
  });
});

test.describe("resolved & fyi tray", () => {
  test("inspects, unchecks an exception, sweeps, undoes losslessly before GitHub is called, then advances to the next repo", async ({
    page,
  }) => {
    await page.goto("/");

    // Select FYI-only repo acme/web (0 actionable, 10 resolved).
    await page.getByRole("button", { name: "Filter by acme/web" }).click();
    await expect(page).toHaveURL(/\?repo=acme--web$/);
    await expect(page.getByText("Nothing needs review in acme/web")).toBeVisible();

    const tray = page.locator('section[aria-label="Resolved and FYI receipts"]');
    await expect(tray.getByRole("button", { name: "Releases (1)" })).toBeVisible();
    await expect(tray.getByRole("button", { name: "Merged (4)" })).toBeVisible();
    await expect(tray.getByRole("button", { name: "Closed (5)" })).toBeVisible();
    await expect(tray.getByRole("button", { name: "Clear 10" })).toBeVisible();

    // Inspect resolved items and uncheck one exception to keep.
    await tray.getByRole("button", { name: "Inspect (10)" }).click();
    const keepCheckbox = tray.getByRole("checkbox", {
      name: "Include Fix flaky login redirect in clear",
    });
    await expect(keepCheckbox).toBeChecked();
    await keepCheckbox.uncheck();
    await expect(tray.getByRole("button", { name: "Clear 9" })).toBeVisible();

    // Sweep the 9 remaining resolved receipts; Undo banner opens immediately.
    await tray.getByRole("button", { name: "Clear 9" }).click();
    await expect(page.getByText("Cleared 9 resolved items.")).toBeVisible();
    await expect(tray.getByRole("button", { name: "Clear 1" })).toBeVisible();

    // Undo within the 10-second grace window restores all 9 without touching GitHub.
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(page.getByText("Restored 9 resolved items.")).toBeVisible();
    await expect(tray.getByRole("button", { name: "Clear 10" })).toBeVisible();
    expect((await standInRequests()).filter((r) => r.method === "DELETE")).toEqual([]);

    // Sweep all 10 with the w keyboard shortcut, then jump straight to acme/api.
    await page.keyboard.press("w");
    await expect(page.getByText("Cleared 10 resolved items.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "acme/web is clear" })).toBeVisible();

    await page.getByRole("button", { name: "Next repo: acme/api" }).click();
    await expect(page).toHaveURL(/\?repo=acme--api$/);
    await expect(inboxRows(page)).toHaveCount(8);
  });
});
