/**
 * Desktop-style list selection for the sidebar filter lists.
 *
 * One selection per list, and that selection is the filter. The gestures
 * follow Finder, Explorer, and VS Code so muscle memory carries over:
 *
 * - "only"   plain click or Enter: select just this row.
 * - "toggle" Cmd/Ctrl+click, the row checkbox, or Space: add or remove
 *            this row and keep the rest.
 * - "range"  Shift+click or Shift+Arrow: select the rows between the anchor
 *            and this row, on top of whatever was selected before the
 *            anchor was set. Repeated Shift+clicks grow and shrink the same
 *            range instead of piling up.
 */

export type SelectionGesture = "only" | "toggle" | "range";

export interface ListSelection {
  /** Selected ids. Empty means "all": no narrowing. */
  selected: string[];
  /** Row the next range starts from; set by "only" and "toggle". */
  anchor: string | null;
  /** Selection a range is laid on top of, captured when the anchor moved. */
  base: string[];
}

export const EMPTY_LIST_SELECTION: ListSelection = {
  selected: [],
  anchor: null,
  base: [],
};

/**
 * Orders ids by their position in the visible list. Ids that are not
 * visible (collapsed or searched away) keep their relative order and go
 * last, so the result is stable and nothing selected is ever dropped.
 */
function inDisplayOrder(order: string[], ids: Iterable<string>): string[] {
  const position = new Map(order.map((id, i) => [id, i]));
  const unique = [...new Set(ids)];
  const visible = unique
    .filter((id) => position.has(id))
    .sort((a, b) => (position.get(a) as number) - (position.get(b) as number));
  const hidden = unique.filter((id) => !position.has(id));
  return [...visible, ...hidden];
}

/**
 * Applies one gesture to a list selection.
 *
 * `order` is the visible list in display order. Targets outside it are
 * ignored, because a row the user cannot see cannot be clicked.
 */
export function applySelectionGesture(
  order: string[],
  state: ListSelection,
  target: string,
  gesture: SelectionGesture
): ListSelection {
  if (!order.includes(target)) return state;

  if (gesture === "only") {
    return { selected: [target], anchor: target, base: [] };
  }

  if (gesture === "toggle") {
    const has = state.selected.includes(target);
    const selected = has
      ? state.selected.filter((id) => id !== target)
      : inDisplayOrder(order, [...state.selected, target]);
    return {
      selected,
      anchor: target,
      base: selected.filter((id) => id !== target),
    };
  }

  // Range. Without a usable anchor the target becomes the anchor and the
  // range degrades to adding that one row, so Shift+click never clears.
  const anchorIdx = state.anchor === null ? -1 : order.indexOf(state.anchor);
  if (anchorIdx === -1) {
    return {
      selected: inDisplayOrder(order, [...state.selected, target]),
      anchor: target,
      base: state.selected.filter((id) => id !== target),
    };
  }
  const targetIdx = order.indexOf(target);
  const [from, to] =
    anchorIdx <= targetIdx ? [anchorIdx, targetIdx] : [targetIdx, anchorIdx];
  // The visible part is rebuilt from the base and the new interval, so a
  // range can shrink. Rows outside `order` (a collapsed section) cannot be
  // part of the interval, so whatever is selected there stays selected.
  const hidden = state.selected.filter((id) => !order.includes(id));
  return {
    selected: inDisplayOrder(order, [...state.base, ...order.slice(from, to + 1), ...hidden]),
    anchor: state.anchor,
    base: state.base,
  };
}

/** Which gesture a pointer click with these modifiers means. */
export function gestureForClick(e: {
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
}): SelectionGesture {
  // Shift wins so Shift+Cmd still extends a range.
  if (e.shiftKey) return "range";
  if (e.metaKey || e.ctrlKey) return "toggle";
  return "only";
}

/**
 * Selects every visible row on top of the current selection (Cmd/Ctrl+A).
 * Hidden selections stay; the anchor is kept so Shift+click still works.
 */
export function selectAllVisible(order: string[], state: ListSelection): ListSelection {
  const selected = inDisplayOrder(order, [...state.selected, ...order]);
  return { selected, anchor: state.anchor, base: selected };
}

/** What a selection change adds and removes, for previews and undo. */
export function selectionDiff(
  before: string[],
  after: string[]
): { added: string[]; removed: string[] } {
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  return {
    added: after.filter((id) => !beforeSet.has(id)),
    removed: before.filter((id) => !afterSet.has(id)),
  };
}

/**
 * Stable identity of a selection, ignoring order. JSON keeps every id
 * intact, so no two different selections share a key, and `JSON.parse`
 * gives the sorted ids back.
 */
export function selectionKey(ids: string[]): string {
  return JSON.stringify([...ids].sort());
}

/**
 * Keyboard range (Shift+Arrow, Shift+Home/End) from the focused `origin`
 * row to `target`. Without a usable anchor the origin becomes the anchor,
 * so the row the user started on is part of the range, as in Finder and
 * Explorer.
 */
export function extendSelection(
  order: string[],
  state: ListSelection,
  origin: string,
  target: string
): ListSelection {
  const anchored =
    state.anchor !== null && order.includes(state.anchor)
      ? state
      : { ...state, anchor: origin, base: state.selected.filter((id) => id !== origin) };
  return applySelectionGesture(order, anchored, target, "range");
}
