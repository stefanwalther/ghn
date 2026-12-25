"use client";

import * as React from "react";
import { flushSync } from "react-dom";
import { Check, ChevronDown, Minus, Plus, Undo2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { SyncSpinner } from "@/components/ui/sync-spinner";
import { WokeIndicator } from "@/components/woke-indicator";
import { RepoBulkMenu, RepoSnoozeMenu } from "@/components/inbox/repo-snooze-menu";
import type { RepoBulkTarget } from "@/components/inbox/repo-snooze-menu";
import type { DigestGroup } from "@/components/inbox/digest-section";
import { rankSearch } from "@/lib/search";
import { stripScopePrefix } from "@/lib/palette-commands";
import { summarizeRepoSelection } from "@/lib/inbox-state";
import type { RepoSelectionSummary } from "@/lib/inbox-state";
import {
  applySelectionGesture,
  extendSelection,
  gestureForClick,
  selectAllVisible,
  selectionDiff,
  selectionKey,
  type ListSelection,
  type SelectionGesture,
} from "@/lib/list-selection";
import { cn } from "@/lib/utils";
import { useOptionalStableCallback, useStableCallback } from "@/lib/use-stable-callback";
import { useWindowRows } from "@/lib/use-window-rows";

export interface TypeFacet {
  value: string;
  label: string;
  count: number;
}

export interface RepoFacet {
  id: string;
  fullName: string;
  main: number;
  quiet: number;
  /** Not-done rows among the current filter; drives the done button. */
  pending?: number;
  /** Unread rows among the current filter; drives the read button. */
  unread?: number;
  snoozedUntil?: number | null;
  isSnoozed: boolean;
  isWoke?: boolean;
  wokeAt?: number | null;
  pinned?: boolean;
  rhythm?: string;
}

/** Bulk intent handlers plus the resolved selection, or null for single menus. */
export interface RepoBulkContext {
  members: RepoBulkTarget[];
  /** The members' ids in the same order, shared by every bulk menu. */
  memberIds: string[];
  summary: RepoSelectionSummary;
  onPin?: (ids: string[], pinned: boolean) => void;
  onSnooze: (ids: string[], snoozedUntil: number | null) => void;
  onDismissWoke?: (ids: string[]) => void;
  onRhythm: (ids: string[], rhythm: string) => void;
  rhythmDisabled?: boolean;
  onMarkAllDone: (ids: string[]) => void;
  onMarkAllRead: (ids: string[]) => void;
  onForceSync?: (ids: string[]) => void;
  onCopied?: (ids: string[], ok: boolean) => void;
  /** True when any selected member has an update in flight. */
  anyBusy: boolean;
  /** True when any selected member has a force sync in flight. */
  anySyncing: boolean;
}

// One look for "this row narrows the inbox", shared by every list so a
// selected type and a selected repository read the same. The tint, the
// filled checkbox, and the weight each carry the state on their own, so it
// stays visible in every theme, including ones whose accent is near-white.
const ROW_BASE =
  "group/row relative flex w-full select-none items-center rounded-md text-sm transition-colors duration-150 has-[[data-row-main]:focus-visible]:ring-2 has-[[data-row-main]:focus-visible]:ring-ring";
const ROW_IDLE = "text-foreground/90 hover:bg-accent hover:text-accent-foreground";
const ROW_SELECTED = "bg-primary/15 font-medium text-foreground hover:bg-primary/25";
// Live preview while Shift or Cmd/Ctrl is held over a row: what the click
// would add gets a dashed outline, what it would drop fades and strikes out.
const ROW_PREVIEW_ADD =
  "bg-primary/10 text-foreground outline-1 outline-dashed -outline-offset-1 outline-primary/60";
const ROW_PREVIEW_REMOVE = "opacity-55";

/** What a modified click on the hovered row would do to this row. */
type RowPreview = "add" | "remove" | null;

/** Square checkbox glyph; matches the multi-select dropdown checkboxes. */
function CheckGlyph({ checked, preview = null }: { checked: boolean; preview?: RowPreview }) {
  return (
    <span
      aria-hidden="true"
      data-preview={preview ?? undefined}
      className={cn(
        "flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors duration-150",
        preview === "add"
          ? "border-primary bg-primary/25 text-primary"
          : preview === "remove"
            ? "border-primary bg-transparent text-primary"
            : checked
              ? "border-primary bg-primary text-primary-foreground"
              : "border-muted-foreground/50 bg-transparent group-hover/row:border-accent-foreground/60"
      )}
    >
      {preview === "add" ? (
        <Plus className="h-3 w-3 stroke-[2.75]" />
      ) : preview === "remove" ? (
        <Minus className="h-3 w-3 stroke-[2.75]" />
      ) : checked ? (
        <Check className="h-3 w-3 stroke-[2.75]" />
      ) : null}
    </span>
  );
}

const UNDO_MS = 10_000;

/** Whether the pointer and the focus are on a selection bar, read from the DOM. */
function selectionBarHold(): UndoHold {
  const focus = Boolean(document.activeElement?.closest?.("[data-selection-bar]"));
  let hover = false;
  try {
    hover = document.querySelector("[data-selection-bar]:hover") !== null;
  } catch {
    hover = false;
  }
  return { hover, focus };
}

/** Pointer and focus hold on the selection bar, tracked apart. */
interface UndoHold {
  hover: boolean;
  focus: boolean;
}

/**
 * Calls onExpire `ms` after `token` appears. Pausing keeps the time left,
 * resuming continues from there, and a new token starts over.
 */
function usePausableExpiry(token: object | null, ms: number, paused: boolean, onExpire: () => void) {
  const remaining = React.useRef(ms);
  const expire = React.useRef(onExpire);
  expire.current = onExpire;
  React.useEffect(() => {
    remaining.current = ms;
  }, [token, ms]);
  React.useEffect(() => {
    if (!token || paused) return;
    const started = Date.now();
    const timer = window.setTimeout(() => expire.current(), remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current = Math.max(0, remaining.current - (Date.now() - started));
    };
  }, [token, paused]);
}

/**
 * Tracks whether Shift or Cmd/Ctrl is held, but only while the pointer is
 * over the sidebar, so typing elsewhere never re-renders it.
 */
function useHeldModifiers(active: boolean) {
  const [held, setHeld] = React.useState({ shift: false, mod: false });
  const sync = React.useCallback(
    (e: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => {
      const shift = e.shiftKey;
      const mod = e.metaKey || e.ctrlKey;
      setHeld((prev) => (prev.shift === shift && prev.mod === mod ? prev : { shift, mod }));
    },
    []
  );
  React.useEffect(() => {
    const reset = () => setHeld((prev) => (prev.shift || prev.mod ? { shift: false, mod: false } : prev));
    if (!active) {
      reset();
      return;
    }
    window.addEventListener("keydown", sync);
    window.addEventListener("keyup", sync);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("keydown", sync);
      window.removeEventListener("keyup", sync);
      window.removeEventListener("blur", reset);
    };
  }, [active, sync]);
  return { held, sync };
}

// Layout effect on the client so the in-flight queue is settled before the
// next gesture; plain effect on the server, where it never runs anyway.
const useIsoLayoutEffect = typeof window !== "undefined" ? React.useLayoutEffect : React.useEffect;

/**
 * Selection state for one sidebar list, and the only path that writes it:
 * row gestures, Clear, "All", Escape, and Undo all go through here. The
 * selected ids come from the inbox filter (the URL); only the anchor and
 * the range base live here. They reset whenever the filter changes from
 * somewhere else (palette, thread menu), so a stale anchor never shapes
 * the next range.
 */
function useListSelection(
  order: string[],
  selected: string[],
  /**
   * Receives the new selection, the one it replaced, and whether the
   * change may offer Undo (false when it is the Undo itself).
   */
  onChange: (next: string[], previous: string[], recordUndo: boolean) => void,
  /** Report every gesture, even one that keeps the selection (Quiet view). */
  reportUnchanged = false,
  /**
   * True while a held-modifier preview is showing for this list. A gesture
   * the route has not rendered yet then re-renders once, so the preview
   * reflects the new pending selection; otherwise gestures stay render-free.
   */
  previewing?: () => boolean
) {
  const [, setRevision] = React.useState(0);
  const memo = React.useRef<{
    anchor: string | null;
    base: string[];
    /** Key of the selection last sent to onChange, or null. */
    emitted: string | null;
    /** That selection itself, used until the prop catches up. */
    pending: string[];
    /** Keys sent to onChange that the prop has not shown yet, oldest first. */
    inflight: string[];
    /** Prop key the in-flight selections were sent on top of. */
    sentFrom: string | null;
  }>({ anchor: null, base: [], emitted: null, pending: [], inflight: [], sentFrom: null });
  const key = selectionKey(selected);

  // The page applies the filter through the router, so the prop trails our
  // own updates and can step through several of them. Retire every in-flight
  // selection the prop has now shown; any other prop value is a change from
  // somewhere else (the palette, a thread menu) and drops the queue along
  // with the range history, so an old anchor never comes back with it.
  useIsoLayoutEffect(() => {
    const m = memo.current;
    const idx = m.inflight.indexOf(key);
    if (idx !== -1) {
      m.inflight = m.inflight.slice(idx + 1);
      m.sentFrom = m.inflight.length > 0 ? key : null;
    } else if (!(m.inflight.length > 0 && key === m.sentFrom)) {
      m.inflight = [];
      m.sentFrom = null;
      m.emitted = null;
      m.anchor = null;
      m.base = [];
    }
  }, [key]);

  // Where the prop stands against what we sent. Read straight from the
  // queue rather than from the effect's bookkeeping, so a render that sees
  // a new prop (and its preview) agrees with the gesture that follows.
  function standing(): "pending" | "shown" | "external" {
    const m = memo.current;
    // The prop has not moved since we started sending: still the old
    // render, even when a request we sent has the same key (Escape back to
    // [] from a pending [A, B] while the prop still shows []).
    if (m.inflight.length > 0 && m.sentFrom === key) return "pending";
    const idx = m.inflight.indexOf(key);
    if (idx !== -1) return idx < m.inflight.length - 1 ? "pending" : "shown";
    return m.emitted === key ? "shown" : "external";
  }

  function current(): ListSelection {
    const m = memo.current;
    switch (standing()) {
      // A fast second gesture (key repeat on Shift+Down) builds on the
      // newest selection we sent while the prop still trails it.
      case "pending":
        return { selected: m.pending, anchor: m.anchor, base: m.base };
      case "shown":
        return { selected, anchor: m.anchor, base: m.base };
      default:
        // The filter changed elsewhere. A single selection still makes a
        // natural anchor so Shift+click right after works as expected.
        return {
          selected,
          anchor: selected.length === 1 ? (selected[0] as string) : null,
          base: [],
        };
    }
  }

  /** True while `k` is a selection this list sent and is still settling. */
  const owns = React.useCallback((k: string) => {
    const m = memo.current;
    return m.inflight.includes(k) || (m.inflight.length > 0 && m.sentFrom === k);
  }, []);

  function emit(from: ListSelection, next: ListSelection, recordUndo = true) {
    const m = memo.current;
    const nextKey = selectionKey(next.selected);
    const changed = nextKey !== selectionKey(from.selected);
    m.anchor = next.anchor;
    m.base = next.base;
    m.emitted = nextKey;
    m.pending = next.selected;
    if (!changed) {
      // Clicking the row that is already shown still means "show this":
      // in the Quiet view the page uses it to leave Quiet.
      if (reportUnchanged) onChange(next.selected, from.selected, recordUndo);
      return;
    }
    if (m.inflight.length === 0) m.sentFrom = key;
    m.inflight = [...m.inflight, nextKey];
    onChange(next.selected, from.selected, recordUndo);
    if (previewing?.()) setRevision((r) => r + 1);
  }

  function run(step: (state: ListSelection) => ListSelection, recordUndo = true) {
    const state = current();
    emit(state, step(state), recordUndo);
  }

  return {
    apply: (target: string, gesture: SelectionGesture) =>
      run((state) => applySelectionGesture(order, state, target, gesture)),
    /** Keyboard range from the focused row to `target`. */
    extend: (origin: string, target: string) =>
      run((state) => extendSelection(order, state, origin, target)),
    /** The selection a gesture would produce, without applying it. */
    preview: (target: string, gesture: SelectionGesture) =>
      applySelectionGesture(order, current(), target, gesture).selected,
    selectAll: () => run((state) => selectAllVisible(order, state)),
    /** The live selection, including one the route has not shown yet. */
    selected: () => current().selected,
    /** True once the route shows the newest selection this list sent. */
    settled: () => standing() !== "pending",
    /** Sets the whole selection: Clear, "All", Escape ([]) and Undo. */
    replace: (next: string[], recordUndo = true) =>
      run(
        () => ({
          selected: next,
          anchor: next.length === 1 ? (next[0] as string) : null,
          base: [],
        }),
        recordUndo
      ),
    owns,
  };
}

/** The focusable button of a rendered row, or null when it is not rendered. */
function rowButton(list: string, id: string): HTMLElement | null {
  const escaped = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(id) : id;
  return document.querySelector<HTMLElement>(
    `[data-filter-list="${list}"][data-filter-id="${escaped}"]`
  );
}

/** Moves focus within one list; returns the newly focused row's id. */
function focusSibling(
  list: string,
  from: string,
  delta: 1 | -1 | "first" | "last"
): string | null {
  const rows = [
    ...document.querySelectorAll<HTMLElement>(`[data-filter-list="${list}"][data-filter-id]`),
  ];
  const idx = rows.findIndex((el) => el.dataset.filterId === from);
  const next =
    delta === "first"
      ? rows[0]
      : delta === "last"
        ? rows[rows.length - 1]
        : idx === -1
          ? undefined
          : rows[idx + delta];
  if (!next || next.dataset.filterId === from) return null;
  next.focus();
  return next.dataset.filterId ?? null;
}

/**
 * One selectable row: checkbox, label, counts, optional actions menu.
 *
 * Mouse: click selects only this row, the checkbox or Cmd/Ctrl+click adds or
 * removes it, Shift+click selects a range. Keyboard on the focused row:
 * Enter selects only it, Space toggles it, Shift+Arrow extends the range,
 * Arrow keys and Home/End move between rows, Cmd/Ctrl+A selects every row,
 * Escape clears the list.
 */
function SelectableRow({
  list,
  id,
  name,
  ariaLabel,
  selected,
  onGesture,
  onContextMenu,
  children,
  indicator,
  trailing,
  menu,
  preview = null,
  pointer,
  keys,
}: {
  list: string;
  id: string;
  name: string;
  ariaLabel: string;
  selected: boolean;
  onGesture: (id: string, gesture: SelectionGesture) => void;
  /** What the modified click under the pointer would do to this row. */
  preview?: RowPreview;
  /** Hover tracking that drives the previews. */
  pointer?: RowPointer;
  /** List-wide keyboard commands. */
  keys?: ListKeys;
  /** Plain right-click; macOS Ctrl+click is turned into a toggle first. */
  onContextMenu?: (e: React.MouseEvent) => void;
  children: React.ReactNode;
  /** Interactive status marker rendered beside the label, outside the main button. */
  indicator?: React.ReactNode;
  trailing?: React.ReactNode;
  menu?: React.ReactNode;
}) {
  // macOS reports Ctrl+click as a context-menu event, never as a click.
  // Treat it as the toggle the user asked for; a later click event with
  // Ctrl held (some browsers send both) must not toggle it straight back.
  const ctrlToggleAt = React.useRef(0);

  return (
    <div
      className={cn(
        "group/row",
        ROW_BASE,
        selected ? ROW_SELECTED : ROW_IDLE,
        preview === "add" && ROW_PREVIEW_ADD,
        preview === "remove" && ROW_PREVIEW_REMOVE
      )}
      data-actions-row
      data-preview={preview ?? undefined}
      onKeyDown={(e) => {
        // Row navigation lives on the wrapper so it also covers the actions
        // button. Keys typed inside an open menu (portaled, but still
        // bubbling through React) belong to that menu.
        if ((e.target as HTMLElement | null)?.closest?.('[role="menu"]')) return;
        if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
          e.preventDefault();
          // The inbox list owns window-level arrow keys; keep these here.
          e.stopPropagation();
          const delta =
            e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : e.key === "Home" ? "first" : "last";
          const next = keys?.move ? keys.move(id, delta) : focusSibling(list, id, delta);
          if (next && e.shiftKey) {
            if (keys) keys.extend(id, next);
            else onGesture(next, "range");
          }
          return;
        }
        if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "a" && keys) {
          e.preventDefault();
          e.stopPropagation();
          keys.selectAll();
          return;
        }
        // Escape clears this list; with nothing selected it falls through
        // so it can still close whatever else is open.
        if (e.key === "Escape" && keys?.hasSelection()) {
          e.preventDefault();
          e.stopPropagation();
          // Clearing swaps a selected row's group-actions trigger for the
          // single-row one, so a focused trigger unmounts. Move focus to the
          // row button first, so it stays in the sidebar and Cmd/Ctrl+Z works.
          const main = e.currentTarget.querySelector<HTMLElement>("[data-row-main]");
          if (main && document.activeElement !== main) main.focus();
          keys.clear();
        }
      }}
      onMouseEnter={(e) => pointer?.enter(id, e)}
      onMouseMove={(e) => pointer?.move(e)}
      onMouseLeave={() => pointer?.leave(id)}
      onContextMenu={(e) => {
        if ((e.target as HTMLElement | null)?.closest?.('[role="menu"]')) return;
        if (e.ctrlKey && e.button === 0) {
          e.preventDefault();
          e.stopPropagation();
          ctrlToggleAt.current = Date.now();
          onGesture(id, e.shiftKey ? "range" : "toggle");
          return;
        }
        onContextMenu?.(e);
      }}
    >
      <button
        type="button"
        role="checkbox"
        aria-checked={selected}
        aria-label={`Select ${name}`}
        title={selected ? "Remove from filter (⌘-click)" : "Add to filter (⌘-click)"}
        tabIndex={-1}
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          e.stopPropagation();
          if (e.ctrlKey && Date.now() - ctrlToggleAt.current < 500) return;
          onGesture(id, e.shiftKey ? "range" : "toggle");
        }}
        className="flex shrink-0 cursor-pointer items-center self-stretch py-1.5 pr-2 pl-3"
      >
        <CheckGlyph checked={selected} preview={preview} />
      </button>
      <button
        type="button"
        data-row-main
        data-filter-list={list}
        data-filter-id={id}
        data-repo-row={list === "repos" ? id : undefined}
        aria-label={ariaLabel}
        aria-pressed={selected}
        aria-current={selected ? "true" : undefined}
        onClick={(e) => {
          if (e.ctrlKey && Date.now() - ctrlToggleAt.current < 500) return;
          onGesture(id, gestureForClick(e));
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            // Handle activation here so modifier flags are never lost to a
            // synthesized click.
            e.preventDefault();
            onGesture(
              id,
              e.shiftKey
                ? "range"
                : e.metaKey || e.ctrlKey || e.key === " "
                  ? "toggle"
                  : "only"
            );
          }
        }}
        className={cn(
          "flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 py-1.5 text-left focus-visible:outline-none",
          indicator ? "pr-1.5" : "pr-3"
        )}
      >
        <span
          className={cn(
            "min-w-0 flex-1 truncate",
            preview === "remove" && "line-through decoration-foreground/50"
          )}
          title={name}
        >
          {children}
        </span>
        {!indicator ? trailing : null}
      </button>
      {indicator ? (
        <span className="flex shrink-0 items-center gap-1.5 pr-3">
          {indicator}
          {trailing}
        </span>
      ) : null}
      {menu}
    </div>
  );
}

