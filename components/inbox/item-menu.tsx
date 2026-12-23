"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import { BellOff, Check, ExternalLink, Link2, Mail, MailOpen, MoreHorizontal, MousePointerClick, PanelRight } from "lucide-react";
import { Kbd } from "@/components/ui/kbd";
import { HintTooltip } from "@/components/ui/hint-tooltip";
import { SyncSpinner } from "@/components/ui/sync-spinner";
import type { BulkAction } from "@/components/inbox/bulk-bar";
import type { InboxItem } from "@/components/inbox/notification-list";
import { cn } from "@/lib/utils";
import { useOpenOverlay } from "@/lib/open-overlays";

export type ItemMenuAction = "open" | "drawer" | "copy" | "sync" | "select-repo" | BulkAction;

const MENU_WIDTH = 240;
const MENU_GAP = 8;
const ITEM_HEIGHT = 37;
const MENU_PADDING = 16;
/** Heading plus divider added between menu sections (cursor-anchored height). */
const SECTION_EXTRA = 34;

interface MenuEntry {
  value: ItemMenuAction;
  label: string;
  hint?: string;
}

interface MenuSection {
  heading: string;
  items: MenuEntry[];
}

function menuSections(item: InboxItem, isRepoSelected?: boolean): MenuSection[] {
  return [
    {
      heading: "Triage",
      items: [
        { value: "done", label: "Mark as done", hint: "d" },
        item.isDone === 1 || item.isRead !== 0
          ? { value: "unread", label: "Mark as unread", hint: "u" }
          : { value: "read", label: "Mark as read", hint: "r" },
        { value: "unsubscribe", label: "Unsubscribe and mute", hint: "⇧U" },
      ],
    },
    {
      heading: "Open",
      items: [
        { value: "drawer", label: "Open details", hint: "⇧D" },
        { value: "open", label: "Open source", hint: "o" },
        { value: "copy", label: "Copy link", hint: "c" },
      ],
    },
    {
      heading: "Manage",
      items: [
        { value: "sync", label: "Sync this item", hint: "s" },
        isRepoSelected
          ? { value: "select-repo", label: "Show all repositories" }
          : { value: "select-repo", label: "Select this repository" },
      ],
    },
  ];
}

/** The laid-out menu height, or an estimate from its rows before it has one. */
function menuHeight(sections: MenuSection[], menu: HTMLElement | null): number {
  if (menu && menu.offsetHeight > 0) return menu.offsetHeight;
  const rows = sections.reduce((n, s) => n + s.items.length, 0);
  return rows * ITEM_HEIGHT + sections.length * SECTION_EXTRA + MENU_PADDING;
}

/** The row a shared menu is open for, and where it opens. */
export interface ItemMenuRequest {
  itemId: string;
  /**
   * Cursor position from a right-click. Null, or (0, 0) from a keyboard
   * context menu, anchors the menu to the row's trigger instead.
   */
  anchor: { x: number; y: number } | null;
  /** The row's trigger, for positioning and for focus on close. */
  triggerEl: HTMLElement | null;
}

/**
 * The per-row button that opens the shared actions menu. Rows render only
 * this; the menu itself is mounted once for the whole list.
 */
