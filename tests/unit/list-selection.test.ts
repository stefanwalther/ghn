import { describe, expect, test } from "vitest";
import {
  applySelectionGesture,
  EMPTY_LIST_SELECTION,
  extendSelection,
  gestureForClick,
  selectAllVisible,
  selectionDiff,
  selectionKey,
  type ListSelection,
} from "@/lib/list-selection";

const order = ["a", "b", "c", "d", "e"];

function run(start: ListSelection, ...steps: Array<[string, "only" | "toggle" | "range"]>) {
  return steps.reduce((s, [id, g]) => applySelectionGesture(order, s, id, g), start);
}

describe("list selection gestures", () => {
  test("plain click selects only the clicked row", () => {
    const s = run({ selected: ["a", "c"], anchor: "c", base: [] }, ["d", "only"]);
    expect(s.selected).toEqual(["d"]);
    expect(s.anchor).toBe("d");
  });

  test("toggle adds and removes one row and keeps the rest", () => {
    const added = run(EMPTY_LIST_SELECTION, ["b", "toggle"], ["d", "toggle"]);
    expect(added.selected).toEqual(["b", "d"]);
    const removed = run(added, ["b", "toggle"]);
    expect(removed.selected).toEqual(["d"]);
  });

  test("toggle from 'all' starts a selection with that row", () => {
    expect(run(EMPTY_LIST_SELECTION, ["c", "toggle"]).selected).toEqual(["c"]);
  });

  test("range selects from the anchor in display order, both directions", () => {
    expect(run(EMPTY_LIST_SELECTION, ["b", "only"], ["d", "range"]).selected).toEqual([
      "b",
      "c",
      "d",
    ]);
    expect(run(EMPTY_LIST_SELECTION, ["d", "only"], ["b", "range"]).selected).toEqual([
      "b",
      "c",
      "d",
    ]);
  });

  test("repeated ranges grow and shrink from the same anchor", () => {
    const s = run(EMPTY_LIST_SELECTION, ["a", "only"], ["e", "range"], ["c", "range"]);
    expect(s.selected).toEqual(["a", "b", "c"]);
    expect(s.anchor).toBe("a");
  });

  test("a range after a toggle keeps the rows selected before it", () => {
    const s = run(EMPTY_LIST_SELECTION, ["a", "only"], ["c", "toggle"], ["e", "range"]);
    expect(s.selected).toEqual(["a", "c", "d", "e"]);
  });

  test("a range keeps checked rows that left the visible order", () => {
    // a..e were visible; a range from a reached d and e. Then d and e were
    // hidden (a collapsed section), leaving only a, b, c in order.
    const ranged = run(EMPTY_LIST_SELECTION, ["a", "only"], ["e", "range"]);
    const visible = ["a", "b", "c"];
    const s = applySelectionGesture(visible, ranged, "b", "range");
    expect(s.selected).toEqual(["a", "b", "d", "e"]);
    // The visible part still shrinks from the anchor.
    expect(applySelectionGesture(visible, s, "a", "range").selected).toEqual(["a", "d", "e"]);
  });

  test("range without an anchor adds the target and anchors there", () => {
    const s = run({ selected: ["a"], anchor: null, base: [] }, ["c", "range"]);
    expect(s.selected).toEqual(["a", "c"]);
    expect(s.anchor).toBe("c");
    expect(run(s, ["e", "range"]).selected).toEqual(["a", "c", "d", "e"]);
  });

  test("targets outside the visible list change nothing", () => {
    const start: ListSelection = { selected: ["a"], anchor: "a", base: [] };
    expect(run(start, ["zzz", "toggle"])).toBe(start);
  });

  test("hidden selections survive toggles and ranges", () => {
    const s = run({ selected: ["hidden", "a"], anchor: "a", base: ["hidden"] }, ["c", "range"]);
    expect(s.selected).toEqual(["a", "b", "c", "hidden"]);
  });
});

describe("gestureForClick", () => {
  test("maps modifiers to gestures, Shift winning", () => {
    const none = { shiftKey: false, metaKey: false, ctrlKey: false };
    expect(gestureForClick(none)).toBe("only");
    expect(gestureForClick({ ...none, metaKey: true })).toBe("toggle");
    expect(gestureForClick({ ...none, ctrlKey: true })).toBe("toggle");
    expect(gestureForClick({ ...none, shiftKey: true, metaKey: true })).toBe("range");
  });
});

describe("selectAllVisible", () => {
  test("adds every visible row and keeps hidden selections", () => {
    const s = selectAllVisible(order, { selected: ["hidden", "c"], anchor: "c", base: [] });
    expect(s.selected).toEqual(["a", "b", "c", "d", "e", "hidden"]);
    expect(s.anchor).toBe("c");
  });

  test("a range after select-all grows from the full set", () => {
    const all = selectAllVisible(["a", "b", "c"], { selected: [], anchor: "b", base: [] });
    const s = applySelectionGesture(["a", "b", "c"], all, "c", "range");
    expect(s.selected).toEqual(["a", "b", "c"]);
  });
});

describe("selectionDiff and selectionKey", () => {
  test("reports added and removed ids", () => {
    expect(selectionDiff(["a", "b", "c"], ["c", "d"])).toEqual({
      added: ["d"],
      removed: ["a", "b"],
    });
  });

  test("the key ignores order", () => {
    expect(selectionKey(["b", "a"])).toBe(selectionKey(["a", "b"]));
    expect(selectionKey([])).toBe("[]");
  });

  test("the key never merges different selections", () => {
    expect(selectionKey(["a\u0000b"])).not.toBe(selectionKey(["a", "b"]));
    expect(selectionKey(["a,b"])).not.toBe(selectionKey(["a", "b"]));
    expect(JSON.parse(selectionKey(["b", "a\u0000c"]))).toEqual(["a\u0000c", "b"]);
  });
});

describe("extendSelection", () => {
  test("without an anchor the focused row starts the range", () => {
    const s = extendSelection(order, EMPTY_LIST_SELECTION, "b", "c");
    expect(s.selected).toEqual(["b", "c"]);
    expect(s.anchor).toBe("b");
  });

  test("keeps earlier picks outside the new range", () => {
    const s = extendSelection(order, { selected: ["e"], anchor: null, base: [] }, "a", "b");
    expect(s.selected).toEqual(["a", "b", "e"]);
  });

  test("an existing anchor wins over the focused row", () => {
    const s = extendSelection(order, { selected: ["a"], anchor: "a", base: [] }, "c", "d");
    expect(s.selected).toEqual(["a", "b", "c", "d"]);
  });
});
