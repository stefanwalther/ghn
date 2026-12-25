"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import { AlarmClock, CalendarClock, Check, CheckCheck, ChevronDown, ChevronRight, Clock, ExternalLink, Link2, MailOpen, MoreHorizontal, Pin, PinOff } from "lucide-react";
import { copyText } from "@/lib/clipboard";
import { HintTooltip } from "@/components/ui/hint-tooltip";
import { SyncSpinner } from "@/components/ui/sync-spinner";
import { snoozePresets } from "@/lib/snooze";
import type { RepoSelectionSummary } from "@/lib/inbox-state";
import { cn } from "@/lib/utils";
import { useOpenOverlay } from "@/lib/open-overlays";

const useIsoLayoutEffect = typeof window !== "undefined" ? React.useLayoutEffect : React.useEffect;

const MENU_WIDTH = 220;
const SUBMENU_WIDTH = 260;
const MENU_GAP = 8;
const MENU_ITEM_HEIGHT = 44;
const MENU_LIST_PADDING = 8;

/**
 * The menu's laid-out height, or `estimate` before it has one. Section
 * labels and separators make the row-count estimate come up short, which
 * let a menu opened near the bottom edge run past it.
 */
function renderedHeight(menu: HTMLElement | null, estimate: number): number {
  return menu && menu.offsetHeight > 0 ? menu.offsetHeight : estimate;
}

/** Digest rhythms in the same order as the Repositories page select. */
const RHYTHM_OPTIONS = [
  { value: "immediate", label: "Immediate" },
  { value: "weekly", label: "Weekly" },
  { value: "biweekly", label: "Every 2 weeks" },
  { value: "monthly", label: "Monthly" },
] as const;

function rhythmLabel(value: string | undefined): string | null {
  if (!value) return null;
  return RHYTHM_OPTIONS.find((o) => o.value === value)?.label ?? value;
}

/** The five inbox presets from the request, in order. */
function inboxPresets(now: number) {
  const all = snoozePresets(now);
  const order = ["1h", "3h", "tomorrow", "nextWeek", "nextMonth"];
  return order
    .map((v) => all.find((p) => p.value === v))
    .filter((p): p is NonNullable<typeof p> => p != null);
}

/**
 * How a "..." trigger shows itself. "always" keeps it visible. "row" keeps
 * it hidden until the enclosing `group/row` element is hovered or holds
 * keyboard focus, in CSS alone, so moving the pointer across a long list
 * never re-renders a row. The row element also carries `data-actions-row`.
 * A trigger hidden after a pointer action carries `data-suppressed`, so the
 * row can show what the trigger covered.
 */
export type TriggerReveal = "always" | "row";

const ROW_REVEAL =
  "opacity-0 pointer-events-none group-hover/row:opacity-100 group-hover/row:pointer-events-auto group-has-[:focus-visible]/row:opacity-100 group-has-[:focus-visible]/row:pointer-events-auto";

/**
 * Visibility for a "..." trigger. An open menu keeps it visible. After an
 * action chosen with the pointer the trigger stays hidden until the pointer
 * next enters or leaves the row, so it does not linger once the menu is
 * gone. A keyboard close leaves it alone: focus returns to the trigger.
 */
function useTriggerReveal(
  reveal: TriggerReveal,
  open: boolean,
  triggerRef: React.RefObject<HTMLButtonElement | null>
) {
  const [suppressed, setSuppressed] = React.useState(false);
  React.useEffect(() => {
    if (!suppressed) return;
    const row = triggerRef.current?.closest<HTMLElement>("[data-actions-row]");
    if (!row) {
      setSuppressed(false);
      return;
    }
    const clear = () => setSuppressed(false);
    row.addEventListener("mouseenter", clear);
    row.addEventListener("mouseleave", clear);
    return () => {
      row.removeEventListener("mouseenter", clear);
      row.removeEventListener("mouseleave", clear);
    };
  }, [suppressed, triggerRef]);
  const suppress = React.useCallback(() => {
    if (reveal === "row") setSuppressed(true);
  }, [reveal]);
  const shown: React.CSSProperties = { opacity: 1, pointerEvents: "auto" };
  const hidden: React.CSSProperties = { opacity: 0, pointerEvents: "none" };
  if (open || reveal === "always") {
    return { style: shown, className: undefined, suppressed: false, suppress };
  }
  if (suppressed) return { style: hidden, className: undefined, suppressed: true, suppress };
  return { style: undefined, className: ROW_REVEAL, suppressed: false, suppress };
}

/** Where a menu opens: at the cursor for a right-click, else at its trigger. */
interface MenuOpening {
  anchor: { x: number; y: number } | null;
}

/** What a menu shell hands the panel it mounts while open. */
interface PanelControl {
  opening: MenuOpening;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
  /** Closes the menu, refocusing the trigger on request. */
  onClose: (focusTrigger: boolean) => void;
  /** Hides the trigger after a pointer action. */
  onSuppress: () => void;
}

/**
 * Open state shared by the menu shells: a click on the trigger toggles it,
 * and each new right-click anchor from the row opens it at the cursor.
 */
function useMenuShell(
  contextAnchor: { x: number; y: number } | null | undefined,
  onContextClose: (() => void) | undefined
) {
  const [opening, setOpening] = React.useState<MenuOpening | null>(null);
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const contextCloseRef = React.useRef(onContextClose);
  contextCloseRef.current = onContextClose;
  React.useEffect(() => {
    if (contextAnchor) setOpening({ anchor: contextAnchor });
  }, [contextAnchor]);
  const close = React.useCallback((focusTrigger: boolean) => {
    setOpening(null);
    contextCloseRef.current?.();
    if (focusTrigger) triggerRef.current?.focus();
  }, []);
  const toggle = React.useCallback(() => {
    setOpening((prev) => {
      if (prev) {
        contextCloseRef.current?.();
        return null;
      }
      return { anchor: null };
    });
  }, []);
  return { opening, triggerRef, close, toggle };
}

/** Hover actions for one repository row. More first-level entries plug in here later. */
export type RepoRowAction = "snooze" | "mark-all-done" | "force-sync";