type ListName = "types" | "repos";

/** Pointer callbacks a row reports to its list for live previews. */
interface RowPointer {
  enter: (id: string, e: React.MouseEvent) => void;
  move: (e: React.MouseEvent) => void;
  leave: (id: string) => void;
}

/** Keyboard commands that act on a whole list. */
interface ListKeys {
  /** Read when the key is pressed, so a selection still on its way counts. */
  hasSelection: () => boolean;
  selectAll: () => void;
  clear: () => void;
  /** Keyboard range from the focused row to another row. */
  extend: (origin: string, target: string) => void;
  /**
   * Moves focus by list order rather than by rendered rows, for a list that
   * renders only a window of its rows. Returns the target row's id.
   */
  move?: (from: string, delta: 1 | -1 | "first" | "last") => string | null;
}

/** "All" row at the top of a list: checked when nothing narrows it. */
function AllRow({
  checked,
  ariaLabel,
  label,
  count,
  onClick,
  showCheck = true,
  list,
  keys,
}: {
  checked: boolean;
  ariaLabel: string;
  label: string;
  count: number;
  onClick: () => void;
  /** False for view switches that are not part of a filter selection. */
  showCheck?: boolean;
  /** The filter list this row clears; lets Clear hand focus here. */
  list?: ListName;
  /** The list's keyboard commands; absent for view switches like Quiet. */
  keys?: ListKeys;
}) {
  return (
    <button
      type="button"
      data-all-row={list}
      onKeyDown={
        list && keys
          ? (e) => {
              // Same list commands as the rows below. Enter and Space stay
              // native button activation.
              if (e.key === "ArrowDown" || e.key === "Home" || e.key === "End" || e.key === "ArrowUp") {
                e.preventDefault();
                // The inbox list owns window-level arrow keys; keep these here.
                e.stopPropagation();
                if (keys.move) {
                  const to =
                    e.key === "End"
                      ? "last"
                      : e.key === "Home"
                        ? "first"
                        : e.key === "ArrowDown"
                          ? 1
                          : -1;
                  keys.move("", to);
                } else if (e.key !== "ArrowUp") {
                  const to = e.key === "End" ? "last" : "first";
                  focusSibling(list, "", to);
                }
                return;
              }
              if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "a") {
                e.preventDefault();
                e.stopPropagation();
                keys.selectAll();
                return;
              }
              // This row stays mounted, so focus can stay here after Escape.
              if (e.key === "Escape" && keys.hasSelection()) {
                e.preventDefault();
                e.stopPropagation();
                keys.clear();
              }
            }
          : undefined
      }
      aria-label={ariaLabel}
      aria-pressed={checked}
      aria-current={checked ? "true" : undefined}
      onClick={onClick}
      className={cn(
        ROW_BASE,
        "cursor-pointer gap-2 py-1.5 pr-3 pl-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        checked ? ROW_SELECTED : ROW_IDLE
      )}
    >
      {showCheck ? <CheckGlyph checked={checked} /> : null}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <Badge variant="muted">{count}</Badge>
    </button>
  );
}

