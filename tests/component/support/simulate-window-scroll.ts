import { vi } from "vitest";

/**
 * The test DOM has no layout, so `window.scrollTo` cannot move the page and
 * the page has no height to scroll through. Stand in for the browser: give
 * the page a tall height, record the offset a scroll asks for, and fire the
 * scroll event a window virtualizer listens for.
 *
 * Restore with `vi.restoreAllMocks()`.
 */
export function simulateWindowScroll(pageHeight = 1_000_000) {
  let offset = 0;
  vi.spyOn(document.documentElement, "scrollHeight", "get").mockReturnValue(pageHeight);
  vi.spyOn(window, "scrollY", "get").mockImplementation(() => offset);
  vi.spyOn(window, "scrollTo").mockImplementation(((options?: ScrollToOptions | number) => {
    offset = typeof options === "number" ? offset : (options?.top ?? offset);
    window.dispatchEvent(new Event("scroll"));
  }) as typeof window.scrollTo);
  return {
    get offset() {
      return offset;
    },
  };
}
