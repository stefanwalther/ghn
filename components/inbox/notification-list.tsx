"use client";

import * as React from "react";
import { ExternalLink } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Kbd } from "@/components/ui/kbd";
import { SyncSpinner } from "@/components/ui/sync-spinner";
import { QUICK_SELECTS, isClosedItem, isMergedItem } from "@/lib/filters";
import { useUIStore } from "@/lib/ui-store";
import { cn } from "@/lib/utils";
import { saveLastOpened } from "@/lib/view-state";
import {
  ItemMenu,
  ItemMenuTrigger,
  type ItemMenuAction,
  type ItemMenuRequest,
} from "@/components/inbox/item-menu";
import { HintTooltip } from "@/components/ui/hint-tooltip";
import { WokeIndicator } from "@/components/woke-indicator";
import { formatSubjectWithPrNumber, parsePullNumber } from "@/lib/subject-number";
import { useWindowRows } from "@/lib/use-window-rows";

export interface InboxItem {
  id: string;
  repositoryId: string;
  repositoryName: string;
  subject: string;
  subjectType?: string | null;
  subjectState?: string | null;
  reason: string;
  prMerged?: boolean | null;
  createdAt: number;
  isRead: number;
  isDone: number;
  localUnread?: boolean;
  sourceUrl: string;
  due: boolean;
  dueLabel: string | null;
  isWoke?: boolean;
  wokeAt?: number | null;
}

const FAILURE_REASONS = new Set(["action_failed", "ci_failed"]);

export function reasonTone(reason: string): "destructive" | "merged" | "muted";
export function reasonTone(item: {
  reason: string;
  prMerged?: boolean | null;
  subjectState?: string | null;
}): "destructive" | "merged" | "secondary" | "muted";
export function reasonTone(
  reasonOrItem: string | { reason: string; prMerged?: boolean | null; subjectState?: string | null }
): "destructive" | "merged" | "secondary" | "muted" {
  const reason = typeof reasonOrItem === "string" ? reasonOrItem : reasonOrItem.reason;
  if (FAILURE_REASONS.has(reason)) return "destructive";
  if (reason === "merged") return "merged";
  if (typeof reasonOrItem !== "string") {
    if (isMergedItem({ reason, prMerged: reasonOrItem.prMerged ?? false })) return "merged";
    if (isClosedItem({ reason, prMerged: reasonOrItem.prMerged ?? false, subjectState: reasonOrItem.subjectState ?? null }))
      return "secondary";
  }
  return "muted";
}

function reasonDot(reason: string): string {
  if (FAILURE_REASONS.has(reason)) return "bg-destructive";
  if (reason === "merged") return "bg-merged";
  return "bg-primary";
}

