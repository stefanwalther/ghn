import type { Locator, Page } from "@playwright/test";
import { expect, inboxNotificationIds, inboxRows, test } from "./fixtures";

/**
 * The universal search matrix: scopes, qualifiers, dimensions, and the
 * handoff to the inbox repository list.
 *
 * Every assertion is exact. The dataset is deterministic, the server clock
 * is frozen, and the repository, type, and age populations below are the
 * ones the frozen dataset produces (see tests/e2e/inbox.spec.ts for the
 * same ground truths asserted through the sidebar).
 */

const MOBILE_ACTIONABLE_IDS = [
  "n_003",
  "n_006",
  "n_009",
  "n_015",
  "n_018",
  "n_021",
  "n_024",
  "n_027",
  "n_030",
];
const RELEASE_IDS = ["n_005", "n_012", "n_019", "n_026"];
const DAY_ACTIONABLE_IDS = ["n_002", "n_003", "n_006"];

/** Opens the palette the power-user way and returns the search box. */
async function openPalette(page: Page) {
  const box = page.getByRole("combobox", { name: /Search threads/ });
  // A keypress that lands before React hydrates and attaches the
  // shortcut listener is silently dropped, which reads as a hang on
  // loaded CI runners. Retry the chord until the dialog answers.
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.keyboard.press("ControlOrMeta+k");
    try {
      await expect(box).toBeVisible({ timeout: 2000 });
      return box;
    } catch {
      // Not open yet; press again once listeners are attached.
    }
  }
  await expect(box).toBeVisible();
  return box;
}

/**
 * The palette dialog itself. All option and tab queries go through it so
 * page content behind the modal (native selects, quick-select buttons)
 * can never satisfy them instead.
 */
function palette(page: Page) {
  return page.getByRole("dialog", { name: "Search and commands" });
}

/**
 * Fills the palette and waits for the expected hit before the caller
 * presses Enter or clicks. The palette loads threads and repos over the
 * network after it opens, so acting immediately after fill races the
 * fetch and flakes under load.
 */
async function fillAndWaitForOption(
  page: Page,
  box: Locator,
  text: string,
  name: RegExp
) {
  await box.fill(text);
  await expect(
    palette(page).getByRole("option", { name }).first()
  ).toBeVisible();
}