/**
 * "..." button for one repository, revealed on row hover or keyboard focus.
 * Opens a menu with Mark all as done/read for the repository, a digest
 * rhythm submenu, a Snooze submenu, and repo link actions. Rhythm and snooze
 * rows only appear when their handler is provided. The menu itself mounts
 * only while open, so a long list of closed rows carries just the buttons.
 */
export function RepoSnoozeMenu(props: RepoSnoozeMenuProps) {
  const { fullName, disabled, triggerClassName, triggerStyle, reveal = "always" } = props;
  const { opening, triggerRef, close, toggle } = useMenuShell(
    props.contextAnchor,
    props.onContextClose
  );
  const open = opening !== null;
  const visibility = useTriggerReveal(reveal, open, triggerRef);
  return (
    <>
      <HintTooltip label={`Actions for ${fullName}`}>
        <button
          ref={triggerRef}
          type="button"
          aria-label={`Actions for ${fullName}`}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={disabled}
          data-suppressed={visibility.suppressed || undefined}
          style={{ ...triggerStyle, ...visibility.style }}
          onClick={(e) => {
            e.stopPropagation();
            toggle();
          }}
          className={cn(
            "shrink-0 cursor-pointer rounded-md p-1.5 text-muted-foreground transition-opacity duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
            visibility.className,
            triggerClassName
          )}
        >
          <MoreHorizontal className="h-4 w-4" aria-hidden />
        </button>
      </HintTooltip>
      {opening ? (
        <RepoSnoozePanel
          {...props}
          opening={opening}
          triggerRef={triggerRef}
          onClose={close}
          onSuppress={visibility.suppress}
        />
      ) : null}
    </>
  );
}

type RepoSnoozeMenuProps = {
  repoId: string;
  fullName: string;
  isSnoozed: boolean;
  isWoke?: boolean;
  isPinned?: boolean;
  disabled?: boolean;
  onPin?: (id: string, pinned: boolean) => void;
  pinDisabled?: boolean;
  onSnooze?: (id: string, snoozedUntil: number | null) => void;
  onDismissWoke?: (id: string) => void;
  /** Current digest rhythm, shown in the Rhythm row. Omit when unknown. */
  currentRhythm?: string;
  /** Sets the digest rhythm. Omit to hide the Rhythm row. */
  onRhythm?: (id: string, rhythm: string) => void;
  /** Disables the rhythm entries, e.g. while a rhythm update is in flight. */
  rhythmDisabled?: boolean;
  /** Marks every pending notification of this repo done. Omit to hide. */
  onMarkAllDone?: (id: string) => void;
  /** Disables the done entry, e.g. while busy or with nothing pending. */
  markAllDoneDisabled?: boolean;
  /** Pending total shown in the done entry label. Omit for no count. */
  markAllDoneCount?: number;
  /** Visible main-flow items within the done total, for the quiet breakdown. */
  markAllDoneMain?: number;
  /** Collapsed quiet items within the done total, for the quiet breakdown. */
  markAllDoneQuiet?: number;
  /** Marks every pending notification of this repo read. Omit to hide. */
  onMarkAllRead?: (id: string) => void;
  /** Disables the read entry, e.g. while busy or with nothing pending. */
  markAllReadDisabled?: boolean;
  /** Pending total shown in the read entry label. Omit for no count. */
  markAllReadCount?: number;
  /** Forces a GitHub sync for this repository. Omit to hide. */
  onForceSync?: (id: string) => void;
  /** Disables the force sync entry while a sync or repo update is in flight. */
  forceSyncDisabled?: boolean;
  /** True while this repository is syncing; spins the Force sync icon. */
  forceSyncBusy?: boolean;
  /**
   * Web URL of the repository root. Defaults to the github.com fallback
   * used across the app when no stored URL exists.
   */
  repoUrl?: string;
  /** Reports the clipboard result after "Copy repo link". Omit to stay silent. */
  onCopied?: (id: string, ok: boolean) => void;
  /** Extra classes for the trigger, e.g. background. */
  triggerClassName?: string;
  /** Inline style for the trigger, e.g. absolute overlay positioning. */
  triggerStyle?: React.CSSProperties;
  /** How the trigger shows itself. Defaults to "always". */
  reveal?: TriggerReveal;
  /**
   * Cursor position from a row right-click. A new object opens the same menu
   * at the cursor instead of at the trigger. Cleared via onContextClose.
   */
  contextAnchor?: { x: number; y: number } | null;
  onContextClose?: () => void;
};

