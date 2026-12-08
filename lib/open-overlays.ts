import * as React from "react";

/**
 * Counts open menus and popovers so global keyboard shortcuts can stand
 * down while one owns the keyboard. The inbox reads this on every keydown;
 * a counter keeps that check O(1) instead of scanning the DOM per key.
 */
let openCount = 0;

/** True while at least one registered menu or popover is open. */
export function hasOpenOverlay(): boolean {
  return openCount > 0;
}

// Layout effect so the count is current before the next key event lands.
const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? React.useLayoutEffect : React.useEffect;

/** Registers this menu or popover as open for as long as `open` is true. */
export function useOpenOverlay(open: boolean): void {
  useIsomorphicLayoutEffect(() => {
    if (!open) return;
    openCount += 1;
    return () => {
      openCount -= 1;
    };
  }, [open]);
}