/**
 * Sits under a list header while that list narrows the inbox. Says how
 * many rows are selected, previews what a held Shift or Cmd click would
 * change, hints at the next gesture, and offers Undo after a click or
 * Clear dropped several selections at once.
 *
 * The status line stays mounted: a live region that appears with its
 * first message is not announced reliably.
 */
function SelectionBar({
  list,
  count,
  noun,
  previewCount,
  undo,
  undoId,
  onUndo,
  undoPaused = false,
  onHoldChange,
  onClear,
  clearLabel,
  actions,
}: {
  list: ListName;
  count: number;
  noun: [singular: string, plural: string];
  /** Selection size the held-modifier click would produce, if different. */
  previewCount: number | null;
  /** How many rows the pending undo would bring back, or null. */
  undo: number | null;
  /** Identity of the pending undo; a new one restarts the countdown. */
  undoId?: number;
  onUndo: () => void;
  /** Freezes the undo countdown line. */
  undoPaused?: boolean;
  /** Reports pointer or focus entering and leaving the bar. */
  onHoldChange?: (kind: keyof UndoHold, held: boolean) => void;
  onClear: () => void;
  clearLabel: string;
  actions?: React.ReactNode;
}) {
  const shown = count > 0 || undo !== null;
  const hint =
    previewCount === null && undo === null && count === 1 ? "⌘-click to add more" : null;
  // Clear unmounts once the selection is empty. When it was pressed from
  // the keyboard, hand focus to Undo (or, with nothing to undo, to the
  // list's "All" row) so focus never drops to the page and Cmd/Ctrl+Z
  // still reaches the sidebar.
  const undoRef = React.useRef<HTMLButtonElement>(null);
  const refocus = React.useRef(false);
  React.useEffect(() => {
    if (!refocus.current || count > 0) return;
    refocus.current = false;
    // Only when focus went down with Clear: if the user has moved on (Tab
    // to the search box), leave it where they put it.
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const target =
      undoRef.current ??
      document.querySelector<HTMLElement>(`[data-all-row="${list}"]`) ??
      document.querySelector<HTMLElement>(`[data-section-toggle="${list}"]`);
    target?.focus();
  }, [count, undo, list]);
  return (
    <div
      data-selection-bar
      onMouseEnter={() => onHoldChange?.("hover", true)}
      onMouseLeave={() => onHoldChange?.("hover", false)}
      onFocus={() => onHoldChange?.("focus", true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          onHoldChange?.("focus", false);
        }
      }}
      className={cn(
        "flex items-center gap-1 px-1 transition-[min-height] duration-150",
        shown ? "mb-1 min-h-7" : "h-0 overflow-hidden"
      )}
    >
      <p
        role="status"
        className="flex min-w-0 flex-1 items-baseline gap-1.5 truncate px-2 text-xs font-medium text-foreground"
      >
        {count > 0 ? (
          <span className="shrink-0">
            {count} selected
            <span className="sr-only"> {count === 1 ? noun[0] : noun[1]}</span>
          </span>
        ) : undo !== null ? (
          <span className="shrink-0">Selection cleared</span>
        ) : null}
        {previewCount !== null ? (
          <span aria-hidden="true" className="shrink-0 text-primary" data-preview-count>
            → {previewCount}
          </span>
        ) : hint ? (
          <span aria-hidden="true" className="truncate font-normal text-muted-foreground">
            {hint}
          </span>
        ) : null}
      </p>
      {undo !== null ? (
        <button
          ref={undoRef}
          type="button"
          onClick={onUndo}
          aria-label={`Undo: restore ${undo} ${undo === 1 ? noun[0] : noun[1]}`}
          title="Restore the previous selection (⌘Z)"
          className="relative inline-flex shrink-0 cursor-pointer items-center gap-1 overflow-hidden rounded-md bg-primary/15 px-1.5 py-0.5 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-primary/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Undo2 className="h-3.5 w-3.5" aria-hidden />
          Undo
          {/* Time left, draining left to right; freezes while held. */}
          <span
            key={undoId}
            aria-hidden="true"
            data-undo-countdown
            className="absolute inset-x-0 bottom-0 h-0.5 origin-left bg-primary motion-reduce:hidden"
            style={{
              animation: `ghn-undo-countdown ${UNDO_MS}ms linear forwards`,
              animationPlayState: undoPaused ? "paused" : "running",
            }}
          />
        </button>
      ) : null}
      {actions}
      {count > 0 ? (
        <button
          type="button"
          aria-label={clearLabel}
          title="Clear selection (Esc)"
          // A pointer press must not pull focus here first: Clear unmounts
          // once the selection empties, and focus would drop to the page.
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            // detail is 0 for Enter/Space activation, 1+ for a pointer click.
            refocus.current = e.detail === 0;
            onClear();
          }}
          className="inline-flex shrink-0 cursor-pointer items-center rounded-md p-1 text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="h-3.5 w-3.5" aria-hidden />
        </button>
      ) : null}
    </div>
  );
}

