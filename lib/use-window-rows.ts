"use client";

import * as React from "react";
import {
  measureElement as measureRowElement,
  useVirtualizer,
  useWindowVirtualizer,
  type Virtualizer,
} from "@tanstack/react-virtual";

/** Lists up to this length render every row; longer ones render a window. */
export const VIRTUALIZE_PAST = 50;

/** The parts of a virtualizer a list renders and scrolls with. */
export type RowWindow = Pick<
  Virtualizer<Window | HTMLElement, Element>,
  "getVirtualItems" | "getTotalSize" | "measureElement" | "scrollToIndex"
>;

type Options = {
  count: number;
  /** Expected row height in pixels, used until a row has been measured. */
  estimateSize: number;
  getItemKey: (index: number) => string;
  /** Space between rows in pixels, matching the list's own gap. */
  gap?: number;
  /** Rows rendered beyond each edge of the window. */
  overscan?: number;
  /** Virtualize only past this many rows. */
  threshold?: number;
  /**
   * What the list scrolls with. "window" for lists in the page flow;
   * "nearest" for lists inside a scrolling panel, falling back to the window
   * when no ancestor scrolls.
   */
  scrollParent?: "window" | "nearest";
};

const useIsomorphicLayoutEffect =
  typeof document !== "undefined" ? React.useLayoutEffect : React.useEffect;

/** The closest ancestor that scrolls its overflow, or null for the window. */
function nearestScrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const { overflowY } = getComputedStyle(p);
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") return p;
  }
  return null;
}

/**
 * Renders a long list as a window of rows that scrolls with the page or
 * with the panel around it.
 *
 * Returns the virtualizer only when the list is longer than the threshold;
 * shorter lists render every row as before. Pass `listRef` as the list
 * element's ref in both cases so its offset is measured once the list grows.
 * Position each row at `item.start - scrollMargin`.
 *
 * Rows that measure zero height fall back to the estimate. A real browser
 * never lays a row out at zero height, but a DOM without layout does, and
 * zero-height rows would make every row fit the window.
 */
export function useWindowRows({
  count,
  estimateSize,
  getItemKey,
  gap = 0,
  overscan = 8,
  threshold = VIRTUALIZE_PAST,
  scrollParent = "window",
}: Options) {
  const listEl = React.useRef<HTMLElement | null>(null);
  const listRef = React.useCallback((el: HTMLElement | null) => {
    listEl.current = el;
  }, []);
  const enabled = count > threshold;
  const [scrollMargin, setScrollMargin] = React.useState(0);
  // Null scrolls with the window.
  const [panel, setPanel] = React.useState<HTMLElement | null>(null);

  // The virtualizer works in scroll coordinates, so it needs the distance
  // from the top of the scrolled content to the list. Content above the
  // list can change height, so remeasure whenever that content resizes.
  useIsomorphicLayoutEffect(() => {
    if (!enabled) return;
    const list = listEl.current;
    if (!list) return;
    const parent = scrollParent === "nearest" ? nearestScrollParent(list) : null;
    setPanel(parent);
    const measure = () => {
      const top = parent
        ? list.getBoundingClientRect().top - parent.getBoundingClientRect().top + parent.scrollTop
        : list.getBoundingClientRect().top + window.scrollY;
      setScrollMargin((prev) => (Math.abs(prev - top) < 1 ? prev : top));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    if (parent) {
      observer.observe(parent);
      for (const child of Array.from(parent.children)) observer.observe(child);
    } else {
      observer.observe(document.body);
    }
    return () => observer.disconnect();
  }, [enabled, scrollParent]);

  const shared = {
    count,
    estimateSize: () => estimateSize,
    getItemKey,
    gap,
    overscan,
    scrollMargin,
    measureElement: (
      element: Element,
      entry: ResizeObserverEntry | undefined,
      instance: Virtualizer<Window, Element> | Virtualizer<HTMLElement, Element>
    ) => {
      const size = measureRowElement(
        element,
        entry,
        instance as Virtualizer<HTMLElement, Element>
      );
      return size > 0 ? size : estimateSize;
    },
  };
  // Both hooks always run; only the one matching the scroll parent is on.
  const windowRows = useWindowVirtualizer({ ...shared, enabled: enabled && panel === null });
  const panelRows = useVirtualizer({
    ...shared,
    enabled: enabled && panel !== null,
    getScrollElement: () => panel,
  });
  const virtualizer: RowWindow | null = !enabled ? null : panel ? panelRows : windowRows;

  return { listRef, virtualizer, scrollMargin };
}