/** The open single-repository menu and its submenus. */
function RepoSnoozePanel({
  repoId,
  fullName,
  isSnoozed,
  isWoke,
  isPinned,
  onPin,
  pinDisabled,
  onSnooze,
  onDismissWoke,
  currentRhythm,
  onRhythm,
  rhythmDisabled,
  onMarkAllDone,
  markAllDoneDisabled,
  markAllDoneCount,
  markAllDoneMain,
  markAllDoneQuiet,
  onMarkAllRead,
  markAllReadDisabled,
  markAllReadCount,
  onForceSync,
  forceSyncDisabled,
  forceSyncBusy,
  repoUrl,
  onCopied,
  opening,
  triggerRef,
  onClose,
  onSuppress,
}: RepoSnoozeMenuProps & PanelControl) {
  useOpenOverlay(true);
  const [snoozeOpen, setSnoozeOpen] = React.useState(false);
  const [rhythmOpen, setRhythmOpen] = React.useState(false);
  const [pos, setPos] = React.useState({ top: 0, left: 0 });
  const [subPos, setSubPos] = React.useState({ top: 0, left: 0 });
  const [rhythmPos, setRhythmPos] = React.useState({ top: 0, left: 0 });
  const menuRef = React.useRef<HTMLDivElement>(null);
  const snoozeRowRef = React.useRef<HTMLButtonElement>(null);
  const subRef = React.useRef<HTMLDivElement>(null);
  const rhythmRowRef = React.useRef<HTMLButtonElement>(null);
  const rhythmSubRef = React.useRef<HTMLDivElement>(null);

  // Computed when the menu opens: closed menus mount no panel at all, so a
  // sidebar with 200 rows formats no dates up front. Fresh timestamps at
  // open time also keep "1 hr" from going stale on a long-lived page.
  const [presets, setPresets] = React.useState(() => inboxPresets(Date.now()));
  // Unique hint ids per menu instance for aria-describedby below.
  const hintIdBase = React.useId();
  const markAllDoneHintId = `${hintIdBase}-done-hint`;
  const markAllReadHintId = `${hintIdBase}-read-hint`;

  // Row count for the menu height without re-subscribing the effect on
  // every parent render.
  const onMarkAllDoneRef = React.useRef(onMarkAllDone);
  onMarkAllDoneRef.current = onMarkAllDone;
  const onMarkAllReadRef = React.useRef(onMarkAllRead);
  onMarkAllReadRef.current = onMarkAllRead;
  const onSnoozeRef = React.useRef(onSnooze);
  onSnoozeRef.current = onSnooze;
  const onRhythmRef = React.useRef(onRhythm);
  onRhythmRef.current = onRhythm;
  const onPinRef = React.useRef(onPin);
  onPinRef.current = onPin;
  const onForceSyncRef = React.useRef(onForceSync);
  onForceSyncRef.current = onForceSync;
  const onCopiedRef = React.useRef(onCopied);
  onCopiedRef.current = onCopied;

  /** Closes the menu, refocusing the trigger on request. */
  function closeAll(focusTrigger = false) {
    onClose(focusTrigger);
  }

  /** Hides the "..." trigger after a pointer action; keyboard keeps it. */
  function finish(keyboard: boolean) {
    if (!keyboard) onSuppress();
    closeAll(keyboard);
  }

  // Opens below the trigger (flipping above when space is short) or at the
  // cursor for a right-click. Each right-click passes a new anchor, so
  // repeats reposition and start from fresh presets.
  const firstOpening = React.useRef(opening);
  useIsoLayoutEffect(() => {
    if (opening !== firstOpening.current) setPresets(inboxPresets(Date.now()));
    const rows =
      2 +
      (onPinRef.current ? 1 : 0) +
      (onSnoozeRef.current ? 1 : 0) +
      (onRhythmRef.current ? 1 : 0) +
      (onMarkAllDoneRef.current ? 1 : 0) +
      (onMarkAllReadRef.current ? 1 : 0) +
      (onForceSyncRef.current ? 1 : 0);
    const height = renderedHeight(menuRef.current, rows * MENU_ITEM_HEIGHT + MENU_LIST_PADDING);
    setSnoozeOpen(false);
    setRhythmOpen(false);
    const at = opening.anchor;
    if (at) {
      setPos({
        top: Math.max(MENU_GAP, Math.min(at.y, window.innerHeight - height - MENU_GAP)),
        left: Math.max(MENU_GAP, Math.min(at.x, window.innerWidth - MENU_WIDTH - MENU_GAP)),
      });
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const below = rect.bottom + MENU_GAP;
    setPos({
      top:
        below + height + MENU_GAP > window.innerHeight
          ? Math.max(MENU_GAP, rect.top - height - MENU_GAP)
          : below,
      left: Math.max(
        MENU_GAP,
        Math.min(rect.right - MENU_WIDTH, window.innerWidth - MENU_WIDTH - MENU_GAP)
      ),
    });
  }, [opening, triggerRef]);

  /** Opens the snooze presets next to the Snooze row, flipping sides as needed. */
  function openSubmenu(focusFirst: boolean) {
    const rowRect = snoozeRowRef.current?.getBoundingClientRect();
    if (rowRect) {
      const hasExtraRow = isSnoozed || Boolean(isWoke && onDismissWoke);
      const height = presets.length * 37 + (hasExtraRow ? 45 : 8);
      let top = Math.min(rowRect.top, window.innerHeight - height - MENU_GAP);
      top = Math.max(MENU_GAP, top);
      let left = rowRect.right + 4;
      if (left + SUBMENU_WIDTH + MENU_GAP > window.innerWidth) {
        left = Math.max(MENU_GAP, rowRect.left - SUBMENU_WIDTH - 4);
      }
      setSubPos({ top, left });
    }
    setRhythmOpen(false);
    setSnoozeOpen(true);
    if (focusFirst) {
      requestAnimationFrame(() => {
        subRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
      });
    }
  }

  /**
   * Whether a menu click came from the keyboard (Enter/Space carry detail 0;
   * real pointer clicks carry the click count). Focus returns to the trigger
   * only for keyboard use: handing it back after a pointer click pins the
   * trigger visible with a focus ring after the menu is gone.
   */
  function refocusForClick(e: React.SyntheticEvent): boolean {
    const detail = (e as unknown as { detail?: number }).detail;
    return detail === 0;
  }

  /** Applies one snooze preset choice and closes the menu. */
  function choose(at: number | null, e: React.SyntheticEvent) {
    finish(refocusForClick(e));
    onSnooze?.(repoId, at);
  }

  /** Opens the rhythm options next to the Rhythm row, flipping sides as needed. */
  function openRhythmSubmenu(focusFirst: boolean) {
    const rowRect = rhythmRowRef.current?.getBoundingClientRect();
    if (rowRect) {
      const height = RHYTHM_OPTIONS.length * 37 + 8;
      let top = Math.min(rowRect.top, window.innerHeight - height - MENU_GAP);
      top = Math.max(MENU_GAP, top);
      let left = rowRect.right + 4;
      if (left + SUBMENU_WIDTH + MENU_GAP > window.innerWidth) {
        left = Math.max(MENU_GAP, rowRect.left - SUBMENU_WIDTH - 4);
      }
      setRhythmPos({ top, left });
    }
    setSnoozeOpen(false);
    setRhythmOpen(true);
    if (focusFirst) {
      requestAnimationFrame(() => {
        rhythmSubRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
      });
    }
  }

  /** Applies one rhythm choice unless it is disabled or already active. */
  function chooseRhythm(value: string, e: React.SyntheticEvent) {
    if (rhythmDisabled || value === currentRhythm) return;
    closeAll(refocusForClick(e));
    onRhythm?.(repoId, value);
  }

  /** Reports the repo-wide done action unless the entry is disabled. */
  function chooseMarkAllDone(e: React.SyntheticEvent) {
    if (markAllDoneDisabled) return;
    finish(refocusForClick(e));
    onMarkAllDone?.(repoId);
  }

  /** Reports the repo-wide read action unless the entry is disabled. */
  function chooseMarkAllRead(e: React.SyntheticEvent) {
    if (markAllReadDisabled) return;
    finish(refocusForClick(e));
    onMarkAllRead?.(repoId);
  }

  /** Reports the repo force-sync action unless the entry is disabled. */
  function chooseForceSync(e: React.SyntheticEvent) {
    if (forceSyncDisabled) return;
    finish(refocusForClick(e));
    onForceSync?.(repoId);
  }

  const markAllDoneLabel =
    typeof markAllDoneCount === "number"
      ? `Mark all as done (${markAllDoneCount})`
      : "Mark all as done";
  const markAllReadLabel =
    typeof markAllReadCount === "number"
      ? `Mark all as read (${markAllReadCount})`
      : "Mark all as read";
  // Consequence hints live in the row itself, so no native title tooltip is
  // needed on these two rows (the duplicated-label ghost from the sidebar).
  // Only show the visible/quiet split when it matches the done total: in the
  // all-states view, main includes already-done rows so main + quiet exceeds
  // the actionable count.
  const splitMatches =
    typeof markAllDoneCount !== "number" ||
    (typeof markAllDoneMain === "number" &&
      typeof markAllDoneQuiet === "number" &&
      markAllDoneMain + markAllDoneQuiet === markAllDoneCount);
  const markAllDoneHint =
    typeof markAllDoneMain === "number" &&
    typeof markAllDoneQuiet === "number" &&
    markAllDoneQuiet > 0 &&
    splitMatches
      ? `Removes from inbox · ${markAllDoneMain} visible + ${markAllDoneQuiet} quiet`
      : "Removes from inbox";
  const markAllReadHint = "Stays in list";
  const rootUrl = repoUrl ?? `https://github.com/${fullName}`;

  /** Opens the repository root in a new window and closes the menu. */
  function openRepo(e: React.SyntheticEvent) {
    finish(refocusForClick(e));
    window.open(rootUrl, "_blank", "noopener");
  }

  /** Copies the repository link and reports the clipboard result. */
  async function copyRepoLink(e: React.SyntheticEvent) {
    const keyboard = refocusForClick(e);
    if (!keyboard) onSuppress();
    const ok = await copyText(rootUrl);
    closeAll(keyboard);
    onCopiedRef.current?.(repoId, ok);
  }

  React.useEffect(() => {
    // Initial focus, once per opening: depending on snoozeOpen here re-ran
    // this on every submenu open/close and yanked focus back to the first row.
    const buttons = menuRef.current?.querySelectorAll("button") ?? [];
    [...buttons].find((b) => !b.disabled)?.focus();
  }, [opening]);

  React.useEffect(() => {
    function onPointerDown(e: MouseEvent) {
      const target = e.target as Node | null;
      if (
        target &&
        !menuRef.current?.contains(target) &&
        !subRef.current?.contains(target) &&
        !rhythmSubRef.current?.contains(target) &&
        !triggerRef.current?.contains(target)
      ) {
        closeAll();
      }
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        if (rhythmOpen) {
          setRhythmOpen(false);
          rhythmRowRef.current?.focus();
        } else if (snoozeOpen) {
          setSnoozeOpen(false);
          snoozeRowRef.current?.focus();
        } else {
          closeAll(true);
        }
      }
    }
    function onScroll() {
      closeAll();
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- closeAll only forwards to onClose
  }, [snoozeOpen, rhythmOpen, triggerRef]);

  /** Moves keyboard focus between enabled menu entries, wrapping at the ends. */
  function moveFocus(container: React.RefObject<HTMLDivElement | null>, target: HTMLElement, delta: 1 | -1) {
    // Disabled entries cannot take focus; stepping onto one stalls
    // arrow-key navigation, so they are left out of the cycle.
    const buttons = [...(container.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])].filter(
      (b) => !b.disabled
    );
    const idx = buttons.indexOf(target as HTMLButtonElement);
    const next = buttons[(idx + delta + buttons.length) % buttons.length];
    next?.focus();
  }

  const currentRhythmLabel = rhythmLabel(currentRhythm);

  return (
    <>
      {createPortal(
            <div
              ref={menuRef}
              role="menu"
              aria-label={`Actions for ${fullName}`}
              onKeyDown={(e) => {
                const down = e.key === "ArrowDown" || e.key === "j";
                const up = e.key === "ArrowUp" || e.key === "k";
                if (down || up) {
                  e.preventDefault();
                  moveFocus(menuRef, e.target as HTMLElement, down ? 1 : -1);
                } else if (e.key === "ArrowRight") {
                  if (e.target === snoozeRowRef.current) {
                    e.preventDefault();
                    openSubmenu(true);
                  } else if (e.target === rhythmRowRef.current) {
                    e.preventDefault();
                    openRhythmSubmenu(true);
                  }
                }
              }}
              className="fixed z-50 overflow-hidden rounded-lg border border-border bg-card py-1 shadow-md"
              style={{ top: pos.top, left: pos.left, width: MENU_WIDTH }}
            >
              {onMarkAllDone ? (
                <>
                  <p
                    aria-hidden="true"
                    className="px-3 pt-1.5 pb-0.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase"
                  >
                    Triage
                  </p>
                  <button
                    type="button"
                    role="menuitem"
                    aria-label={markAllDoneLabel}
                    aria-describedby={markAllDoneHintId}
                    disabled={markAllDoneDisabled}
                    onClick={chooseMarkAllDone}
                    className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <CheckCheck className="h-4 w-4 shrink-0" aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{markAllDoneLabel}</span>
                      <span id={markAllDoneHintId} className="block truncate text-xs text-muted-foreground">
                        {markAllDoneHint}
                      </span>
                    </span>
                  </button>
                </>
              ) : null}
              <p
                aria-hidden="true"
                className="px-3 pt-1.5 pb-0.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase"
              >
                Manage
              </p>
              {onPin ? (
                <button
                  type="button"
                  role="menuitem"
                  disabled={pinDisabled}
                  onClick={(e) => {
                    if (pinDisabled) return;
                    finish(refocusForClick(e));
                    onPin(repoId, !isPinned);
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {isPinned ? (
                    <PinOff className="h-4 w-4 shrink-0" aria-hidden />
                  ) : (
                    <Pin className="h-4 w-4 shrink-0" aria-hidden />
                  )}
                  <span className="min-w-0 flex-1 truncate">
                    {isPinned ? "Unpin" : "Pin"}
                  </span>
                </button>
              ) : null}
              {onRhythm ? (
              <button
                ref={rhythmRowRef}
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={rhythmOpen}
                title={`Digest rhythm for ${fullName}`}
                disabled={rhythmDisabled}
                onClick={() => {
                  if (rhythmDisabled) return;
                  if (rhythmOpen) setRhythmOpen(false);
                  else openRhythmSubmenu(false);
                }}
                onMouseEnter={() => {
                  if (!rhythmOpen && !rhythmDisabled) openRhythmSubmenu(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    if (rhythmDisabled) return;
                    if (rhythmOpen) setRhythmOpen(false);
                    else openRhythmSubmenu(true);
                  }
                }}
                className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
              >
                <CalendarClock className="h-4 w-4 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1 truncate">
                  Rhythm{currentRhythmLabel ? ` · ${currentRhythmLabel}` : ""}
                </span>
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
              </button>
              ) : null}
              {onSnooze ? (
              <button
                ref={snoozeRowRef}
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={snoozeOpen}
                onClick={() => {
                  if (snoozeOpen) setSnoozeOpen(false);
                  else openSubmenu(false);
                }}
                onMouseEnter={() => {
                  if (!snoozeOpen) openSubmenu(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    if (snoozeOpen) setSnoozeOpen(false);
                    else openSubmenu(true);
                  }
                }}
                className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <Clock className="h-4 w-4 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1 truncate">
                  Snooze{isSnoozed ? " (snoozed)" : ""}
                </span>
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
              </button>
              ) : null}
              {onMarkAllRead ? (
                <button
                  type="button"
                  role="menuitem"
                  aria-label={markAllReadLabel}
                  aria-describedby={markAllReadHintId}
                  disabled={markAllReadDisabled}
                  onClick={chooseMarkAllRead}
                  className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm opacity-80 transition-colors duration-150 hover:bg-accent hover:text-accent-foreground hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <MailOpen className="h-4 w-4 shrink-0" aria-hidden />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{markAllReadLabel}</span>
                    <span id={markAllReadHintId} className="block truncate text-xs text-muted-foreground">
                      {markAllReadHint}
                    </span>
                  </span>
                </button>
              ) : null}
              {onForceSync ? (
                <button
                  type="button"
                  role="menuitem"
                  disabled={forceSyncDisabled}
                  onClick={chooseForceSync}
                  className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <SyncSpinner spinning={Boolean(forceSyncBusy)} className="shrink-0" />
                  <span className="min-w-0 flex-1 truncate">
                    {forceSyncBusy ? "Syncing…" : "Force sync"}
                  </span>
                </button>
              ) : null}
              <button
                type="button"
                role="menuitem"
                onClick={openRepo}
                className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <ExternalLink className="h-4 w-4 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1 truncate">Open repo</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={copyRepoLink}
                className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <Link2 className="h-4 w-4 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1 truncate">Copy repo link</span>
              </button>
            </div>,
            document.body
          )}
      {snoozeOpen
        ? createPortal(
            <div
              ref={subRef}
              role="menu"
              aria-label={`Snooze ${fullName}`}
              onKeyDown={(e) => {
                const down = e.key === "ArrowDown" || e.key === "j";
                const up = e.key === "ArrowUp" || e.key === "k";
                if (down || up) {
                  e.preventDefault();
                  moveFocus(subRef, e.target as HTMLElement, down ? 1 : -1);
                } else if (e.key === "ArrowLeft") {
                  e.preventDefault();
                  setSnoozeOpen(false);
                  snoozeRowRef.current?.focus();
                }
              }}
              className="fixed z-50 overflow-hidden rounded-lg border border-border bg-card py-1 shadow-md"
              style={{ top: subPos.top, left: subPos.left, width: SUBMENU_WIDTH }}
            >
              <p className="px-3 py-1.5 text-xs font-medium text-muted-foreground">
                Snooze {fullName}
              </p>
              {presets.map((p) => (
                <button
                  key={p.value}
                  type="button"
                  role="menuitem"
                  onClick={(e) => choose(p.at, e)}
                  className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span className="min-w-0 flex-1 truncate">{p.label}</span>
                </button>
              ))}
              {isSnoozed ? (
                <button
                  type="button"
                  role="menuitem"
                  onClick={(e) => choose(null, e)}
                  className="flex w-full cursor-pointer items-center gap-2 border-t border-border/40 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span className="min-w-0 flex-1 truncate">Unsnooze</span>
                </button>
              ) : isWoke && onDismissWoke ? (
                <button
                  type="button"
                  role="menuitem"
                  onClick={(e) => {
                    finish(refocusForClick(e));
                    onDismissWoke(repoId);
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 border-t border-border/40 px-3 py-2 text-left text-sm text-woke transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <AlarmClock className="h-4 w-4 shrink-0" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">Dismiss Woke</span>
                </button>
              ) : null}
            </div>,
            document.body
          )
        : null}
      {rhythmOpen && onRhythm
        ? createPortal(
            <div
              ref={rhythmSubRef}
              role="menu"
              aria-label={`Rhythm ${fullName}`}
              onKeyDown={(e) => {
                const down = e.key === "ArrowDown" || e.key === "j";
                const up = e.key === "ArrowUp" || e.key === "k";
                if (down || up) {
                  e.preventDefault();
                  moveFocus(rhythmSubRef, e.target as HTMLElement, down ? 1 : -1);
                } else if (e.key === "ArrowLeft") {
                  e.preventDefault();
                  setRhythmOpen(false);
                  rhythmRowRef.current?.focus();
                }
              }}
              className="fixed z-50 overflow-hidden rounded-lg border border-border bg-card py-1 shadow-md"
              style={{ top: rhythmPos.top, left: rhythmPos.left, width: SUBMENU_WIDTH }}
            >
              <p className="px-3 py-1.5 text-xs font-medium text-muted-foreground">
                Digest rhythm for {fullName}
              </p>
              {RHYTHM_OPTIONS.map((o) => {
                const active = o.value === currentRhythm;
                return (
                <button
                  key={o.value}
                  type="button"
                  role="menuitem"
                  title={active ? `${o.label} (current)` : `Switch ${fullName} to ${o.label}`}
                  disabled={rhythmDisabled || active}
                  onClick={(e) => chooseRhythm(o.value, e)}
                  className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <span className="flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden>
                    {active ? <Check className="h-4 w-4" /> : null}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{o.label}{active ? " (current)" : ""}</span>
                </button>
                );
              })}
            </div>,
            document.body
          )
        : null}
    </>
  );
}

/** One selected repository for the combined menu. */
export interface RepoBulkTarget {
  id: string;
  fullName: string;
  isSnoozed: boolean;
  isWoke?: boolean;
  pinned?: boolean;
  rhythm?: string;
}

/**
 * One combined menu for a multi-selection. Flat where the single-row menu
 * nests: snooze presets and rhythm options render inline so bulk actions
 * stay one tap away on touch. Shares the positioning, focus, and dismiss
 * patterns of RepoSnoozeMenu; state-changing entries fan out to every id.
 */
export function RepoBulkMenu(props: RepoBulkMenuProps) {
  const { targets, disabled, triggerClassName, triggerStyle, triggerText, reveal = "always" } = props;
  const count = targets.length;
  const title = `${count} ${count === 1 ? "repository" : "repositories"}`;
  const { opening, triggerRef, close, toggle } = useMenuShell(
    props.contextAnchor,
    props.onContextClose
  );
  const open = opening !== null;
  const visibility = useTriggerReveal(reveal, open, triggerRef);
  return (
    <>
      <HintTooltip label={`Actions for ${title}`}>
        <button
          ref={triggerRef}
          type="button"
          aria-label={`Actions for ${title}`}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={disabled}
          data-suppressed={visibility.suppressed || undefined}
          style={{ ...triggerStyle, ...visibility.style }}
          onClick={(e) => {
            e.stopPropagation();
            toggle();
          }}
          className={cn(
            triggerText
              ? "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-input bg-card px-2 py-0.5 text-xs font-medium text-card-foreground transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
              : "shrink-0 cursor-pointer rounded-md p-1.5 text-muted-foreground transition-opacity duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
            visibility.className,
            triggerClassName
          )}
        >
          {triggerText ? (
            <>
              <span>{triggerText}</span>
              <ChevronDown className="h-3.5 w-3.5" aria-hidden />
            </>
          ) : (
            <MoreHorizontal className="h-4 w-4" aria-hidden />
          )}
        </button>
      </HintTooltip>
      {opening ? (
        <RepoBulkPanel
          {...props}
          opening={opening}
          triggerRef={triggerRef}
          onClose={close}
          onSuppress={visibility.suppress}
        />
      ) : null}
    </>
  );
}

type RepoBulkMenuProps = {
  targets: RepoBulkTarget[];
  /**
   * The targets' ids in the same order. The caller builds this once and
   * shares it, since every selected row mounts its own menu.
   */
  targetIds: string[];
  summary: RepoSelectionSummary;
  /** Row under the cursor; "Open repo" targets it alone. */
  anchorId: string;
  disabled?: boolean;
  onPin?: (ids: string[], pinned: boolean) => void;
  onSnooze: (ids: string[], snoozedUntil: number | null) => void;
  onDismissWoke?: (ids: string[]) => void;
  onRhythm: (ids: string[], rhythm: string) => void;
  rhythmDisabled?: boolean;
  onMarkAllDone: (ids: string[]) => void;
  markAllDoneDisabled?: boolean;
  onMarkAllRead: (ids: string[]) => void;
  markAllReadDisabled?: boolean;
  onForceSync?: (ids: string[]) => void;
  forceSyncDisabled?: boolean;
  forceSyncBusy?: boolean;
  onCopied?: (ids: string[], ok: boolean) => void;
  /** True while any selected repo has an update in flight; locks edits. */
  bulkBusy?: boolean;
  triggerClassName?: string;
  triggerStyle?: React.CSSProperties;
  /** How the trigger shows itself. Defaults to "always". */
  reveal?: TriggerReveal;
  /**
   * Cursor position from a row right-click. A new object opens the menu at
   * the cursor instead of at the trigger. Cleared via onContextClose.
   */
  contextAnchor?: { x: number; y: number } | null;
  onContextClose?: () => void;
  /** Renders a labelled text button instead of the hover "..." icon. */
  triggerText?: string;
};

/** The open combined menu for a multi-selection. */
function RepoBulkPanel({
  targets,
  targetIds,
  summary,
  anchorId,
  disabled,
  onPin,
  onSnooze,
  onDismissWoke,
  onRhythm,
  rhythmDisabled,
  onMarkAllDone,
  markAllDoneDisabled,
  onMarkAllRead,
  markAllReadDisabled,
  onForceSync,
  forceSyncDisabled,
  forceSyncBusy,
  onCopied,
  bulkBusy,
  opening,
  triggerRef,
  onClose,
  onSuppress,
}: RepoBulkMenuProps & PanelControl) {
  const ids = targetIds;
  const count = targets.length;
  const title = `${count} ${count === 1 ? "repository" : "repositories"}`;
  useOpenOverlay(true);
  const [pos, setPos] = React.useState({ top: 0, left: 0 });
  const menuRef = React.useRef<HTMLDivElement>(null);
  // Computed when the menu opens (see RepoSnoozeMenu).
  const [presets, setPresets] = React.useState(() => inboxPresets(Date.now()));
  // Unique hint ids per menu instance for aria-describedby below.
  const hintIdBase = React.useId();
  const markAllDoneHintId = `${hintIdBase}-done-hint`;
  const markAllReadHintId = `${hintIdBase}-read-hint`;
  const forceSyncHintId = `${hintIdBase}-sync-hint`;

  const doneable = summary.pending;
  const readable = summary.readable;
  const anySnoozed = summary.snoozed !== "none";
  const wokeIds = targets.filter((t) => t.isWoke).map((t) => t.id);
  const pinnedIds = targets.filter((t) => t.pinned).map((t) => t.id);
  const unpinnedIds = targets.filter((t) => !t.pinned).map((t) => t.id);
  const markAllDoneLabel = `Mark all as done (${doneable})`;
  const markAllReadLabel = `Mark all as read (${readable})`;
  const markAllDoneHint =
    count === 1 ? "Removes from inbox" : `Applies to ${count} repositories`;
  const markAllReadHint = count === 1 ? "Stays in list" : `Applies to ${count} repositories`;
  const forceSyncLabel = forceSyncBusy ? "Syncing…" : "Force sync";
  const forceSyncHint = count === 1 ? "Sync from GitHub" : `Applies to ${count} repositories`;

  function closeAll(focusTrigger = false) {
    onClose(focusTrigger);
  }

  /** Hides the "..." trigger after a pointer action; keyboard keeps it. */
  function finish(keyboard: boolean) {
    if (!keyboard) onSuppress();
    closeAll(keyboard);
  }

  function refocusForClick(e: React.SyntheticEvent): boolean {
    const detail = (e as unknown as { detail?: number }).detail;
    return detail === 0;
  }

  // Opens below the trigger, flipping above when space is short, or at the
  // cursor for a right-click on a selected row.
  const onForceSyncRef = React.useRef(onForceSync);
  onForceSyncRef.current = onForceSync;
  const firstOpening = React.useRef(opening);
  useIsoLayoutEffect(() => {
    if (opening !== firstOpening.current) setPresets(inboxPresets(Date.now()));
    const height = renderedHeight(
      menuRef.current,
      (onForceSyncRef.current ? 10 : 9) * MENU_ITEM_HEIGHT + MENU_LIST_PADDING
    );
    const at = opening.anchor;
    if (at) {
      setPos({
        top: Math.max(MENU_GAP, Math.min(at.y, window.innerHeight - height - MENU_GAP)),
        left: Math.max(MENU_GAP, Math.min(at.x, window.innerWidth - MENU_WIDTH - MENU_GAP)),
      });
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const below = rect.bottom + MENU_GAP;
    setPos({
      top:
        below + height + MENU_GAP > window.innerHeight
          ? Math.max(MENU_GAP, rect.top - height - MENU_GAP)
          : below,
      left: Math.max(
        MENU_GAP,
        Math.min(rect.right - MENU_WIDTH, window.innerWidth - MENU_WIDTH - MENU_GAP)
      ),
    });
  }, [opening, triggerRef]);

  React.useEffect(() => {
    const buttons = menuRef.current?.querySelectorAll("button") ?? [];
    [...buttons].find((b) => !b.disabled)?.focus();
  }, [opening]);

  React.useEffect(() => {
    function onPointerDown(e: MouseEvent) {
      const target = e.target as Node | null;
      if (
        target &&
        !menuRef.current?.contains(target) &&
        !triggerRef.current?.contains(target)
      ) {
        closeAll();
      }
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") closeAll(true);
    }
    function onScroll(e: Event) {
      // Scrolls inside the menu (wheel over the list, keyboard focus moving
      // rows into view) must not dismiss it; only outside scrolls and
      // resizes close it.
      if (e.type === "scroll" && e.target instanceof Node && menuRef.current?.contains(e.target)) {
        return;
      }
      closeAll();
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- closeAll only forwards to onClose
  }, [triggerRef]);

  function moveFocus(target: HTMLElement, delta: 1 | -1) {
    const buttons = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])].filter(
      (b) => !b.disabled
    );
    const idx = buttons.indexOf(target as HTMLButtonElement);
    const next = buttons[(idx + delta + buttons.length) % buttons.length];
    next?.focus();
  }

  function chooseSnooze(at: number | null, e: React.SyntheticEvent) {
    if (bulkBusy || disabled) return;
    finish(refocusForClick(e));
    onSnooze(ids, at);
  }

  function chooseRhythm(value: string, e: React.SyntheticEvent) {
    if (bulkBusy || disabled || rhythmDisabled || value === summary.rhythm) return;
    closeAll(refocusForClick(e));
    onRhythm(ids, value);
  }

  const anchor = targets.find((t) => t.id === anchorId) ?? targets[0];
  const anchorUrl = anchor ? `https://github.com/${anchor.fullName}` : null;

  function openAnchorRepo(e: React.SyntheticEvent) {
    if (!anchorUrl) return;
    finish(refocusForClick(e));
    window.open(anchorUrl, "_blank", "noopener");
  }

  async function copyAllLinks(e: React.SyntheticEvent) {
    const keyboard = refocusForClick(e);
    if (!keyboard) onSuppress();
    const ok = await copyText(
      targets.map((t) => `https://github.com/${t.fullName}`).join("\n")
    );
    closeAll(keyboard);
    onCopied?.(ids, ok);
  }

  return (
    <>
      {createPortal(
            <div
              ref={menuRef}
              role="menu"
              aria-label={`Actions for ${title}`}
              onKeyDown={(e) => {
                const down = e.key === "ArrowDown" || e.key === "j";
                const up = e.key === "ArrowUp" || e.key === "k";
                if (down || up) {
                  e.preventDefault();
                  moveFocus(e.target as HTMLElement, down ? 1 : -1);
                }
              }}
              className="fixed z-50 max-h-[80vh] overflow-y-auto rounded-lg border border-border bg-card py-1 shadow-md"
              style={{ top: pos.top, left: pos.left, width: 260 }}
            >
              <p aria-hidden="true" className="px-3 pt-1.5 pb-0.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                {title}
              </p>
              <button
                type="button"
                role="menuitem"
                aria-label={markAllDoneLabel}
                aria-describedby={markAllDoneHintId}
                disabled={markAllDoneDisabled || doneable === 0}
                onClick={(e) => {
                  finish(refocusForClick(e));
                  onMarkAllDone(ids);
                }}
                className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
              >
                <CheckCheck className="h-4 w-4 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{markAllDoneLabel}</span>
                  <span id={markAllDoneHintId} className="block truncate text-xs text-muted-foreground">{markAllDoneHint}</span>
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                aria-label={markAllReadLabel}
                aria-describedby={markAllReadHintId}
                disabled={markAllReadDisabled || readable === 0}
                onClick={(e) => {
                  finish(refocusForClick(e));
                  onMarkAllRead(ids);
                }}
                className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
              >
                <MailOpen className="h-4 w-4 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{markAllReadLabel}</span>
                  <span id={markAllReadHintId} className="block truncate text-xs text-muted-foreground">{markAllReadHint}</span>
                </span>
              </button>
              {onForceSync ? (
                <button
                  type="button"
                  role="menuitem"
                  aria-label={forceSyncLabel}
                  aria-describedby={forceSyncHintId}
                  disabled={forceSyncDisabled}
                  onClick={(e) => {
                    if (forceSyncDisabled) return;
                    finish(refocusForClick(e));
                    onForceSync(ids);
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <SyncSpinner spinning={Boolean(forceSyncBusy)} className="shrink-0" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{forceSyncLabel}</span>
                    <span id={forceSyncHintId} className="block truncate text-xs text-muted-foreground">{forceSyncHint}</span>
                  </span>
                </button>
              ) : null}
              {onPin ? (
                <>
                  <p aria-hidden="true" className="px-3 pt-1.5 pb-0.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                    Pin
                  </p>
                  {unpinnedIds.length > 0 ? (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={bulkBusy || disabled}
                      onClick={(e) => {
                        if (bulkBusy || disabled) return;
                        finish(refocusForClick(e));
                        onPin(unpinnedIds, true);
                      }}
                      className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Pin className="h-4 w-4 shrink-0" aria-hidden />
                      <span className="min-w-0 flex-1 truncate">
                        {pinnedIds.length === 0 ? "Pin all" : `Pin (${unpinnedIds.length})`}
                      </span>
                    </button>
                  ) : null}
                  {pinnedIds.length > 0 ? (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={bulkBusy || disabled}
                      onClick={(e) => {
                        if (bulkBusy || disabled) return;
                        finish(refocusForClick(e));
                        onPin(pinnedIds, false);
                      }}
                      className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <PinOff className="h-4 w-4 shrink-0" aria-hidden />
                      <span className="min-w-0 flex-1 truncate">
                        {unpinnedIds.length === 0 ? "Unpin all" : `Unpin (${pinnedIds.length})`}
                      </span>
                    </button>
                  ) : null}
                </>
              ) : null}
              <p aria-hidden="true" className="px-3 pt-1.5 pb-0.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                Rhythm{summary.rhythm && summary.rhythm !== "mixed" ? ` · ${rhythmLabel(summary.rhythm)}` : ""}
              </p>
              {summary.rhythm === "mixed" ? (
                <p className="px-3 pb-1 text-xs text-muted-foreground">Mixed</p>
              ) : null}
              {RHYTHM_OPTIONS.map((o) => {
                const current = o.value === summary.rhythm;
                return (
                  <button
                    key={o.value}
                    type="button"
                    role="menuitemradio"
                    aria-checked={current}
                    disabled={bulkBusy || disabled || rhythmDisabled || current}
                    onClick={(e) => chooseRhythm(o.value, e)}
                    className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span className="flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden>
                      {current ? <Check className="h-4 w-4" /> : null}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{o.label}</span>
                  </button>
                );
              })}
              <p aria-hidden="true" className="px-3 pt-1.5 pb-0.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                Snooze
              </p>
              {summary.snoozed !== "none" ? (
                <p className="px-3 pb-1 text-xs text-muted-foreground">
                  {summary.snoozed === "mixed" ? "Mixed" : "Snoozed"}
                </p>
              ) : null}
              {presets.map((p) => (
                <button
                  key={p.value}
                  type="button"
                  role="menuitem"
                  disabled={bulkBusy || disabled}
                  onClick={(e) => chooseSnooze(p.at, e)}
                  className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Clock className="h-4 w-4 shrink-0" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{p.label}</span>
                </button>
              ))}
              {anySnoozed ? (
                <button
                  type="button"
                  role="menuitem"
                  disabled={bulkBusy || disabled}
                  onClick={(e) => chooseSnooze(null, e)}
                  className="flex w-full cursor-pointer items-center gap-2 border-t border-border/40 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <span className="min-w-0 flex-1 truncate">Unsnooze all</span>
                </button>
              ) : null}
              {wokeIds.length > 0 && onDismissWoke ? (
                <button
                  type="button"
                  role="menuitem"
                  disabled={bulkBusy || disabled}
                  onClick={(e) => {
                    if (bulkBusy || disabled) return;
                    finish(refocusForClick(e));
                    onDismissWoke(wokeIds);
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 border-t border-border/40 px-3 py-2 text-left text-sm text-woke transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <AlarmClock className="h-4 w-4 shrink-0" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">
                    Dismiss Woke ({wokeIds.length})
                  </span>
                </button>
              ) : null}
              <p aria-hidden="true" className="px-3 pt-1.5 pb-0.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                Links
              </p>
              <button
                type="button"
                role="menuitem"
                onClick={openAnchorRepo}
                className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <ExternalLink className="h-4 w-4 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1 truncate">Open repo{anchor ? ` (${anchor.fullName})` : ""}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={copyAllLinks}
                className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <Link2 className="h-4 w-4 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1 truncate">Copy {count} {count === 1 ? "link" : "links"}</span>
              </button>
            </div>,
            document.body
          )}
    </>
  );
}