export const ItemMenuTrigger = React.memo(function ItemMenuTrigger({
  item,
  open,
  onToggle,
  ref,
}: {
  item: InboxItem;
  open: boolean;
  onToggle: (item: InboxItem, triggerEl: HTMLButtonElement) => void;
  ref?: React.Ref<HTMLButtonElement>;
}) {
  return (
    <HintTooltip label={`Actions for ${item.subject}`} shortcut="m">
      <button
        ref={ref}
        type="button"
        aria-label={`Actions for ${item.subject}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          onToggle(item, e.currentTarget);
        }}
        className="cursor-pointer rounded-md p-2 transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <MoreHorizontal className="h-4 w-4" aria-hidden />
      </button>
    </HintTooltip>
  );
});

function menuPosition(
  height: number,
  anchor: { x: number; y: number } | null,
  triggerEl: HTMLElement | null
): { top: number; left: number } {
  if (anchor && (anchor.x > 0 || anchor.y > 0)) {
    // Right-click: open at the cursor, clamped into the viewport.
    return {
      top: Math.max(MENU_GAP, Math.min(anchor.y, window.innerHeight - height - MENU_GAP)),
      left: Math.max(MENU_GAP, Math.min(anchor.x, window.innerWidth - MENU_WIDTH - MENU_GAP)),
    };
  }
  // Keyboard-initiated (Shift+F10 / Menu key carries no cursor position)
  // or "..." click: anchor to the whole action group (menu trigger + source
  // link) so the dropdown clears both buttons instead of touching the
  // external link.
  const rect = (triggerEl?.parentElement ?? triggerEl)?.getBoundingClientRect();
  if (!rect) return { top: 0, left: 0 };
  const below = rect.bottom + MENU_GAP;
  return {
    top:
      below + height + MENU_GAP > window.innerHeight
        ? Math.max(MENU_GAP, rect.top - height - MENU_GAP)
        : below,
    left: Math.max(
      MENU_GAP,
      Math.min(rect.right - MENU_WIDTH, window.innerWidth - MENU_WIDTH - MENU_GAP)
    ),
  };
}

/**
 * The actions menu for one row, mounted once per list and opened for
 * whichever row asks. Each new request object (re)opens it and moves focus
 * into it; `onClose` clears the request. `item` is the row's current data,
 * so the entries follow it (Mark as read turns into Mark as unread) without
 * reopening the menu.
 */
export function ItemMenu({
  request,
  item: liveItem,
  syncing,
  isRepoSelected,
  onAction,
  onClose,
}: {
  request: ItemMenuRequest | null;
  item: InboxItem | null;
  syncing?: boolean;
  /** True when the list is already showing only this item's repository. */
  isRepoSelected?: boolean;
  onAction: (item: InboxItem, action: ItemMenuAction) => void;
  onClose: () => void;
}) {
  const item = request ? liveItem : null;
  const open = item !== null;
  useOpenOverlay(open);
  const menuRef = React.useRef<HTMLDivElement>(null);

  const sections = React.useMemo(
    () => (item ? menuSections(item, isRepoSelected) : []),
    [item, isRepoSelected]
  );

  // The latest values for the effects below, without resubscribing them.
  const latest = React.useRef({ request, sections, onClose });
  latest.current = { request, sections, onClose };

  // Positioned once per request, before paint, so the menu never flashes at
  // the wrong place. A changed item (say, now read) keeps the position.
  const [pos, setPos] = React.useState({ top: 0, left: 0 });
  React.useLayoutEffect(() => {
    if (!request) return;
    const height = menuHeight(latest.current.sections, menuRef.current);
    setPos(menuPosition(height, request.anchor, request.triggerEl));
  }, [request]);

  /** Closes the menu, refocusing the row's trigger on request. */
  const close = React.useCallback((focusTrigger = false) => {
    const trigger = latest.current.request?.triggerEl;
    latest.current.onClose();
    if (focusTrigger) trigger?.focus();
  }, []);

  React.useEffect(() => {
    if (!request) return;
    menuRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [request]);

  React.useEffect(() => {
    if (!open) return;
    function onPointerDown(e: MouseEvent) {
      const target = e.target as Node | null;
      if (
        target &&
        !menuRef.current?.contains(target) &&
        !latest.current.request?.triggerEl?.contains(target)
      ) {
        close();
      }
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") close(true);
    }
    function onScroll() {
      close();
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
  }, [open, close]);

  function moveFocus(current: HTMLElement, delta: 1 | -1) {
    const buttons = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    const idx = buttons.indexOf(current as HTMLButtonElement);
    const next = buttons[(idx + delta + buttons.length) % buttons.length];
    next?.focus();
  }

  if (!item) return null;

  function choose(action: ItemMenuAction) {
    if (!item) return;
    close(true);
    onAction(item, action);
  }

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={`Actions for ${item.subject}`}
      onKeyDown={(e) => {
        const down = e.key === "ArrowDown" || e.key === "j";
        const up = e.key === "ArrowUp" || e.key === "k";
        if (down || up) {
          e.preventDefault();
          moveFocus(e.target as HTMLElement, down ? 1 : -1);
        }
      }}
      className="fixed z-50 overflow-hidden rounded-lg border border-border bg-card py-1 shadow-md"
      style={{ top: pos.top, left: pos.left, width: MENU_WIDTH }}
    >
      {sections.map((section) => (
        <React.Fragment key={section.heading}>
          <div role="separator" aria-hidden="true" className="my-1 border-t border-border/40" />
          <div role="group" aria-label={section.heading}>
            <p
              aria-hidden="true"
              className="px-3 pt-1.5 pb-0.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase"
            >
              {section.heading}
            </p>
            {section.items.map((entry) => (
              <button
                key={entry.value}
                type="button"
                role="menuitem"
                onClick={() => choose(entry.value)}
                className={cn(
                  "flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                )}
              >
                {entry.value === "open" ? (
                  <ExternalLink className="h-4 w-4 shrink-0" aria-hidden />
                ) : entry.value === "drawer" ? (
                  <PanelRight className="h-4 w-4 shrink-0" aria-hidden />
                ) : entry.value === "copy" ? (
                  <Link2 className="h-4 w-4 shrink-0" aria-hidden />
                ) : entry.value === "sync" ? (
                  <SyncSpinner spinning={syncing} className="shrink-0" />
                ) : entry.value === "select-repo" ? (
                  <MousePointerClick className="h-4 w-4 shrink-0" aria-hidden />
                ) : entry.value === "done" ? (
                  <Check className="h-4 w-4 shrink-0" aria-hidden />
                ) : entry.value === "read" ? (
                  <MailOpen className="h-4 w-4 shrink-0" aria-hidden />
                ) : entry.value === "unread" ? (
                  <Mail className="h-4 w-4 shrink-0" aria-hidden />
                ) : (
                  <BellOff className="h-4 w-4 shrink-0" aria-hidden />
                )}
                <span className="min-w-0 flex-1 truncate">
                  {entry.value === "sync" && syncing ? "Syncing…" : entry.label}
                </span>
                {entry.hint ? <Kbd>{entry.hint}</Kbd> : null}
              </button>
            ))}
          </div>
        </React.Fragment>
      ))}
    </div>,
    document.body
  );
}
