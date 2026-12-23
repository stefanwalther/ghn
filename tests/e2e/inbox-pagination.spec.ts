import { expect, inboxRows, resetDatabase, test } from "./fixtures";

/**
 * An inbox longer than one page.
 *
 * The seeded thirty rows plus 250 older ones make 280 rows in the main
 * flow, so the first page holds 200 and the rest load as the reader nears
 * the end of the list, by scrolling or by stepping with j. Loading a page
 * must not move the scroll position, the focus or the selection.
 */

const ACTIONABLE_SEED_IDS = [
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
const EXTRA = 250;
const TOTAL = ACTIONABLE_SEED_IDS.length + EXTRA;

/** The id of the row at `index` in list order: the seeded actionable rows come first. */
function rowId(index: number): string {
  return index < ACTIONABLE_SEED_IDS.length
    ? `notification-${ACTIONABLE_SEED_IDS[index]}`
    : `notification-p_${String(index - ACTIONABLE_SEED_IDS.length).padStart(3, "0")}`;
}

test.describe("inbox pagination", () => {
  test.beforeEach(() => {
    resetDatabase({ extraRows: EXTRA });
  });

  test("scrolling to the end of the first page loads the next one in place", async ({ page }) => {
    await page.goto("/?state=unread");
    await expect(inboxRows(page).first()).toBeVisible();
    await expect(page.getByText(`Showing 200 of ${TOTAL} items`)).toBeAttached();

    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const before = await page.evaluate(() => window.scrollY);
    expect(before).toBeGreaterThan(0);
    await expect(page.getByText(`${TOTAL} items`, { exact: true })).toBeAttached();
    // The new rows are added below; the reader stays where they were.
    const after = await page.evaluate(() => window.scrollY);
    expect(Math.abs(after - before)).toBeLessThan(100);

    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await expect(page.locator(`#${rowId(TOTAL - 1)}`)).toBeVisible();
  });

  test("j walks past the first page and keeps the focus and the selection", async ({ page }) => {
    await page.goto("/?state=unread");
    await expect(inboxRows(page).first()).toBeVisible();

    await page.keyboard.press("j");
    await page.keyboard.press("x");
    await expect(page.getByText("1 selected")).toBeVisible();

    for (let i = 0; i < 174; i += 1) await page.keyboard.press("j");
    await expect(page.getByText(`${TOTAL} items`, { exact: true })).toBeAttached();
    await expect(page.locator(":focus")).toHaveAttribute("id", rowId(174));
    await expect(page.getByText("1 selected")).toBeVisible();

    // Past the old end of the list, on the second page.
    for (let i = 0; i < 60; i += 1) await page.keyboard.press("j");
    await expect(page.locator(":focus")).toHaveAttribute("id", rowId(234));
    await expect(page.getByText("1 selected")).toBeVisible();
  });
});