test.describe("palette search scopes", () => {
  test("empty palette shows commands, threads, repos, and scope tabs", async ({ page }) => {
    await page.goto("/");
    const box = await openPalette(page);
    const dialog = palette(page);

    await expect(box).toHaveValue("");
    await expect(dialog.getByRole("option", { name: /Refresh from GitHub/ })).toBeVisible();
    await expect(dialog.getByRole("option", { name: /Fix flaky login redirect/ })).toBeVisible();
    await expect(dialog.getByRole("option", { name: /^acme\/web/ })).toBeVisible();
    await expect(dialog.getByRole("button", { name: /^All/ })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText(/the scopes above narrow the list/)).toBeVisible();
  });

  test("Enter on a thread opens it in the drawer", async ({ page }) => {
    await page.goto("/");
    const box = await openPalette(page);
    await fillAndWaitForOption(page, box, "flaky", /Fix flaky login redirect/);

    await page.keyboard.press("Enter");

    const drawer = page.getByRole("dialog", { name: "Preview drawer" });
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText("Fix flaky login redirect");

    await page.keyboard.press("Escape");
    await expect(drawer).not.toBeVisible();
  });

  test("Enter on a thread outside the current filter still opens the drawer", async ({ page }) => {
    await page.goto("/?type=release");
    await expect(page.getByRole("option", { name: /Fix flaky login redirect/ })).toHaveCount(0);

    const box = await openPalette(page);
    await fillAndWaitForOption(page, box, "flaky", /Fix flaky login redirect/);
    await palette(page).getByRole("option", { name: /Fix flaky login redirect/ }).first().click();

    const drawer = page.getByRole("dialog", { name: "Preview drawer" });
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText("Fix flaky login redirect");
    await expect(page).toHaveURL(/type=release/);
  });

  test("Shift+Enter on a thread filters the inbox to its repository", async ({ page }) => {
    await page.goto("/");
    const box = await openPalette(page);
    await fillAndWaitForOption(page, box, "flaky", /Fix flaky login redirect/);

    await page.keyboard.press("Shift+Enter");

    await expect(page).toHaveURL(/\?repo=acme--web$/);
    // All 10 acme/web notifications are resolved receipts sitting in the tray.
    await expect(inboxRows(page)).toHaveCount(0);
    await expect(page.getByText("Nothing needs review in acme/web")).toBeVisible();
    await expect(page.getByRole("button", { name: "Clear 10" })).toBeVisible();
  });

  test("repo rows filter the inbox to it; threads sharing the name rank first", async ({
    page,
  }) => {
    await page.goto("/");
    const box = await openPalette(page);
    await box.fill("mobile");

    // The thread whose subtitle names the repo ties with the repo row and
    // keeps the top hit; arrows or a click still reach the repo in one move.
    const dialog = palette(page);
    await expect(dialog.getByRole("option").first()).toContainText("Add empty state for inbox");
    await dialog.getByRole("option", { name: /^acme\/mobile/ }).click();

    await expect(page).toHaveURL(/\?repo=acme--mobile$/);
    await expect(inboxRows(page)).toHaveCount(MOBILE_ACTIONABLE_IDS.length);
    await expect.poll(() => inboxNotificationIds(page)).toEqual(MOBILE_ACTIONABLE_IDS);
  });

  test("repo: scopes to repositories only", async ({ page }) => {
    await page.goto("/");
    const box = await openPalette(page);
    await box.fill("repo:acme");
    const dialog = palette(page);

    await expect(dialog.getByRole("option", { name: /^acme\/web/ })).toBeVisible();
    await expect(dialog.getByRole("option", { name: /^acme\/api/ })).toBeVisible();
    await expect(dialog.getByRole("option", { name: /^acme\/mobile/ })).toBeVisible();
    await expect(dialog.getByRole("option", { name: /Fix flaky/ })).toHaveCount(0);
    await expect(page.getByText("repo: repos only")).toBeVisible();
    await expect(dialog.getByRole("button", { name: /^Repos/ })).toHaveAttribute("aria-pressed", "true");
  });

  test("qualifier completion fills repo: and keeps the palette open", async ({ page }) => {
    await page.goto("/");
    const box = await openPalette(page);
    await fillAndWaitForOption(page, box, "r", /^repo:/);

    await page.keyboard.press("Enter");

    await expect(box).toHaveValue("repo:");
    await expect(page.getByRole("dialog", { name: "Search and commands" })).toBeVisible();
  });

  test("qualifier completion fills type: too", async ({ page }) => {
    await page.goto("/");
    const box = await openPalette(page);
    await box.fill("t");
    const dialog = palette(page);

    await expect(dialog.getByRole("option", { name: /^type:/ })).toBeVisible();
    await page.keyboard.press("Enter");

    await expect(box).toHaveValue("type:");
    await expect(dialog.getByRole("option", { name: /^Release/ })).toBeVisible();
  });

  test("scope tabs rewrite the query and stay in sync with typing", async ({ page }) => {
    await page.goto("/");
    const box = await openPalette(page);
    const dialog = palette(page);

    await dialog.getByRole("button", { name: /^Types/ }).click();
    await expect(box).toHaveValue("type:");
    await expect(dialog.getByRole("option", { name: /^Release/ })).toBeVisible();

    await dialog.getByRole("button", { name: /^All/ }).click();
    await expect(box).toHaveValue("");

    await box.fill("acme");
    await dialog.getByRole("button", { name: /^Repos/ }).click();
    await expect(box).toHaveValue("repo:acme");
  });

  test("filter shows the four dimensions with current values; Repository drills in", async ({
    page,
  }) => {
    await page.goto("/");
    const box = await openPalette(page);
    await box.fill("filter");
    const dialog = palette(page);

    const repo = dialog.getByRole("option", { name: /^Repository/ });
    await expect(repo).toContainText("Currently: All repositories");
    await expect(dialog.getByRole("option", { name: /^Type/ })).toContainText("Currently: All types");
    await expect(dialog.getByRole("option", { name: /^State/ })).toContainText("Currently: Unread");
    await expect(dialog.getByRole("option", { name: /^Age/ })).toContainText("Currently: All time");

    await repo.click();
    await expect(box).toHaveValue("repo:");
  });

  test("type: lists server types and filters the inbox", async ({ page }) => {
    await page.goto("/");
    const box = await openPalette(page);
    await box.fill("type:rel");

    await palette(page).getByRole("option", { name: /^Release/ }).click();

    await expect(page).toHaveURL(/\?type=release$/);
    await expect.poll(() => inboxNotificationIds(page)).toEqual(RELEASE_IDS);
  });

  test("state: and age: filter the inbox too", async ({ page }) => {
    await page.goto("/");
    const box = await openPalette(page);
    await box.fill("state:don");

    await palette(page).getByRole("option", { name: /^Done/ }).click();
    await expect(page).toHaveURL(/\?state=done$/);

    // Fresh inbox so the age assertion reads exact rows, not an intersection.
    // Filter memory restores the last set on bare visits, so clear it here
    // to keep this assertion on defaults.
    await page.evaluate(() => localStorage.clear());
    await page.goto("/");
    await openPalette(page);
    const fresh = page.getByRole("combobox", { name: /Search threads/ });
    await fresh.fill("age:24");

    await palette(page).getByRole("option", { name: /Last 24 hours/ }).click();
    await expect(page).toHaveURL(/age=24h/);
    await expect.poll(() => inboxNotificationIds(page)).toEqual(DAY_ACTIONABLE_IDS);
  });

  test("filter values preserve the other active filters", async ({ page }) => {
    await page.goto("/?type=release");
    const box = await openPalette(page);
    await box.fill("state:don");

    await palette(page).getByRole("option", { name: /^Done/ }).click();

    await expect(page).toHaveURL(/type=release/);
    await expect(page).toHaveURL(/state=done/);
  });

  test("sidebar handoff narrows the repository list without filtering the inbox", async ({
    page,
  }) => {
    await page.goto("/");
    const box = await openPalette(page);
    await box.fill("acme");

    await palette(page).getByRole("option", { name: /Filter repository list to/ }).click();

    await expect(page.getByRole("dialog", { name: "Search and commands" })).toHaveCount(0);
    const sidebar = page.getByRole("searchbox", { name: "Filter repositories" });
    await expect(sidebar).toHaveValue("acme");
    await expect(page.getByRole("button", { name: "Filter by acme/web" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Filter by acme/api" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Filter by vendor/slow-dep" })).toHaveCount(0);
    await expect(page).not.toHaveURL(/repo=/);
  });

  test("sidebar filter narrows the list and strips qualifiers", async ({ page }) => {
    await page.goto("/");
    const sidebar = page.getByRole("searchbox", { name: "Filter repositories" });

    await sidebar.fill("mobile");
    await expect(page.getByRole("button", { name: "Filter by acme/mobile" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Filter by acme/web" })).toHaveCount(0);

    await sidebar.fill("repo:api");
    await expect(page.getByRole("button", { name: "Filter by acme/api" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Filter by acme/mobile" })).toHaveCount(0);

    await page.keyboard.press("Escape");
    await expect(sidebar).toHaveValue("");
    await expect(page.getByRole("button", { name: "Filter by acme/web" })).toBeVisible();
  });

  test("PR numbers stay searchable: 818 finds its thread", async ({ page }) => {
    await page.goto("/");
    const box = await openPalette(page);
    await box.fill("818");
    const dialog = palette(page);

    // The number belongs to two threads (the subject cycles twice through
    // the visible items); the first one opens.
    const hit = dialog.getByRole("option", { name: /\(#818\)/ }).first();
    await expect(hit).toBeVisible();
    await expect(hit).toContainText("acme/web");
    await expect(page.getByText(/repos only/)).toHaveCount(0);

    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog", { name: "Preview drawer" })).toContainText("bump sonner");
  });

  test("no matches explain themselves with the qualifier tip", async ({ page }) => {
    await page.goto("/");
    const box = await openPalette(page);
    await box.fill("zzz-no-such-thing");

    await expect(page.getByText(/No matches for/)).toBeVisible();
    await expect(page.getByText(/searches only repos/)).toBeVisible();
  });

  test("Syntax tips closes the palette and opens help", async ({ page }) => {
    await page.goto("/");
    await openPalette(page);

    await palette(page).getByRole("button", { name: "Syntax tips" }).click();

    await expect(page.getByRole("dialog", { name: "Search and commands" })).toHaveCount(0);
    await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
    await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toContainText("repo:");
  });

  test("thread rows name both actions", async ({ page }) => {
    await page.goto("/");
    const box = await openPalette(page);
    await box.fill("flaky");

    const hit = palette(page).getByRole("option", { name: /Fix flaky login redirect/ }).first();
    await expect(hit).toContainText("Open");
    await expect(hit).toContainText("Filter");
  });

  test("filter input and rows stay inside the sidebar", async ({ page }) => {
    // The input and rows once ran edge-to-edge, so the input's right
    // border and focus ring were clipped by the scrollable aside.
    await page.goto("/");
    const input = page.getByRole("searchbox", { name: "Filter repositories" });
    await expect(input).toBeVisible();
    // Focus the way the report did: the ring must fit inside, not just the box.
    await input.click();
    const box = await page.evaluate(() => {
      const asideEl = document.querySelector("aside.filter-aside");
      const scrollEl = asideEl?.querySelector("[data-sidebar-scroll]");
      const inputEl = document.querySelector('input[aria-label="Filter repositories"]');
      if (!asideEl || !scrollEl || !inputEl) throw new Error("sidebar filter not rendered");
      const rows = [
        ...asideEl.querySelectorAll("section[aria-label='Repository filters'] button"),
      ];
      const ar = asideEl.getBoundingClientRect();
      const sr = scrollEl.getBoundingClientRect();
      const ir = inputEl.getBoundingClientRect();
      return {
        aside: { left: ar.left, right: ar.right },
        scroller: {
          left: sr.left,
          right: sr.right,
          clientWidth: scrollEl.clientWidth,
          scrollWidth: scrollEl.scrollWidth,
          overflowX: getComputedStyle(scrollEl).overflowX,
        },
        asideOverflowX: getComputedStyle(asideEl).overflowX,
        input: { left: ir.left, right: ir.right },
        rowLefts: rows.map((el) => el.getBoundingClientRect().left),
        rowRights: rows.map((el) => el.getBoundingClientRect().right),
      };
    });
    // Border plus the 2px focus-visible ring need room on both sides.
    expect(box.input.left - box.scroller.left).toBeGreaterThanOrEqual(2);
    expect(box.scroller.right - box.input.right).toBeGreaterThanOrEqual(2);
    // Rows are full-bleed by design but must never cross the scroll container edge.
    for (const left of box.rowLefts) {
      expect(left).toBeGreaterThanOrEqual(box.scroller.left - 0.5);
    }
    for (const right of box.rowRights) {
      expect(right).toBeLessThanOrEqual(box.scroller.right + 0.5);
    }
    // The inner scroll wrapper hides horizontal overflow while the outer aside
    // stays unclipped so the gutter resize handle is fully grabbable.
    expect(box.scroller.overflowX).toBe("hidden");
    expect(box.scroller.scrollWidth).toBeLessThanOrEqual(box.scroller.clientWidth);
    expect(box.asideOverflowX).toBe("visible");
  });

  test("sidebar resize handle sits unclipped in the gutter and stays pinned when scrolling", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 360 });
    await page.goto("/");
    const handle = page.getByRole("separator", { name: "Resize filters sidebar" });
    await expect(handle).toBeVisible();

    const geometry = await page.evaluate(() => {
      const asideEl = document.querySelector("aside.filter-aside");
      const scrollEl = asideEl?.querySelector("[data-sidebar-scroll]");
      const handleEl = document.querySelector('[role="separator"][aria-label="Resize filters sidebar"]');
      const mainCol = asideEl?.nextElementSibling;
      if (!asideEl || !scrollEl || !handleEl || !mainCol) {
        throw new Error("sidebar resize layout not rendered");
      }
      // Scroll the repository list all the way down to confirm the handle stays pinned.
      scrollEl.scrollTop = scrollEl.scrollHeight;
      const ar = asideEl.getBoundingClientRect();
      const sr = scrollEl.getBoundingClientRect();
      const hr = handleEl.getBoundingClientRect();
      const mr = mainCol.getBoundingClientRect();
      const inputEl = asideEl.querySelector('input[aria-label="Filter repositories"]');
      const ir = inputEl?.getBoundingClientRect();
      const hit = document.elementFromPoint(hr.left + hr.width / 2, hr.top + hr.height / 2);
      const scrollbarCss = [...document.styleSheets]
        .flatMap((sheet) => {
          try {
            return [...sheet.cssRules];
          } catch {
            return [];
          }
        })
        .map((rule) => rule.cssText)
        .filter((text) => text.includes("subtle-scrollbar"));
      return {
        aside: { top: ar.top, bottom: ar.bottom, right: ar.right, width: ar.width },
        scroller: {
          hasSubtleClass: scrollEl.classList.contains("subtle-scrollbar"),
          scrollbarWidthPx: (scrollEl as HTMLElement).offsetWidth - scrollEl.clientWidth,
          scrollWidth: scrollEl.scrollWidth,
          clientWidth: scrollEl.clientWidth,
          right: sr.right,
        },
        inputRight: ir?.right ?? null,
        scrollbarRuleCount: scrollbarCss.length,
        handle: {
          top: hr.top,
          bottom: hr.bottom,
          left: hr.left,
          right: hr.right,
          width: hr.width,
          height: hr.height,
        },
        mainLeft: mr.left,
        scrollTop: scrollEl.scrollTop,
        hitIsHandle: hit === handleEl || handleEl.contains(hit),
        pageOverflowX: document.documentElement.scrollWidth > window.innerWidth,
      };
    });

    // Full 16px gutter hit area between the sidebar and inbox column, never clipped.
    expect(geometry.handle.width).toBeGreaterThanOrEqual(14);
    expect(geometry.handle.left).toBeGreaterThanOrEqual(geometry.aside.right - 0.5);
    expect(geometry.handle.right).toBeLessThanOrEqual(geometry.mainLeft + 0.5);
    expect(geometry.pageOverflowX).toBe(false);
    // Scoped subtle scrollbar stays slimmer than the ~15px OS default while remaining grabbable.
    expect(geometry.scroller.hasSubtleClass).toBe(true);
    expect(geometry.scrollbarRuleCount).toBeGreaterThanOrEqual(4);
    expect(geometry.scroller.scrollbarWidthPx).toBeLessThanOrEqual(12);
    expect(geometry.scroller.scrollWidth).toBeLessThanOrEqual(geometry.scroller.clientWidth);
    expect(geometry.inputRight).not.toBeNull();
    expect(geometry.scroller.right - geometry.inputRight!).toBeGreaterThanOrEqual(2);
    // Scrolling the sidebar must not scroll the resize handle away or block hit-testing.
    expect(geometry.scrollTop).toBeGreaterThan(0);
    expect(Math.abs(geometry.handle.top - geometry.aside.top)).toBeLessThanOrEqual(1);
    expect(Math.abs(geometry.handle.bottom - geometry.aside.bottom)).toBeLessThanOrEqual(1);
    expect(geometry.hitIsHandle).toBe(true);

    // Dragging from the center of the gutter resizes cleanly by delta without jumping.
    const startX = geometry.handle.left + geometry.handle.width / 2;
    const startY = geometry.handle.top + geometry.handle.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    const widthAfterDown = await page.evaluate(
      () => document.querySelector("aside.filter-aside")!.getBoundingClientRect().width
    );
    expect(Math.abs(widthAfterDown - geometry.aside.width)).toBeLessThanOrEqual(1);

    await page.mouse.move(startX + 64, startY, { steps: 4 });
    await page.mouse.up();
    const widthAfterDrag = await page.evaluate(
      () => document.querySelector("aside.filter-aside")!.getBoundingClientRect().width
    );
    expect(Math.abs(widthAfterDrag - (geometry.aside.width + 64))).toBeLessThanOrEqual(2);

    // Dragging past max width and releasing outside the gutter clears the highlight.
    const clampedStart = await handle.boundingBox();
    expect(clampedStart).not.toBeNull();
    await page.mouse.move(
      clampedStart!.x + clampedStart!.width / 2,
      clampedStart!.y + clampedStart!.height / 2
    );
    await page.mouse.down();
    await page.mouse.move(clampedStart!.x + 400, clampedStart!.y + clampedStart!.height / 2, {
      steps: 4,
    });
    await page.mouse.up();
    const afterClampedRelease = await page.evaluate(() => {
      const asideEl = document.querySelector("aside.filter-aside")!;
      const handleEl = document.querySelector(
        '[role="separator"][aria-label="Resize filters sidebar"]'
      )!;
      return {
        width: asideEl.getBoundingClientRect().width,
        indicatorOpacity: (handleEl.querySelector("span") as HTMLElement | null)?.style.opacity,
      };
    });
    expect(Math.abs(afterClampedRelease.width - 480)).toBeLessThanOrEqual(1);
    expect(afterClampedRelease.indicatorOpacity).toBe("0");

    // Double-click resets back to the default width.
    await handle.dblclick();
    const widthAfterReset = await page.evaluate(
      () => document.querySelector("aside.filter-aside")!.getBoundingClientRect().width
    );
    expect(Math.abs(widthAfterReset - 256)).toBeLessThanOrEqual(1);
  });

  test("sidebar resize handle stays visible and shows ew-resize when there is no scrollbar", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");
    const handle = page.getByRole("separator", { name: "Resize filters sidebar" });
    await expect(handle).toBeVisible();
    await expect(page.getByRole("button", { name: "Filter by acme/web" })).toBeVisible();

    // Collapse type filters so the populated sidebar fits without a vertical scrollbar.
    await page.getByRole("button", { name: /collapse type filters/i }).click();
    await expect(page.getByRole("button", { name: /expand type filters/i })).toBeVisible();

    const state = await page.evaluate(() => {
      const asideEl = document.querySelector("aside.filter-aside");
      const scrollEl = asideEl?.querySelector("[data-sidebar-scroll]");
      const handleEl = document.querySelector(
        '[role="separator"][aria-label="Resize filters sidebar"]'
      );
      const mainCol = asideEl?.nextElementSibling;
      if (!asideEl || !scrollEl || !handleEl || !mainCol) {
        throw new Error("sidebar resize layout not rendered");
      }
      const ar = asideEl.getBoundingClientRect();
      const hr = handleEl.getBoundingClientRect();
      const mr = mainCol.getBoundingClientRect();
      const hit = document.elementFromPoint(hr.left + hr.width / 2, hr.top + hr.height / 2);
      return {
        hasScrollbar: scrollEl.scrollHeight > scrollEl.clientHeight,
        aside: { right: ar.right, width: ar.width, height: ar.height },
        mainLeft: mr.left,
        handle: {
          left: hr.left,
          right: hr.right,
          top: hr.top,
          width: hr.width,
          height: hr.height,
          display: getComputedStyle(handleEl).display,
          cursor: getComputedStyle(handleEl).cursor,
        },
        hitIsHandle: hit === handleEl || handleEl.contains(hit),
        hitCursor: hit ? getComputedStyle(hit).cursor : null,
      };
    });

    expect(state.hasScrollbar).toBe(false);
    expect(state.handle.display).toBe("flex");
    expect(state.handle.width).toBeGreaterThanOrEqual(14);
    expect(state.handle.height).toBeGreaterThan(0);
    expect(state.handle.left).toBeGreaterThanOrEqual(state.aside.right - 0.5);
    expect(state.handle.right).toBeLessThanOrEqual(state.mainLeft + 0.5);
    expect(state.handle.cursor).toBe("ew-resize");
    expect(state.hitIsHandle).toBe(true);
    expect(state.hitCursor).toBe("ew-resize");

    // Hover reveals the indicator and dragging resizes cleanly without a scrollbar.
    const startX = state.handle.left + state.handle.width / 2;
    const startY = state.handle.top + state.handle.height / 2;
    await page.mouse.move(startX, startY);
    await expect(handle.locator("span")).toHaveCSS("opacity", "1");

    await page.mouse.down();
    await page.mouse.move(startX + 48, startY, { steps: 4 });
    await page.mouse.up();
    const widthAfterDrag = await page.evaluate(
      () => document.querySelector("aside.filter-aside")!.getBoundingClientRect().width
    );
    expect(Math.abs(widthAfterDrag - (state.aside.width + 48))).toBeLessThanOrEqual(2);
  });
});