function SectionHeader({
  label,
  summary,
  collapsed,
  ariaName,
  onToggle,
  list,
}: {
  label: string;
  summary?: string;
  collapsed: boolean;
  ariaName: string;
  onToggle: () => void;
  /** The filter list under this header; lets Clear hand focus here. */
  list?: ListName;
}) {
  return (
    <button
      type="button"
      data-section-toggle={list}
      aria-expanded={!collapsed}
      aria-label={collapsed ? `Expand ${ariaName}` : `Collapse ${ariaName}`}
      onClick={onToggle}
      className="mb-1 flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-3 py-1 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="min-w-0 truncate text-left">
        {label}
        {collapsed && summary ? ` · ${summary}` : ""}
      </span>
      <ChevronDown
        className={cn(
          "h-3.5 w-3.5 shrink-0 transition-transform duration-150",
          collapsed && "-rotate-90"
        )}
        aria-hidden
      />
    </button>
  );
}

/**
 * Hides a row's counts while its "..." trigger shows in their place: on
 * hover, with keyboard focus in the row, or while the menu is open. A
 * trigger hidden after a pointer action leaves the counts showing.
 */
const COUNTS_UNDER_TRIGGER =
  "group-hover/row:opacity-0 group-has-[:focus-visible]/row:opacity-0 group-has-[[aria-expanded=true]]/row:opacity-0 group-has-[[data-suppressed]]/row:opacity-100!";

/**
 * One repository row: selectable, with hover actions and a right-click
 * menu. Memoized; the sidebar hands it stable callbacks, so pointer
 * movement and unrelated selection changes leave it alone.
 */
const RepoFilterRow = React.memo(function RepoFilterRow({
  repo: r,
  selected,
  bulk,
  onGesture,
  onPin,
  pinDisabled,
  onSnooze,
  onDismissWoke,
  snoozeDisabled,
  onRhythm,
  rhythmDisabled,
  snoozedSection,
  onMarkAllDone,
  markAllDoneBusy,
  repoBusy,
  onMarkAllRead,
  markAllReadBusy,
  onForceSync,
  repoSyncing,
  onCopied,
  preview,
  pointer,
  keys,
}: {
  repo: RepoFacet;
  selected: boolean;
  preview?: RowPreview;
  pointer?: RowPointer;
  keys?: ListKeys;
  /** Group context when several repositories are selected; null otherwise. */
  bulk: RepoBulkContext | null;
  onGesture: (id: string, gesture: SelectionGesture) => void;
  onPin?: (id: string, pinned: boolean) => void;
  pinDisabled?: boolean;
  onSnooze?: (id: string, snoozedUntil: number | null) => void;
  onDismissWoke?: (id: string) => void;
  snoozeDisabled?: boolean;
  onRhythm?: (id: string, rhythm: string) => void;
  rhythmDisabled?: boolean;
  snoozedSection?: boolean;
  onMarkAllDone?: (id: string) => void;
  markAllDoneBusy?: boolean;
  /** True while this repository has an update in flight. */
  repoBusy?: boolean;
  onMarkAllRead?: (id: string) => void;
  markAllReadBusy?: boolean;
  onForceSync?: (id: string) => void;
  /** True while this repository has a force sync in flight. */
  repoSyncing?: boolean;
  onCopied?: (id: string, ok: boolean) => void;
}) {
  const [contextAnchor, setContextAnchor] = React.useState<{ x: number; y: number } | null>(null);
  // Acting on a selected row acts on the whole selection, the way Finder and
  // every mail client behave. An unselected row only ever acts on itself
  // and never changes the selection behind it.
  const groupTarget = selected && bulk !== null;
  const hasMenu = groupTarget || Boolean(onSnooze || onRhythm || onPin || onForceSync);
  const pendingTotal = r.main + r.quiet;
  // Actionable counts follow the active filter (main + quiet) and fall back
  // to the visible total for payloads that omit them (tests, cached shapes).
  const doneable = r.pending ?? pendingTotal;
  const readable = r.unread ?? pendingTotal;
  const syncing = repoSyncing ?? false;
  const doneBusy = (repoBusy ?? false) || (markAllDoneBusy ?? false);
  const readBusy = (repoBusy ?? false) || (markAllReadBusy ?? false);
  const forceSyncDisabled = syncing || (repoBusy ?? false);
  const triggerStyle: React.CSSProperties = {
    position: "absolute",
    top: "50%",
    right: 4,
    transform: "translateY(-50%)",
  };

  return (
    <SelectableRow
      list="repos"
      id={r.id}
      name={r.fullName}
      ariaLabel={`Filter by ${r.fullName}`}
      selected={selected}
      onGesture={onGesture}
      preview={preview}
      pointer={pointer}
      keys={keys}
      onContextMenu={
        hasMenu
          ? (e) => {
              e.preventDefault();
              e.stopPropagation();
              setContextAnchor({ x: e.clientX, y: e.clientY });
            }
          : undefined
      }
      indicator={
        r.isWoke && !snoozedSection ? (
          <WokeIndicator
            variant="inline"
            repoName={r.fullName}
            wokeAt={r.wokeAt}
            disabled={snoozeDisabled}
            onDismiss={onDismissWoke ? () => onDismissWoke(r.id) : undefined}
          />
        ) : undefined
      }
      trailing={
        <span
          className={cn(
            "flex items-center gap-1 transition-opacity duration-150",
            // The actions trigger sits where the counts are; hide the counts
            // while it shows so the two never overlap on a tinted row.
            hasMenu && COUNTS_UNDER_TRIGGER
          )}
        >
          {syncing ? (
            <span
              role="status"
              aria-label={`Syncing ${r.fullName}`}
              className="inline-flex items-center text-muted-foreground"
            >
              <SyncSpinner className="h-3.5 w-3.5" />
              <span className="sr-only">Syncing…</span>
            </span>
          ) : null}
          {r.quiet > 0 ? <span className="text-xs text-muted-foreground">+{r.quiet}</span> : null}
          <Badge variant="muted">{r.main}</Badge>
        </span>
      }
      menu={
        groupTarget && bulk ? (
          <RepoBulkMenu
            targets={bulk.members}
            targetIds={bulk.memberIds}
            summary={bulk.summary}
            anchorId={r.id}
            disabled={snoozeDisabled}
            onPin={bulk.onPin}
            onSnooze={bulk.onSnooze}
            onDismissWoke={bulk.onDismissWoke}
            onRhythm={bulk.onRhythm}
            rhythmDisabled={bulk.rhythmDisabled ?? snoozeDisabled}
            bulkBusy={bulk.anyBusy}
            onMarkAllDone={bulk.onMarkAllDone}
            markAllDoneDisabled={bulk.anyBusy || (markAllDoneBusy ?? false)}
            onMarkAllRead={bulk.onMarkAllRead}
            markAllReadDisabled={bulk.anyBusy || (markAllReadBusy ?? false)}
            onForceSync={bulk.onForceSync}
            forceSyncBusy={bulk.anySyncing}
            forceSyncDisabled={bulk.anyBusy || bulk.anySyncing}
            onCopied={bulk.onCopied}
            reveal="row"
            contextAnchor={contextAnchor}
            onContextClose={() => setContextAnchor(null)}
            triggerStyle={triggerStyle}
          />
        ) : onSnooze || onRhythm || onPin || onForceSync ? (
          <RepoSnoozeMenu
            repoId={r.id}
            fullName={r.fullName}
            isSnoozed={r.isSnoozed}
            isWoke={r.isWoke}
            isPinned={r.pinned}
            disabled={snoozeDisabled}
            onPin={onPin}
            pinDisabled={pinDisabled ?? snoozeDisabled}
            onSnooze={onSnooze}
            onDismissWoke={onDismissWoke}
            currentRhythm={r.rhythm}
            onRhythm={onRhythm}
            rhythmDisabled={rhythmDisabled ?? snoozeDisabled}
            onMarkAllDone={onMarkAllDone}
            markAllDoneDisabled={doneBusy || doneable === 0}
            markAllDoneCount={doneable}
            markAllDoneMain={r.main}
            markAllDoneQuiet={r.quiet}
            onMarkAllRead={onMarkAllRead}
            markAllReadDisabled={readBusy || readable === 0}
            markAllReadCount={readable}
            onForceSync={onForceSync}
            forceSyncBusy={syncing}
            forceSyncDisabled={forceSyncDisabled}
            onCopied={onCopied}
            reveal="row"
            contextAnchor={contextAnchor}
            onContextClose={() => setContextAnchor(null)}
            triggerStyle={triggerStyle}
          />
        ) : null
      }
    >
      {r.fullName}
      {r.isSnoozed && !snoozedSection ? (
        <span className="font-normal text-muted-foreground"> · snoozed</span>
      ) : null}
    </SelectableRow>
  );
});