function ageLabel(createdAt: number): string {
  const mins = Math.max(1, Math.round((Date.now() - createdAt) / 60000));
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

const countFormat = new Intl.NumberFormat("en-US");

/** "12 items", or "Showing 200 of 1,700 items" while more rows wait to load. */
export function itemCountLabel(loaded: number, total: number = loaded): string {
  if (total > loaded) {
    return `Showing ${countFormat.format(loaded)} of ${countFormat.format(total)} items`;
  }
  return `${countFormat.format(loaded)} ${loaded === 1 ? "item" : "items"}`;
}

export function ListToolbar({
  items,
  totalCount,
  heading,
  selected,
  showHints,
  onToggleAll,
  onQuickSelect,
}: {
  items: InboxItem[];
  /** Every matching row, loaded or not. Defaults to the loaded rows. */
  totalCount?: number;
  /** Optional section label shown beside the item count (e.g. "Needs review"). */
  heading?: string;
  selected: Set<string>;
  showHints: boolean;
  onToggleAll: () => void;
  onQuickSelect?: (reason: string) => void;
}) {
  const allSelected = items.length > 0 && items.every((i) => selected.has(i.id));
  const someSelected = !allSelected && items.some((i) => selected.has(i.id));
  return (
    <div className="flex flex-wrap items-center gap-3 border-b border-border/40 px-4 py-2">
      <Checkbox
        checked={allSelected}
        indeterminate={someSelected}
        onChange={onToggleAll}
        aria-label="Select all visible"
      />
      <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {heading ? <span className="font-medium text-foreground">{heading}</span> : null}
        {heading ? <span aria-hidden="true">·</span> : null}
        <span>{itemCountLabel(items.length, totalCount)}</span>
      </span>
      {showHints || onQuickSelect ? (
        <span className="ml-auto flex items-center gap-1">
          {showHints ? (
            <span className="mr-1 flex items-center gap-1 text-xs text-muted-foreground">
              <Kbd>j</Kbd>/<Kbd>k</Kbd> move <Kbd>x</Kbd> select <Kbd>a</Kbd> all
            </span>
          ) : null}
          {onQuickSelect ? (
            <>
              <span className="text-xs text-muted-foreground">Quick select:</span>
              {QUICK_SELECTS.map((q) => (
                <Button
                  key={q.value}
                  variant="ghost"
                  size="sm"
                  onClick={() => onQuickSelect(q.value)}
                  className="px-2 text-xs text-muted-foreground"
                >
                  {q.label}
                </Button>
              ))}
            </>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}

/** A row with one line of badges and one subject line is about this tall. */
const ROW_ESTIMATE = 68;

export interface NotificationListHandle {
  /**
   * Brings the row at `index` into view, and focuses it when asked. Works
   * for rows outside the rendered window: the list scrolls to them first and
   * finishes once the row has rendered.
   */
  revealRow: (index: number, options?: { focus?: boolean }) => void;
}

type OpenMenu = (
  item: InboxItem,
  anchor: { x: number; y: number } | null,
  triggerEl: HTMLElement | null
) => void;

export function NotificationList({
  items,
  selected,
  focusedId,
  showHints,
  syncingIds,
  activeRepo,
  activeRepos,
  onToggle,
  onToggleAll,
  onQuickSelect,
  onMenuAction,
  onOpen,
  onDismissWoke,
  onReachRow,
  hideToolbar,
  ref,
}: {
  items: InboxItem[];
  selected: Set<string>;
  focusedId?: string;
  showHints: boolean;
  syncingIds?: Set<string>;
  activeRepo?: string | string[];
  activeRepos?: string[];
  onToggle: (id: string) => void;
  onToggleAll: () => void;
  onQuickSelect?: (reason: string) => void;
  onMenuAction: (item: InboxItem, action: ItemMenuAction) => void;
  onOpen: (item: InboxItem) => void;
  onDismissWoke?: (repositoryId: string) => void;
  /** Reports the last row the list renders whenever it changes. */
  onReachRow?: (index: number) => void;
  hideToolbar?: boolean;
  ref?: React.Ref<NotificationListHandle>;
}) {
  const repoSet: Set<string> | null =
    activeRepos !== undefined
      ? new Set(activeRepos)
      : activeRepo === undefined || activeRepo === "all"
        ? null
        : new Set(Array.isArray(activeRepo) ? activeRepo : [activeRepo]);

  // One actions menu for the whole list. Rows render only its trigger.
  const [menu, setMenu] = React.useState<ItemMenuRequest | null>(null);
  const menuItem = menu ? (items.find((i) => i.id === menu.itemId) ?? null) : null;
  React.useEffect(() => {
    // The item left the list (done, filtered out): its menu goes with it.
    if (menu && !menuItem) setMenu(null);
  }, [menu, menuItem]);

  const openMenu = React.useCallback<OpenMenu>((item, anchor, triggerEl) => {
    setMenu({ itemId: item.id, anchor, triggerEl });
  }, []);
  const toggleMenu = React.useCallback((item: InboxItem, triggerEl: HTMLButtonElement) => {
    setMenu((prev) =>
      prev?.itemId === item.id ? null : { itemId: item.id, anchor: null, triggerEl }
    );
  }, []);
  const closeMenu = React.useCallback(() => setMenu(null), []);

  // Single-key menu opener ("m"): the list opens the menu on a new store
  // request. The seen-ref starts at the current sequence so a request made
  // before the list mounted never replays.
  const menuReq = useUIStore((s) => s.menuRequest);
  const seenMenu = React.useRef(menuReq?.n ?? 0);
  React.useEffect(() => {
    if (!menuReq || menuReq.n === seenMenu.current) return;
    seenMenu.current = menuReq.n;
    if (!items.some((i) => i.id === menuReq.id)) return;
    const trigger =
      document
        .getElementById(`notification-${menuReq.id}`)
        ?.querySelector<HTMLElement>('[aria-haspopup="menu"]') ?? null;
    setMenu({ itemId: menuReq.id, anchor: null, triggerEl: trigger });
  }, [menuReq, items]);

  const getItemKey = React.useCallback(
    (index: number) => items[index]?.id ?? String(index),
    [items]
  );
  const { listRef, virtualizer, scrollMargin } = useWindowRows({
    count: items.length,
    estimateSize: ROW_ESTIMATE,
    getItemKey,
  });

  // The last rendered row, overscan included, tells the caller how close
  // the reader is to the end of the loaded rows.
  const lastRendered = virtualizer
    ? (virtualizer.getVirtualItems().at(-1)?.index ?? -1)
    : items.length - 1;
  React.useEffect(() => {
    if (lastRendered >= 0) onReachRow?.(lastRendered);
  }, [lastRendered, onReachRow]);

  // Keyboard stepping can target a row outside the rendered window. Remember
  // it, scroll it in, and finish after the render that mounts it.
  const pendingReveal = React.useRef<{ id: string; focus: boolean } | null>(null);
  const latest = React.useRef({ items, virtualizer });
  latest.current = { items, virtualizer };
  const flushReveal = React.useCallback(() => {
    const target = pendingReveal.current;
    if (!target) return;
    const el = document.getElementById(`notification-${target.id}`);
    if (!el) return;
    pendingReveal.current = null;
    if (target.focus) el.focus({ preventScroll: true });
    el.scrollIntoView({ block: "nearest" });
  }, []);
  React.useEffect(() => {
    flushReveal();
  });
  React.useImperativeHandle(
    ref,
    () => ({
      revealRow(index, options) {
        const { items: current, virtualizer: rows } = latest.current;
        const item = current[index];
        if (!item) return;
        pendingReveal.current = { id: item.id, focus: options?.focus ?? false };
        if (rows && !document.getElementById(`notification-${item.id}`)) {
          rows.scrollToIndex(index, { align: "center" });
        }
        flushReveal();
      },
    }),
    [flushReveal]
  );

  const row = (item: InboxItem, index: number, start?: number) => (
    <NotificationRow
      key={item.id}
      item={item}
      index={index}
      start={start}
      measureRef={start === undefined ? undefined : virtualizer?.measureElement}
      checked={selected.has(item.id)}
      focused={focusedId === item.id}
      syncing={syncingIds?.has(item.id) ?? false}
      menuOpen={menu?.itemId === item.id}
      onToggle={onToggle}
      onOpen={onOpen}
      onDismissWoke={onDismissWoke}
      onOpenMenu={openMenu}
      onToggleMenu={toggleMenu}
    />
  );

  return (
    <div className="overflow-hidden rounded-lg bg-card shadow-sm">
      {hideToolbar ? null : (
        <ListToolbar
          items={items}
          selected={selected}
          showHints={showHints}
          onToggleAll={onToggleAll}
          onQuickSelect={onQuickSelect}
        />
      )}
      {virtualizer ? (
        <ul
          ref={listRef}
          className="relative divide-y divide-border/40"
          style={{ height: virtualizer.getTotalSize() }}
        >
          {virtualizer.getVirtualItems().map((v) => {
            const item = items[v.index];
            return item ? row(item, v.index, v.start - scrollMargin) : null;
          })}
        </ul>
      ) : (
        <ul ref={listRef} className="divide-y divide-border/40"
        >
          {items.map((item, index) => row(item, index))}
        </ul>
      )}
      <ItemMenu
        request={menu}
        item={menuItem}
        syncing={menuItem ? (syncingIds?.has(menuItem.id) ?? false) : false}
        isRepoSelected={menuItem !== null && repoSet !== null && repoSet.has(menuItem.repositoryId)}
        onAction={onMenuAction}
        onClose={closeMenu}
      />
    </div>
  );
}

const NotificationRow = React.memo(function NotificationRow({
  item,
  index,
  start,
  measureRef,
  checked,
  focused,
  syncing,
  menuOpen,
  onToggle,
  onOpen,
  onDismissWoke,
  onOpenMenu,
  onToggleMenu,
}: {
  item: InboxItem;
  index: number;
  /** Offset within a virtualized list; undefined renders the row in flow. */
  start?: number;
  measureRef?: (el: Element | null) => void;
  checked: boolean;
  focused: boolean;
  syncing: boolean;
  menuOpen: boolean;
  onToggle: (id: string) => void;
  onOpen: (item: InboxItem) => void;
  onDismissWoke?: (repositoryId: string) => void;
  onOpenMenu: OpenMenu;
  onToggleMenu: (item: InboxItem, triggerEl: HTMLButtonElement) => void;
}) {
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const merged = isMergedItem({ reason: item.reason, prMerged: item.prMerged ?? false });
  const closed = isClosedItem({
    reason: item.reason,
    prMerged: item.prMerged ?? false,
    subjectState: item.subjectState ?? null,
  });
  const tone = merged ? "merged" : closed ? "secondary" : reasonTone(item.reason);
  const { title, numberSuffix } = formatSubjectWithPrNumber(
    item.subject,
    parsePullNumber(item)
  );
  const virtual = start !== undefined;
  return (
    <li
      id={`notification-${item.id}`}
      data-index={virtual ? index : undefined}
      ref={measureRef}
      aria-busy={syncing || undefined}
      style={virtual ? { transform: `translateY(${start}px)` } : undefined}
      className={cn(
        "flex cursor-pointer scroll-mt-48 items-start gap-3 px-4 py-3 transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        virtual && "absolute left-0 top-0 w-full",
        item.isRead === 0 && "bg-accent/30",
        focused && "ring-2 ring-inset ring-ring"
      )}
      onClick={() => onOpen(item)}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        // Keyboard-initiated menus (Shift+F10 / Menu key) arrive
        // with a (0, 0) anchor; the menu falls back to the trigger.
        onOpenMenu(item, { x: e.clientX, y: e.clientY }, triggerRef.current);
      }}
      onKeyDown={(e) => {
        if ((e.target as HTMLElement).tagName === "INPUT") return;
        if (e.key === "F10" && e.shiftKey) {
          // Standard keyboard alternative to right-click. Browsers
          // that synthesize a contextmenu event for it are covered
          // above; this covers the ones that don't.
          e.preventDefault();
          e.stopPropagation();
          onOpenMenu(item, null, triggerRef.current);
          return;
        }
        // Row keys apply only when the row itself is focused so inner
        // controls keep their native keys (Space activates buttons).
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter") {
          e.preventDefault();
          onOpen(item);
        } else if (e.key === " ") {
          e.preventDefault();
          onToggle(item.id);
        }
      }}
      tabIndex={0}
    >
      <span
        onClick={(e) => {
          e.stopPropagation();
        }}
        className="flex items-start gap-3 self-stretch py-0.5 pr-3"
      >
        <Checkbox
          checked={checked}
          onChange={() => onToggle(item.id)}
          onClick={(e) => e.stopPropagation()}
          aria-label={`Select ${item.subject}`}
        />
        <span
          aria-hidden="true"
          onClick={(e) => {
            e.stopPropagation();
            onToggle(item.id);
          }}
          className={cn(
            "mt-2 h-2 w-2 shrink-0 cursor-pointer rounded-full",
            item.isRead === 0 ? (merged ? "bg-merged" : reasonDot(item.reason)) : "bg-transparent"
          )}
        />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="sr-only">{item.isRead === 0 ? "unread" : "read"}</span>
          <span className="text-xs text-muted-foreground">{item.repositoryName}</span>
          {item.subjectType === "PullRequest" ? (
            <Badge variant="outline">PR</Badge>
          ) : null}
          <Badge variant={tone}>
            {merged ? "merged" : closed ? "closed" : item.reason.replace("_", " ")}
          </Badge>
          {item.dueLabel ? <Badge variant="accent">{item.dueLabel}</Badge> : null}
          {item.isWoke ? (
            <WokeIndicator
              variant="badge"
              repoName={item.repositoryName}
              wokeAt={item.wokeAt}
              onDismiss={onDismissWoke ? () => onDismissWoke(item.repositoryId) : undefined}
            />
          ) : null}
          {item.localUnread ? (
            <HintTooltip label="Unread is local only; GitHub has no mark-unread endpoint">
              <span className="cursor-help text-xs text-muted-foreground underline decoration-dotted underline-offset-2">
                local only
              </span>
            </HintTooltip>
          ) : null}
          <span className="font-mono text-xs text-muted-foreground">
            {ageLabel(item.createdAt)}
          </span>
        </div>
        <p className="mt-1 flex min-w-0 items-baseline gap-1.5 text-sm font-medium">
          <span className="min-w-0 truncate">{title}</span>
          {numberSuffix ? (
            <span className="shrink-0 font-mono text-xs font-normal tabular-nums text-muted-foreground">
              {numberSuffix}
            </span>
          ) : null}
        </p>
      </div>
      <div className="flex shrink-0 items-start" onClick={(e) => e.stopPropagation()}>
        {syncing ? (
          <span
            role="status"
            aria-label={`Syncing ${item.subject}`}
            className="p-2 text-muted-foreground"
          >
            <SyncSpinner />
            <span className="sr-only">Syncing…</span>
          </span>
        ) : null}
        <ItemMenuTrigger
          ref={triggerRef}
          item={item}
          open={menuOpen}
          onToggle={onToggleMenu}
        />
        <HintTooltip label={`Open source for ${item.subject}`}>
          <a
            href={item.sourceUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Open source for ${item.subject}`}
            onClick={(e) => {
              e.stopPropagation();
              saveLastOpened(item.id);
            }}
            className="cursor-pointer rounded-md p-2 transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ExternalLink className="h-4 w-4" aria-hidden />
          </a>
        </HintTooltip>
      </div>
    </li>
  );
});