/** About the height of one repository row, and the `gap-0.5` between rows. */
const REPO_ROW_ESTIMATE = 32;
const REPO_ROW_GAP = 2;

interface RepoRowsHandle {
  /** Scrolls a row of this list in and focuses it; false when it is not here. */
  reveal: (id: string) => boolean;
}

/**
 * The repository rows. Past fifty rows only the rows near the visible part
 * of the sidebar render, scrolling with the sidebar panel (or the page on
 * narrow screens, where the sidebar does not scroll on its own).
 */
function RepoRows({
  repos,
  renderRow,
  ref,
}: {
  repos: RepoFacet[];
  renderRow: (repo: RepoFacet) => React.ReactNode;
  ref?: React.Ref<RepoRowsHandle>;
}) {
  const getItemKey = React.useCallback((index: number) => repos[index]?.id ?? String(index), [repos]);
  const { listRef, virtualizer, scrollMargin } = useWindowRows({
    count: repos.length,
    estimateSize: REPO_ROW_ESTIMATE,
    gap: REPO_ROW_GAP,
    getItemKey,
    scrollParent: "nearest",
  });

  // A row scrolled in for the keyboard takes focus once it has rendered.
  const pendingFocus = React.useRef<string | null>(null);
  const flushFocus = React.useCallback(() => {
    const id = pendingFocus.current;
    if (!id) return;
    const button = rowButton("repos", id);
    if (!button) return;
    pendingFocus.current = null;
    button.focus();
  }, []);
  React.useEffect(() => {
    flushFocus();
  });
  const latest = React.useRef({ repos, virtualizer });
  latest.current = { repos, virtualizer };
  React.useImperativeHandle(
    ref,
    () => ({
      reveal(id) {
        const { repos: list, virtualizer: rows } = latest.current;
        const index = list.findIndex((r) => r.id === id);
        if (index < 0 || !rows) return false;
        pendingFocus.current = id;
        rows.scrollToIndex(index, { align: "auto" });
        flushFocus();
        return true;
      },
    }),
    [flushFocus]
  );

  if (!virtualizer) {
    return (
      <div ref={listRef} className="flex flex-col gap-0.5">
        {repos.map(renderRow)}
      </div>
    );
  }
  return (
    <div ref={listRef} className="relative" style={{ height: virtualizer.getTotalSize() }}>
      {virtualizer.getVirtualItems().map((item) => {
        const repo = repos[item.index];
        if (!repo) return null;
        return (
          <div
            key={item.key}
            data-index={item.index}
            ref={virtualizer.measureElement}
            className="absolute left-0 top-0 w-full"
            style={{ transform: `translateY(${item.start - scrollMargin}px)` }}
          >
            {renderRow(repo)}
          </div>
        );
      })}
    </div>
  );
}

/** Sidebar with type filters, pinned and regular repositories, snoozed and quiet digests. */
export function FilterSidebar({
  types,
  activeType,
  repos,
  activeRepo,
  onTypesChange,
  onReposChange,
  onPin,
  pinDisabled,
  onSnooze,
  onDismissWoke,
  snoozeDisabled,
  onRhythm,
  rhythmDisabled,
  onMarkAllDone,
  markAllDoneBusy,
  busyRepoIds,
  onMarkAllRead,
  markAllReadBusy,
  onForceSync,
  syncingRepoIds,
  onCopied,
  onBulkPin,
  onBulkSnooze,
  onBulkDismissWoke,
  onBulkRhythm,
  onBulkDone,
  onBulkRead,
  onBulkForceSync,
  onBulkCopied,
  quietGroups = [],
  quietActive = false,
  onQuietView,
  repoFilter,
  onRepoFilterChange,
}: {
  types: TypeFacet[];
  /** Single "all"/value for backward compat, or a multi-select list (empty = all). */
  activeType: string | string[];
  repos: RepoFacet[];
  /** Single "all"/id for backward compat, or a multi-select list (empty = all). */
  activeRepo: string | string[];
  /** Receives the full next type selection; empty means all types. */
  onTypesChange: (next: string[]) => void;
  /** Receives the full next repository selection; empty means all. */
  onReposChange: (next: string[]) => void;
  onPin?: (id: string, pinned: boolean) => void;
  pinDisabled?: boolean;
  onSnooze?: (id: string, snoozedUntil: number | null) => void;
  onDismissWoke?: (id: string) => void;
  snoozeDisabled?: boolean;
  onRhythm?: (id: string, rhythm: string) => void;
  rhythmDisabled?: boolean;
  onMarkAllDone?: (id: string) => void;
  markAllDoneBusy?: boolean;
  /** Per-repo pending set; when provided it replaces the global busy flag. */
  busyRepoIds?: Set<string>;
  onMarkAllRead?: (id: string) => void;
  markAllReadBusy?: boolean;
  onForceSync?: (id: string) => void;
  /** Per-repo force-sync pending set. */
  syncingRepoIds?: Set<string>;
  onCopied?: (id: string, ok: boolean) => void;
  /** Group intents; all four core intents enable actions for a multi-repo selection. */
  onBulkPin?: (ids: string[], pinned: boolean) => void;
  onBulkSnooze?: (ids: string[], snoozedUntil: number | null) => void;
  onBulkDismissWoke?: (ids: string[]) => void;
  onBulkRhythm?: (ids: string[], rhythm: string) => void;
  onBulkDone?: (ids: string[]) => void;
  onBulkRead?: (ids: string[]) => void;
  onBulkForceSync?: (ids: string[]) => void;
  onBulkCopied?: (ids: string[], ok: boolean) => void;
  quietGroups?: DigestGroup[];
  quietActive?: boolean;
  onQuietView?: () => void;
  /** Optional controlled repo-list filter; falls back to local state. */
  repoFilter?: string;
  onRepoFilterChange?: (query: string) => void;
}) {
  // Render open on the server and first client paint; saved prefs apply after
  // mount so hydration stays consistent.
  const [collapsed, setCollapsed] = React.useState({
    types: false,
    pinned: false,
    repos: false,
    snoozed: false,
    quiet: false,
  });
  // Controlled when the inbox wires the palette handoff through; otherwise
  // local so the sidebar works standalone in tests and embeds.
  const [internalFilter, setInternalFilter] = React.useState("");
  const repoQuery = repoFilter ?? internalFilter;
  const setRepoQuery = onRepoFilterChange ?? setInternalFilter;

  React.useEffect(() => {
    try {
      const saved = localStorage.getItem("ghn:filter-sections");
      if (saved)
        setCollapsed({
          types: false,
          pinned: false,
          repos: false,
          snoozed: false,
          quiet: false,
          ...JSON.parse(saved),
        });
    } catch {
      // ignore corrupt prefs and keep sections open
    }
  }, []);

  function toggle(key: "types" | "pinned" | "repos" | "snoozed" | "quiet") {
    setCollapsed((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      try {
        localStorage.setItem("ghn:filter-sections", JSON.stringify(next));
      } catch {
        // ignore private-mode writes; collapsing still works for the session
      }
      return next;
    });
  }

  const activeTypeList: string[] = Array.isArray(activeType)
    ? activeType
    : activeType === "all"
      ? []
      : [activeType];
  const activeRepoList: string[] = Array.isArray(activeRepo)
    ? activeRepo
    : activeRepo === "all"
      ? []
      : [activeRepo];
  const activeRepoKey = selectionKey(activeRepoList);
  // Keyed on the selection key, which parses back to the exact ids.
  const activeRepoSet = React.useMemo(
    () => new Set(JSON.parse(activeRepoKey) as string[]),
    [activeRepoKey]
  );
  const activeTypeSet = new Set(activeTypeList);
  const repoById = React.useMemo(() => new Map(repos.map((r) => [r.id, r])), [repos]);
  const typeLabel = (v: string) => types.find((t) => t.value === v)?.label ?? v;
  const repoName = (id: string) => repoById.get(id)?.fullName ?? id;
  const activeTypeLabel =
    activeTypeList.length === 1
      ? typeLabel(activeTypeList[0] as string)
      : activeTypeList.length > 1
        ? `${activeTypeList.length} selected`
        : undefined;
  const activeRepoName =
    activeRepoList.length === 1
      ? repoName(activeRepoList[0] as string)
      : activeRepoList.length > 1
        ? `${activeRepoList.length} selected`
        : undefined;
  // Same fuzzy engine as the command palette, so a palette query handed
  // off here behaves identically. Scope qualifiers (`repo:`, `type:`…)
  // are stripped: this box already lists only repositories.
  const trimmedQuery = stripScopePrefix(repoQuery).trim();
  // Memoized: holding Shift or Cmd over the list re-renders the sidebar for
  // every row the pointer crosses, and the fuzzy ranking need not rerun.
  const { visibleRepos, listedRepos } = React.useMemo(() => {
    // Badge shows main, so visibility follows main/quiet only. Every
    // selected repo stays listed so the current filter never vanishes from
    // under the user, even at zero.
    const visible = repos.filter((r) => activeRepoSet.has(r.id) || r.main > 0 || r.quiet > 0);
    if (!trimmedQuery) return { visibleRepos: visible, listedRepos: visible };
    const searched = rankSearch(trimmedQuery, visible, (r) => [r.fullName], visible.length).map(
      (r) => r.item
    );
    if (activeRepoSet.size === 0) return { visibleRepos: visible, listedRepos: searched };
    // Selected repos stay pinned even when the search misses them: matching
    // rows keep their rank, missing selections go first.
    const searchedIds = new Set(searched.map((r) => r.id));
    return {
      visibleRepos: visible,
      listedRepos: [
        ...visible.filter((r) => activeRepoSet.has(r.id) && !searchedIds.has(r.id)),
        ...searched,
      ],
    };
  }, [repos, activeRepoSet, trimmedQuery]);
  const pinnedRepos = React.useMemo(
    () => listedRepos.filter((r) => r.pinned && !r.isSnoozed),
    [listedRepos]
  );
  const regularRepos = React.useMemo(
    () => listedRepos.filter((r) => !r.pinned && !r.isSnoozed),
    [listedRepos]
  );
  const snoozedRepos = React.useMemo(() => listedRepos.filter((r) => r.isSnoozed), [listedRepos]);
  // Display order for ranges and arrow keys: rows currently rendered,
  // pinned first, then regulars, then snoozed, exactly as they appear on screen.
  const visiblePinnedCount = collapsed.pinned ? 0 : pinnedRepos.length;
  const repoOrder = [
    ...(collapsed.pinned ? [] : pinnedRepos),
    ...(collapsed.repos ? [] : regularRepos),
    ...(collapsed.snoozed ? [] : snoozedRepos),
  ].map((r) => r.id);
  const typeRows = types.filter((t) => t.value !== "all");
  const typeOrder = collapsed.types ? [] : typeRows.map((t) => t.value);
  const allTypesCount = types.find((t) => t.value === "all")?.count ?? 0;

  // Undo for the one mistake that hurts: a plain click, "All", Clear, or
  // Escape wiping out a hand-built multi-selection. Offered when a change
  // drops two or more rows, for ten seconds, and only while the selection
  // still is what that change produced.
  const [undo, setUndo] = React.useState<{
    id: number;
    list: ListName;
    previous: string[];
    after: string;
    /** Key of the selection on screen when the change was made. */
    from: string;
  } | null>(null);
  const undoSeq = React.useRef(0);
  // The countdown pauses while the pointer or focus is on the bar, so
  // reaching for Undo never races the timer.
  // Hover and focus are tracked apart: the countdown resumes only once
  // both have left the bar.
  const [undoHold, setUndoHold] = React.useState<UndoHold>({ hover: false, focus: false });
  const undoHeld = undoHold.hover || undoHold.focus;
  const holdUndo = React.useCallback((kind: keyof UndoHold, held: boolean) => {
    setUndoHold((prev) => (prev[kind] === held ? prev : { ...prev, [kind]: held }));
  }, []);
  function committer(list: ListName, current: string[], onChange: (next: string[]) => void) {
    // `previous` is the selection the change replaced, which can be ahead
    // of the rendered filter while the route catches up: it is what the
    // user built, so it is what Undo brings back.
    return (next: string[], previous: string[], recordUndo: boolean) => {
      const { removed } = selectionDiff(previous, next);
      if (recordUndo && removed.length >= 2) {
        undoSeq.current += 1;
        setUndo({
          id: undoSeq.current,
          list,
          previous,
          after: selectionKey(next),
          from: selectionKey(current),
        });
      } else {
        setUndo((prev) => (prev?.list === list ? null : prev));
      }
      onChange(next);
    };
  }
  const commitTypes = committer("types", activeTypeList, onTypesChange);
  const commitRepos = committer("repos", activeRepoList, onReposChange);

  // Which list shows a held-modifier preview right now; set during render
  // below, read when a gesture lands so only then it forces a re-render.
  const previewingList = React.useRef<ListName | null>(null);
  const typeSelection = useListSelection(
    typeOrder,
    activeTypeList,
    commitTypes,
    quietActive,
    () => previewingList.current === "types"
  );
  const repoSelection = useListSelection(
    repoOrder,
    activeRepoList,
    commitRepos,
    quietActive,
    () => previewingList.current === "repos"
  );
  function restore(entry: { list: ListName; previous: string[] }) {
    setUndo(null);
    (entry.list === "types" ? typeSelection : repoSelection).replace(entry.previous, false);
  }

  // The entry shows once the route has shown the change it recorded. A
  // matching key alone is not enough: Escape from a pending [A, B] back to
  // [] matches the old [] render before the route has done anything, so
  // the list must also have settled every selection it sent.
  const undoSelection = undo ? (undo.list === "types" ? typeSelection : repoSelection) : null;
  const undoListKey = undo
    ? selectionKey(undo.list === "types" ? activeTypeList : activeRepoList)
    : null;
  const undoShown = !!undo && undo.after === undoListKey && !!undoSelection?.settled();
  const shownUndo = undoShown ? undo : null;
  // The ten seconds start when Undo appears, not when the click happened,
  // so a slow route never eats into the time to reach it.
  usePausableExpiry(shownUndo, UNDO_MS, undoHeld, () => setUndo(null));
  // Re-read the hold for each new undo: the button that was focused may
  // have unmounted (Clear, Undo itself) without ever firing blur.
  const undoId = shownUndo?.id;
  React.useEffect(() => {
    if (undoId === undefined) return;
    setUndoHold(selectionBarHold());
  }, [undoId]);
  const typeUndo = shownUndo?.list === "types" ? shownUndo : null;
  const repoUndo = shownUndo?.list === "repos" ? shownUndo : null;

  // Before the entry shows, it waits out the route: the list may still
  // show the selection that was on screen, or one this list sent on the
  // way ([A] on the way to []). Any other selection came from elsewhere
  // (the palette, a thread menu), even a return to the old one, and
  // retires it. Once shown, any change in that list retires it, so Undo
  // never reverts a later choice. The other list never touches it.
  const ackedUndo = React.useRef<number | null>(null);
  const undoOwns = undoSelection?.owns ?? null;
  React.useEffect(() => {
    if (!undo || undoListKey === null) return;
    if (undoShown) {
      ackedUndo.current = undo.id;
      return;
    }
    if (ackedUndo.current === undo.id) {
      setUndo(null);
      return;
    }
    if (undoListKey !== undo.from && undoListKey !== undo.after && !undoOwns?.(undoListKey)) {
      setUndo(null);
    }
  }, [undo, undoListKey, undoOwns, undoShown]);

  // Live preview: while Shift or Cmd/Ctrl is held over a row, every row
  // shows what that click would do before it happens. The hovered row
  // lives in a ref and reaches state only while a modifier is held, so
  // plain pointer movement never re-renders the sidebar.
  const [pointerInside, setPointerInside] = React.useState(false);
  const { held, sync } = useHeldModifiers(pointerInside);
  const hoverRef = React.useRef<{ list: ListName; id: string } | null>(null);
  const [hover, setHover] = React.useState<{ list: ListName; id: string } | null>(null);
  const previewGesture: SelectionGesture | null = held.shift ? "range" : held.mod ? "toggle" : null;
  React.useEffect(() => {
    setHover(previewGesture ? hoverRef.current : null);
  }, [previewGesture]);
  // Built once per list: the memoized repository rows keep their pointer.
  const pointerFor = React.useCallback(
    (list: ListName): RowPointer => ({
      enter: (id, e) => {
        hoverRef.current = { list, id };
        if (!(e.shiftKey || e.metaKey || e.ctrlKey)) {
          sync(e);
          return;
        }
        // React would render a pointer update in a later task, a frame
        // behind the pointer. Flushed here, the preview paints with the
        // frame that delivers the event.
        flushSync(() => {
          sync(e);
          setHover({ list, id });
        });
      },
      move: sync,
      leave: (id) => {
        const same = (t: { list: ListName; id: string } | null) => t?.list === list && t.id === id;
        if (same(hoverRef.current)) hoverRef.current = null;
        setHover((prev) => (same(prev) ? null : prev));
      },
    }),
    [sync]
  );
  previewingList.current = hover && previewGesture ? hover.list : null;
  function previewFor(list: ListName, selection: ReturnType<typeof useListSelection>) {
    if (!hover || hover.list !== list || !previewGesture) return null;
    // Predict and diff from the same live selection the click will use,
    // which is ahead of the rendered filter while the route catches up.
    const base = selection.selected();
    const next = selection.preview(hover.id, previewGesture);
    const { added, removed } = selectionDiff(base, next);
    if (added.length === 0 && removed.length === 0) return null;
    return { count: next.length, added: new Set(added), removed: new Set(removed) };
  }
  const typePreview = previewFor("types", typeSelection);
  const repoPreview = previewFor("repos", repoSelection);
  const rowPreview = (
    p: { added: Set<string>; removed: Set<string> } | null,
    id: string
  ): RowPreview => (p?.added.has(id) ? "add" : p?.removed.has(id) ? "remove" : null);
  const typePointer = React.useMemo(() => pointerFor("types"), [pointerFor]);
  const repoPointer = React.useMemo(() => pointerFor("repos"), [pointerFor]);
  // List commands read the latest selection when a key is pressed, so the
  // objects themselves never change and the memoized rows keep them.
  const selections = React.useRef({ types: typeSelection, repos: repoSelection });
  selections.current = { types: typeSelection, repos: repoSelection };
  const keysFor = (list: ListName): ListKeys => ({
    hasSelection: () => selections.current[list].selected().length > 0,
    selectAll: () => selections.current[list].selectAll(),
    clear: () => selections.current[list].replace([]),
    extend: (origin, target) => selections.current[list].extend(origin, target),
  });
  const typeKeys = React.useMemo(() => keysFor("types"), []);
  // The repository lists render only a window of a long list, so their arrow
  // keys walk the list order and scroll a row in when it is not rendered.
  const pinnedRows = React.useRef<RepoRowsHandle>(null);
  const repoRows = React.useRef<RepoRowsHandle>(null);
  const repoNavRef = React.useRef({ order: repoOrder, pinnedCount: visiblePinnedCount });
  repoNavRef.current = { order: repoOrder, pinnedCount: visiblePinnedCount };
  const repoKeys = React.useMemo<ListKeys>(
    () => ({
      ...keysFor("repos"),
      move: (from, delta) => {
        const { order, pinnedCount } = repoNavRef.current;
        const idx = order.indexOf(from);
        const target =
          delta === "first"
            ? order[0]
            : delta === "last"
              ? order[order.length - 1]
              : from === ""
                ? delta === 1
                  ? order[pinnedCount]
                  : pinnedCount > 0
                    ? order[pinnedCount - 1]
                    : undefined
                : idx === -1
                  ? undefined
                  : order[idx + delta];
        if (!target || target === from) return null;
        const button = rowButton("repos", target);
        if (button) {
          button.focus();
          return target;
        }
        return pinnedRows.current?.reveal(target) || repoRows.current?.reveal(target)
          ? target
          : null;
      },
    }),
    []
  );
  const onRepoGesture = useStableCallback((id: string, gesture: SelectionGesture) =>
    repoSelection.apply(id, gesture)
  );

  // Group actions cover every selected repository the inbox still knows,
  // visible or not (hidden by search or a collapsed section), in display
  // order. An id a saved filter kept after sync pruned the repository stays
  // in the filter so it can be cleared, but is never an action target: it
  // would make a broken link and a snooze request that fails.
  const visibleIdSet = new Set(repoOrder);
  const memberIds = [
    ...repoOrder.filter((id) => activeRepoSet.has(id)),
    ...activeRepoList.filter((id) => !visibleIdSet.has(id) && repoById.has(id)),
  ];
  // Keyed on the encoded ids: memberIds is a new array every render. JSON
  // keeps each id whole, so the menus target exactly the selected repos.
  const memberKey = JSON.stringify(memberIds);
  const sharedMemberIds = React.useMemo(() => JSON.parse(memberKey) as string[], [memberKey]);
  const bulkMembers = React.useMemo(
    () =>
      sharedMemberIds.flatMap((id) => {
        const facet = repoById.get(id);
        return facet
          ? [
              {
                id,
                fullName: facet.fullName,
                isSnoozed: facet.isSnoozed,
                isWoke: facet.isWoke,
                pinned: facet.pinned,
                rhythm: facet.rhythm,
              },
            ]
          : [];
      }),
    [sharedMemberIds, repoById]
  );
  const bulkSummary = React.useMemo(
    () => summarizeRepoSelection(repos, sharedMemberIds),
    [sharedMemberIds, repos]
  );
  // Stable handlers and a memoized group context, so the memoized rows only
  // re-render when their own repository, selection or busy state changes.
  const bulkPin = useOptionalStableCallback(onBulkPin);
  const bulkSnooze = useOptionalStableCallback(onBulkSnooze);
  const bulkDismissWoke = useOptionalStableCallback(onBulkDismissWoke);
  const bulkRhythm = useOptionalStableCallback(onBulkRhythm);
  const bulkDone = useOptionalStableCallback(onBulkDone);
  const bulkRead = useOptionalStableCallback(onBulkRead);
  const bulkForceSync = useOptionalStableCallback(onBulkForceSync);
  const bulkCopied = useOptionalStableCallback(onBulkCopied);
  const bulkAnyBusy = memberIds.some((id) => busyRepoIds?.has(id) ?? false);
  const bulkAnySyncing = memberIds.some((id) => syncingRepoIds?.has(id) ?? false);
  const bulk = React.useMemo<RepoBulkContext | null>(
    () =>
      bulkSnooze && bulkRhythm && bulkDone && bulkRead && sharedMemberIds.length > 1
        ? {
            members: bulkMembers,
            memberIds: sharedMemberIds,
            summary: bulkSummary,
            onPin: bulkPin,
            onSnooze: bulkSnooze,
            onDismissWoke: bulkDismissWoke,
            onRhythm: bulkRhythm,
            rhythmDisabled,
            onMarkAllDone: bulkDone,
            onMarkAllRead: bulkRead,
            onForceSync: bulkForceSync,
            onCopied: bulkCopied,
            anyBusy: bulkAnyBusy,
            anySyncing: bulkAnySyncing,
          }
        : null,
    [
      bulkPin,
      bulkSnooze,
      bulkDismissWoke,
      bulkRhythm,
      bulkDone,
      bulkRead,
      bulkForceSync,
      bulkCopied,
      sharedMemberIds,
      bulkMembers,
      bulkSummary,
      rhythmDisabled,
      bulkAnyBusy,
      bulkAnySyncing,
    ]
  );
  const quietTotal = quietGroups.reduce((n, g) => n + g.pendingCount, 0);

  const rowPin = useOptionalStableCallback(onPin);
  const rowSnooze = useOptionalStableCallback(onSnooze);
  const rowDismissWoke = useOptionalStableCallback(onDismissWoke);
  const rowRhythm = useOptionalStableCallback(onRhythm);
  const rowMarkAllDone = useOptionalStableCallback(onMarkAllDone);
  const rowMarkAllRead = useOptionalStableCallback(onMarkAllRead);
  const rowForceSync = useOptionalStableCallback(onForceSync);
  const rowCopied = useOptionalStableCallback(onCopied);
  const repoRowProps = {
    bulk,
    onGesture: onRepoGesture,
    onPin: rowPin,
    pinDisabled,
    onSnooze: rowSnooze,
    onDismissWoke: rowDismissWoke,
    snoozeDisabled,
    onRhythm: rowRhythm,
    rhythmDisabled,
    onMarkAllDone: rowMarkAllDone,
    markAllDoneBusy,
    onMarkAllRead: rowMarkAllRead,
    markAllReadBusy,
    onForceSync: rowForceSync,
    onCopied: rowCopied,
    pointer: repoPointer,
    keys: repoKeys,
  };

  return (
    <div
      className="flex flex-col gap-6"
      onMouseEnter={() => setPointerInside(true)}
      onMouseLeave={() => {
        setPointerInside(false);
        hoverRef.current = null;
        setHover(null);
      }}
      onKeyDown={(e) => {
        // Cmd/Ctrl+Z inside the sidebar undoes the last selection wipe.
        if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.key.toLowerCase() !== "z") return;
        if ((e.target as HTMLElement | null)?.closest?.("input, textarea")) return;
        const entry = repoUndo ?? typeUndo;
        if (!entry) return;
        e.preventDefault();
        e.stopPropagation();
        restore(entry);
      }}
    >
      <section aria-label="Type filters">
        <SectionHeader
          label="Filters"
          summary={activeTypeLabel}
          collapsed={collapsed.types}
          ariaName="type filters"
          onToggle={() => toggle("types")}
          list="types"
        />
        <SelectionBar
          list="types"
          count={activeTypeList.length}
          noun={["filter", "filters"]}
          previewCount={typePreview?.count ?? null}
          undo={typeUndo ? typeUndo.previous.length : null}
          undoId={typeUndo?.id}
          onUndo={() => typeUndo && restore(typeUndo)}
          undoPaused={undoHeld}
          onHoldChange={holdUndo}
          onClear={() => typeSelection.replace([])}
          clearLabel="Clear type filters"
        />
        {collapsed.types ? null : (
          <div className="flex flex-col gap-0.5">
            <AllRow
              checked={activeTypeList.length === 0}
              ariaLabel="Show all"
              label="All"
              count={allTypesCount}
              onClick={() => typeSelection.replace([])}
              list="types"
              keys={typeKeys}
            />
            {typeRows.map((t) => (
              <SelectableRow
                key={t.value}
                list="types"
                id={t.value}
                name={t.label}
                ariaLabel={`Filter by ${t.label}`}
                selected={activeTypeSet.has(t.value)}
                onGesture={typeSelection.apply}
                preview={rowPreview(typePreview, t.value)}
                pointer={typePointer}
                keys={typeKeys}
                trailing={<Badge variant="muted">{t.count}</Badge>}
              >
                {t.label}
              </SelectableRow>
            ))}
          </div>
        )}
      </section>
      {pinnedRepos.length > 0 ? (
        <section aria-label="Pinned repositories">
          <SectionHeader
            label={`Pinned Repositories (${pinnedRepos.length})`}
            summary={(() => {
              const picked = pinnedRepos.filter((r) => activeRepoSet.has(r.id));
              if (picked.length === 0) return undefined;
              return picked.length === 1 ? picked[0]?.fullName : `${picked.length} selected`;
            })()}
            collapsed={collapsed.pinned}
            ariaName="pinned repositories"
            onToggle={() => toggle("pinned")}
          />
          {collapsed.pinned ? null : (
            <RepoRows
              ref={pinnedRows}
              repos={pinnedRepos}
              renderRow={(r) => (
                <RepoFilterRow
                  key={r.id}
                  repo={r}
                  selected={activeRepoSet.has(r.id)}
                  preview={rowPreview(repoPreview, r.id)}
                  repoBusy={busyRepoIds?.has(r.id) ?? false}
                  repoSyncing={syncingRepoIds?.has(r.id) ?? false}
                  {...repoRowProps}
                />
              )}
            />
          )}
        </section>
      ) : null}
      <section aria-label="Repository filters">
        <SectionHeader
          label="Repositories"
          summary={activeRepoName}
          collapsed={collapsed.repos}
          ariaName="repository filters"
          onToggle={() => toggle("repos")}
          list="repos"
        />
        {/* The bar holds the group actions, so acting on several
            repositories never depends on discovering a right-click. */}
        <SelectionBar
          list="repos"
          count={activeRepoList.length}
          noun={["repository", "repositories"]}
          previewCount={repoPreview?.count ?? null}
          undo={repoUndo ? repoUndo.previous.length : null}
          undoId={repoUndo?.id}
          onUndo={() => repoUndo && restore(repoUndo)}
          undoPaused={undoHeld}
          onHoldChange={holdUndo}
          onClear={() => repoSelection.replace([])}
          clearLabel="Clear repository selection"
          actions={
            bulk ? (
              <RepoBulkMenu
                targets={bulk.members}
                targetIds={bulk.memberIds}
                summary={bulk.summary}
                anchorId={memberIds[0] as string}
                disabled={snoozeDisabled}
                onPin={bulk.onPin}
                onSnooze={bulk.onSnooze}
                onDismissWoke={bulk.onDismissWoke}
                onRhythm={bulk.onRhythm}
                rhythmDisabled={bulk.rhythmDisabled ?? snoozeDisabled}
                bulkBusy={bulk.anyBusy}
                onMarkAllDone={bulk.onMarkAllDone}
                markAllDoneDisabled={bulk.anyBusy || (markAllDoneBusy ?? false)}
                onMarkAllRead={bulk.onMarkAllRead}
                markAllReadDisabled={bulk.anyBusy || (markAllReadBusy ?? false)}
                onForceSync={bulk.onForceSync}
                forceSyncBusy={bulk.anySyncing}
                forceSyncDisabled={bulk.anyBusy || bulk.anySyncing}
                onCopied={bulk.onCopied}
                triggerText="Actions"
              />
            ) : null
          }
        />
        {collapsed.repos ? null : (
          <div className="flex flex-col gap-0.5">
            {/* px-1 keeps the input visually full-width while leaving room
            for its border and focus ring: at px-0 both are flush with the
            scrollable aside edge and the right side is clipped. */}
            <div className="relative px-1 pb-1">
              <span aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 -translate-y-[calc(50%+2px)] text-muted-foreground">⌕</span>
              <input
                type="search"
                value={repoQuery}
                onChange={(e) => setRepoQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && repoQuery) {
                    e.stopPropagation();
                    setRepoQuery("");
                  }
                }}
                placeholder="Filter repositories…"
                aria-label="Filter repositories"
                autoComplete="off"
                spellCheck={false}
                className="h-8 w-full rounded-md border border-input bg-background pr-7 pl-8 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-search-cancel-button]:hidden"
              />
              {repoQuery ? (
                <button
                  type="button"
                  aria-label="Clear repository filter"
                  onClick={() => setRepoQuery("")}
                  className="absolute top-1/2 right-1 -translate-y-[calc(50%+2px)] cursor-pointer rounded px-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  ×
                </button>
              ) : null}
            </div>
            {trimmedQuery ? (
              <p className="px-3 pb-1 text-xs text-muted-foreground" role="status">
                {listedRepos.length === 0
                  ? `No repositories match “${trimmedQuery}”.`
                  : `${listedRepos.length} of ${visibleRepos.length} repositories`}
              </p>
            ) : null}
            <AllRow
              checked={activeRepoList.length === 0}
              ariaLabel="Show all repositories"
              label="All repositories"
              count={repos.reduce((n, r) => n + r.main, 0)}
              onClick={() => repoSelection.replace([])}
              list="repos"
              keys={repoKeys}
            />
            <RepoRows
              ref={repoRows}
              repos={regularRepos}
              renderRow={(r) => (
                <RepoFilterRow
                  key={r.id}
                  repo={r}
                  selected={activeRepoSet.has(r.id)}
                  preview={rowPreview(repoPreview, r.id)}
                  repoBusy={busyRepoIds?.has(r.id) ?? false}
                  repoSyncing={syncingRepoIds?.has(r.id) ?? false}
                  {...repoRowProps}
                />
              )}
            />
            {trimmedQuery && pinnedRepos.length === 0 && regularRepos.length === 0 && snoozedRepos.length === 0 ? (
              <button
                type="button"
                onClick={() => setRepoQuery("")}
                className="cursor-pointer rounded-md px-3 py-2 text-left text-sm text-muted-foreground underline-offset-2 transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                Clear the filter to see every repository.
              </button>
            ) : null}
          </div>
        )}
      </section>
      {snoozedRepos.length > 0 ? (
        <section aria-label="Snoozed repositories">
          <SectionHeader
            label={`Snoozed (${snoozedRepos.length})`}
            summary={(() => {
              const picked = snoozedRepos.filter((r) => activeRepoSet.has(r.id));
              if (picked.length === 0) return undefined;
              return picked.length === 1 ? picked[0]?.fullName : `${picked.length} selected`;
            })()}
            collapsed={collapsed.snoozed}
            ariaName="snoozed repositories"
            onToggle={() => toggle("snoozed")}
          />
          {collapsed.snoozed ? null : (
            <div className="flex flex-col gap-0.5">
              {snoozedRepos.map((r) => (
                <RepoFilterRow
                  key={r.id}
                  repo={r}
                  selected={activeRepoSet.has(r.id)}
                  preview={rowPreview(repoPreview, r.id)}
                  repoBusy={busyRepoIds?.has(r.id) ?? false}
                  repoSyncing={syncingRepoIds?.has(r.id) ?? false}
                  snoozedSection
                  {...repoRowProps}
                />
              ))}
            </div>
          )}
        </section>
      ) : null}
      {quietGroups.length > 0 ? (
        <section aria-label="Quiet digests">
          <SectionHeader
            label={`Quiet until due (${quietTotal} pending)`}
            collapsed={collapsed.quiet}
            ariaName="quiet digests"
            onToggle={() => toggle("quiet")}
          />
          {collapsed.quiet ? null : (
            <div className="flex flex-col gap-0.5">
              <AllRow
                checked={quietActive}
                ariaLabel="Show all quiet repositories"
                label="All repositories"
                count={quietTotal}
                onClick={() => onQuietView?.()}
                showCheck={false}
              />
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}
