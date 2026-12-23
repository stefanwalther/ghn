"use client";

import { useSearchParams } from "next/navigation";
import * as React from "react";
import dynamic from "next/dynamic";
import { BulkBar, type BulkAction } from "@/components/inbox/bulk-bar";
import { DigestSection } from "@/components/inbox/digest-section";
import {
  EmptyInbox,
  ErrorInbox,
  LoadingInbox,
  QuietEmptyState,
  ResolvedOnlyEmptyState,
} from "@/components/inbox/empty-states";
import { FilterSidebar } from "@/components/inbox/filter-sidebar";
import { InboxFilters } from "@/components/inbox/inbox-filters";
import type { ItemMenuAction } from "@/components/inbox/item-menu";
import {
  ListToolbar,
  NotificationList,
  type InboxItem,
  type NotificationListHandle,
} from "@/components/inbox/notification-list";
import {
  computeSweepCount,
  countExcludedByCategory,
  ResolvedTray,
  SweepUndoBanner,
} from "@/components/inbox/resolved-tray";
import { Button } from "@/components/ui/button";
import { HintTooltip } from "@/components/ui/hint-tooltip";
import {
  PollWindowRetryButton,
  SyncedAgo,
  SyncStatusControls,
} from "@/components/inbox/sync-status-controls";
import { isAltHintKey, isEditableTarget } from "@/lib/shortcuts";
import { useDialogFocus } from "@/lib/dialog-focus";
import { hasOpenOverlay } from "@/lib/open-overlays";
import { nextSnoozeWakeAt } from "@/lib/snooze";
import { useSnoozeWakeTimer } from "@/lib/use-snooze-wake";
import { useStableCallback } from "@/lib/use-stable-callback";
import { replaceInboxUrl } from "@/lib/url-sync";
import { copyText } from "@/lib/clipboard";
import {
  describeBulkResult,
  describeRepoActionResult,
  describeRepoDoneResult,
  queuedBannerText,
  BULK_CONFIRM_THRESHOLD,
} from "@/lib/bulk";
import {
  LOAD_MORE_WITHIN,
  removeGoneThread,
  useBulkAction,
  useInfiniteNotifications,
  useMarkRepoDone,
  useMarkRepoRead,
  useRepoSync,
  useSweepResolved,
  useSyncFlow,
  useThreadSync,
  useUndoBulk,
  useUpdateRepository,
  type BulkMutationBody,
  type RepoSyncResponse,
} from "@/lib/queries";
import { syncErrorMessage } from "@/lib/sync-errors";
import {
  hasRepoBulkAgeScope,
  matchesRepoDoneScope,
  sameRepoBulkScope,
} from "@/lib/repo-bulk-scope";
import { useUIStore } from "@/lib/ui-store";
import {
  isResolvedTrayActive,
  RESOLVED_CATEGORIES,
  resolvedCategoryOf,
  type ResolvedCategory,
} from "@/lib/filters";
import type { InboxBucket, ResolvedSummary } from "@/lib/notifications-query";
import {
  applyPendingIntents,
  nextFocusIndex,
  nextRepoAfterMarkDone,
  nextRepoToReview,
  nextSelection,
  toggleAllSelection,
  type PendingIntent,
} from "@/lib/inbox-state";
import {
  parseInboxFilters,
  serializeInboxFilters,
  loadInboxFilters,
  saveInboxFilters,
  loadLastOpened,
  saveLastOpened,
  FILTER_DEFAULT_WIDTH,
  FILTER_MAX_WIDTH,
  FILTER_MIN_WIDTH,
  clampFilterWidth,
  loadFilterWidth,
  saveFilterWidth,
  displayState,
  filtersEqual,
  isAllStates,
  isDoneOnly,
  isUnreadOnly,
  toggleInList,
  type InboxFilters as Filters,
} from "@/lib/view-state";
import { useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "@/lib/query-keys";
import { selectionKey } from "@/lib/list-selection";
import { cn } from "@/lib/utils";

/** Max concurrent per-repo force syncs in a bulk selection, keeping below the browser socket cap and GitHub secondary rate limits. */
const BULK_FORCE_SYNC_CONCURRENCY = 3;

const DEFAULT_RESOLVED_CATEGORIES: Record<ResolvedCategory, boolean> = {
  release: true,
  merged: true,
  closed: true,
};

const EMPTY_RESOLVED_SUMMARY: ResolvedSummary = {
  release: 0,
  merged: 0,
  closed: 0,
  total: 0,
};

// The preview drawer (markdown, checks, comments) loads the first time a
// thread opens, not with the inbox.
const ItemDrawer = dynamic(
  () => import("@/components/inbox/item-drawer").then((m) => m.ItemDrawer),
  { ssr: false }
);

// Runs before paint on the client (no-op on the server) so the stored
// width is applied before anything is shown.
const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? React.useLayoutEffect : React.useEffect;

function InboxView() {
  const searchParams = useSearchParams();
  const filters = parseInboxFilters(searchParams);
  const client = useQueryClient();
  const trayActive = isResolvedTrayActive(filters);
  const mainBucket: InboxBucket = trayActive ? "actionable" : "all";
  const notifKey = queryKeys.notifications(filters, null, mainBucket);
  // Sent triage intents not yet confirmed. The displayed list folds these
  // over the last trusted server snapshot, so pre-commit refetches can
  // never restore rows that optimistic triage just removed.
  const pendingRef = React.useRef<PendingIntent[]>([]);
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [focusIdx, setFocusIdx] = React.useState<number | null>(null);
  const [drawerItem, setDrawerItem] = React.useState<InboxItem | null>(null);
  const [showHints, setShowHints] = React.useState(false);
  const [notice, setNotice] = React.useState<string | null>(null);
  // Notices are errors (red) by default; passing confirmations go muted.
  const [noticeKind, setNoticeKind] = React.useState<"error" | "info">("error");
  function say(msg: string | null, kind: "error" | "info" = "error") {
    setNotice(msg);
    if (msg !== null) setNoticeKind(kind);
  }
  const [activeCategories, setActiveCategories] = React.useState<
    Record<ResolvedCategory, boolean>
  >(DEFAULT_RESOLVED_CATEGORIES);
  const [inspectOpen, setInspectOpen] = React.useState(false);
  const [excludedIds, setExcludedIds] = React.useState<Set<string>>(new Set());
  const [sweepUndo, setSweepUndo] = React.useState<{
    ids: string[];
    count: number;
    expiresAt: number;
    secondsLeft: number;
  } | null>(null);
  const [confirmUnsub, setConfirmUnsub] = React.useState<string[] | null>(null);
  const [confirmDone, setConfirmDone] = React.useState<{
    repositoryIds: string[];
    total: number;
    main: number;
    quiet: number;
    scope: { states: Filters["states"]; types: Filters["types"]; ages: Filters["ages"] };
  } | null>(null);
  // Same destructive guard for id-list bulks: selecting 30 rows and hitting
  // Done must confirm just like a 30-item repo Done does.
  const [confirmBulk, setConfirmBulk] = React.useState<{
    action: BulkAction;
    ids: string[];
  } | null>(null);
  const [confirmSweep, setConfirmSweep] = React.useState<{
    count: number;
    categories: ResolvedCategory[];
    excludeIds: string[];
    excludedByCategory: Record<ResolvedCategory, number>;
    repos: string[];
    types: string[];
    ages: Filters["ages"];
    breakdown: string;
  } | null>(null);
  const confirmDialogRef = React.useRef<HTMLDivElement>(null);
  useDialogFocus(
    confirmDialogRef,
    confirmUnsub !== null ||
      confirmDone !== null ||
      confirmBulk !== null ||
      confirmSweep !== null
  );
  // Per-repo pending set: only the syncing repo spins, every other repo stays
  // usable while a large background write-back drains. Replaces the old
  // global guard that blocked a second Done for seconds.
  const [pendingRepos, setPendingRepos] = React.useState<Set<string>>(new Set());
  // Filter sidebar width persists across visits. It stays hidden until the
  // stored value is applied before first paint, so the wrong width never
  // flashes on screen.
  const [sidebarWidth, setSidebarWidth] = React.useState<number>(FILTER_DEFAULT_WIDTH);
  const [sidebarReady, setSidebarReady] = React.useState(false);
  const [resizingSidebar, setResizingSidebar] = React.useState(false);
  const [handleVisible, setHandleVisible] = React.useState(false);
  const handleHoveredRef = React.useRef(false);
  const handleFocusedRef = React.useRef(false);
  const listHandle = React.useRef<NotificationListHandle>(null);
  const sidebarDragStartRef = React.useRef<{ clientX: number; width: number } | null>(null);

  useIsomorphicLayoutEffect(() => {
    setSidebarWidth(loadFilterWidth());
    setSidebarReady(true);
  }, []);

  React.useEffect(() => {
    if (!resizingSidebar) return;
    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "ew-resize";
    return () => {
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
    };
  }, [resizingSidebar]);

  // Remembered filters: a bare entry (empty query) restores the last
  // explicit set via replace so shared links keep working. Every explicit
  // navigation overwrites memory, including clears back to defaults.
  const filterRestoreOnceRef = React.useRef(false);
  const filterPersistInitRef = React.useRef(false);
  React.useEffect(() => {
    if (filterRestoreOnceRef.current) return;
    filterRestoreOnceRef.current = true;
    try {
      if (searchParams.toString() !== "") return;
      const stored = loadInboxFilters();
      if (!stored) return;
      const serialized = serializeInboxFilters(stored);
      if (!serialized) return;
      replaceInboxUrl(`/${serialized}`);
    } catch {
      // fail open: URL defaults render as today
    }
  }, [searchParams]);

  React.useEffect(() => {
    try {
      const raw = searchParams.toString();
      // Skip only the very first bare render so we never clobber memory
      // with defaults before the restore above runs. Later empties are
      // explicit clears and must overwrite memory with defaults.
      if (!filterPersistInitRef.current) {
        filterPersistInitRef.current = true;
        if (raw === "") return;
      }
      saveInboxFilters(filters);
    } catch {
      // ignore private-mode failures
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  function resizeSidebarByDelta(clientX: number): void {
    const start = sidebarDragStartRef.current;
    if (!start) return;
    setSidebarWidth(clampFilterWidth(start.width + (clientX - start.clientX)));
  }

  function endSidebarResize(e: React.PointerEvent<HTMLDivElement>): void {
    if (!sidebarDragStartRef.current) return;
    sidebarDragStartRef.current = null;
    setResizingSidebar(false);
    if (e.type === "pointercancel") {
      handleHoveredRef.current = false;
    } else {
      const rect = e.currentTarget.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        handleHoveredRef.current =
          e.clientX >= rect.left &&
          e.clientX <= rect.right &&
          e.clientY >= rect.top &&
          e.clientY <= rect.bottom;
      }
    }
    if (!handleHoveredRef.current && !handleFocusedRef.current) {
      setHandleVisible(false);
    }
    setSidebarWidth((current) => {
      saveFilterWidth(current);
      return current;
    });
  }
  const bulkMutation = useBulkAction();
  const sweepMutation = useSweepResolved();
  const undoBulkMutation = useUndoBulk();
  const markRepoDoneMutation = useMarkRepoDone();
  const markRepoReadMutation = useMarkRepoRead();
  const {
    syncOne: syncThread,
    syncingIds,
  } = useThreadSync(filters);
  const { syncRepo, syncingRepoIds } = useRepoSync();
  const updateRepo = useUpdateRepository();
  const bulkBusy = bulkMutation.isPending;
  const sweepBusy = sweepMutation.isPending || undoBulkMutation.isPending;
  // Central sync flow: manual refresh, poll window, and the truthful header
  // state derived from the shared notifications and connection entries.
  const sync = useSyncFlow(filters, { bucket: mainBucket });
  const {
    lastSyncAt,
    serverNow: syncServerNow,
    fetchedAt,
    syncError,
    conn,
    syncing,
    pollSecs,
  } = sync;

  const notifQuery = useInfiniteNotifications(filters, { bucket: mainBucket });
  const serverList = React.useMemo(
    () => notifQuery.data?.mainFlow ?? [],
    [notifQuery.data]
  );
  const resolvedSummary = React.useMemo(
    () => notifQuery.data?.resolvedSummary ?? EMPTY_RESOLVED_SUMMARY,
    [notifQuery.data]
  );
  const resolvedQuery = useInfiniteNotifications(filters, {
    bucket: "resolved",
    enabled: trayActive && inspectOpen && resolvedSummary.total > 0,
  });
  const resolvedItems = React.useMemo(
    () => resolvedQuery.data?.mainFlow ?? [],
    [resolvedQuery.data]
  );
  const clearCount = computeSweepCount(
    resolvedSummary,
    activeCategories,
    resolvedItems,
    excludedIds
  );
  const collapsed = notifQuery.data?.collapsedSection ?? [];
  const quietTotal = collapsed.reduce((n, g) => n + g.pendingCount, 0);
  // The quiet group matching the repo filter, when the filter names exactly
  // one repo whose items are all still collapsed. With several repos the
  // generic notice covers the set; with all repos it covers everything.
  const matchingQuiet =
    filters.repos.length === 0
      ? collapsed
      : collapsed.filter((g) => filters.repos.includes(g.repositoryId));
  const activeQuietGroup =
    filters.repos.length === 1
      ? matchingQuiet.find((g) => g.repositoryId === filters.repos[0])
      : undefined;
  const showQuietNotice =
    collapsed.length > 0 &&
    (filters.repos.length === 0 || matchingQuiet.length > 0);
  const typeFacets = notifQuery.data?.facets?.types ?? [];
  const repoFacets = React.useMemo(
    () => notifQuery.data?.facets?.repos ?? [],
    [notifQuery.data]
  );
  const serverNow = notifQuery.data?.now;
  const nextWakeAt = React.useMemo(
    () => nextSnoozeWakeAt(repoFacets.map((r) => r.snoozedUntil), serverNow ?? Date.now()),
    [repoFacets, serverNow]
  );
  useSnoozeWakeTimer(nextWakeAt, serverNow, () => {
    void notifQuery.refetch();
    void client.invalidateQueries({ queryKey: queryKeys.repositories() });
  });
  const refreshing = notifQuery.isFetching && !notifQuery.isPending;
  const queuedBanner = queuedBannerText(notifQuery.data?.queueDepth ?? 0);
  // Loading means the very first fetch, with nothing to show yet. A filter
  // change keeps the previous view on screen (see the snapshot below), so
  // it never flashes the placeholder.
  const status =
    notifQuery.isPending && !notifQuery.data
      ? "loading"
      : notifQuery.isError && !notifQuery.data
        ? "error"
        : "ready";

  // The displayed list folds sent-but-unconfirmed triage intents over the
  // last trusted server snapshot for the active view. Intents only apply
  // to the view that sent them, and the snapshot refreshes on every view
  // change, so rows from another filter can never appear here. Facets and
  // sidebar counts come from the shared cache, which applies the same
  // optimistic math.
  const viewKey = JSON.stringify(notifKey);
  // Bumped when intents are released after their confirming refetch, so
  // the list re-renders without them.
  const [, setIntentRelease] = React.useState(0);
  /**
   * Stops folding triage intents over the snapshot once the inbox has been
   * refetched after the commit. Releasing them as soon as the request
   * returns would let the snapshot taken before the commit show the triaged
   * rows again until that refetch lands. The caller is not held: the bulk
   * bar and the keyboard are free as soon as the request returns.
   */
  const releaseIntentsAfterRefetch = (done: PendingIntent[]) => {
    void client
      .refetchQueries({ queryKey: notifKey, exact: true }, { cancelRefetch: false })
      .catch(() => null)
      .finally(() => {
        pendingRef.current = pendingRef.current.filter((i) => !done.includes(i));
        setIntentRelease((n) => n + 1);
      });
  };
  const [viewSnapshot, setViewSnapshot] = React.useState<{
    key: string;
    base: InboxItem[];
  } | null>(null);
  const viewIntents = pendingRef.current.filter((i) => i.viewKey === viewKey);
  // The snapshot adopts server data it can trust: settled data, or cached
  // data that already belongs to this view. Refetching a revisited view
  // keeps that view's own cache visible while the fresh copy loads; only
  // placeholder data is excluded, because while a view loads it holds the
  // previous view's rows and those must never become the trusted base.
  // While intents for this view are pending the base stays frozen so
  // pre-commit refetches cannot restore triaged rows.
  const settled = !notifQuery.isFetching;
  if (
    !viewSnapshot ||
    (viewSnapshot.key !== viewKey &&
      !notifQuery.isPlaceholderData &&
      !notifQuery.isPending) ||
    (viewSnapshot.key === viewKey &&
      viewIntents.length === 0 &&
      settled &&
      viewSnapshot.base !== serverList)
  ) {
    // Adjusting state during render for a changed key or a fresh snapshot
    // is the sanctioned pattern; it renders the corrected value immediately
    // instead of flashing one frame of stale rows.
    setViewSnapshot({ key: viewKey, base: serverList });
  }
  // While a new view loads, its placeholder data is never adopted. The
  // previous view's snapshot stays on screen instead, with that view's own
  // intents, and swaps out in a single render once the new view's data
  // lands, so a filter click shows no loading placeholder and no mix of
  // the two views.
  const shownKey = viewSnapshot?.key ?? viewKey;
  const shownIntents =
    shownKey === viewKey
      ? viewIntents
      : pendingRef.current.filter((i) => i.viewKey === shownKey);
  const items = applyPendingIntents(viewSnapshot?.base ?? [], shownIntents, shownKey);
  // The inbox loads 200 rows at a time. The total covers the rows not
  // loaded yet; `a` and the quick selects act on the loaded rows only.
  const hasMore = notifQuery.data?.hasMore === true;
  const totalCount = hasMore
    ? Math.max(notifQuery.data?.totalCount ?? 0, items.length)
    : items.length;

  // The last row the list rendered or the keyboard reached, whichever
  // reported last. Once it comes within 30 rows of the end, the next page
  // loads. A ref, so scrolling never re-renders the inbox.
  const reachedRow = React.useRef(-1);
  // Measured against the loaded server rows, not the displayed ones: while
  // triage intents freeze the displayed list, a landed page must not look
  // like a list that is still short and pull in page after page.
  const pager = {
    canLoad:
      notifQuery.hasNextPage && !notifQuery.isFetching && !notifQuery.isPlaceholderData,
    length: serverList.length,
    fetchNextPage: notifQuery.fetchNextPage,
  };
  const pagerRef = React.useRef(pager);
  pagerRef.current = pager;
  const loadMoreNear = useStableCallback((index?: number) => {
    if (index !== undefined) reachedRow.current = index;
    const { canLoad, length, fetchNextPage } = pagerRef.current;
    if (canLoad && reachedRow.current >= length - LOAD_MORE_WITHIN) void fetchNextPage();
  });
  // A page that lands short, or a fetch that blocked the last check, gets
  // another look once the list settles.
  React.useEffect(() => {
    loadMoreNear();
  }, [loadMoreNear, serverList.length, pager.canLoad]);

  React.useEffect(() => {
    if (notifQuery.isError && notifQuery.data) {
      say("Refresh failed. Showing last loaded data.");
    }
  }, [notifQuery.isError, notifQuery.data]);

  React.useEffect(() => {
    try {
      if ("scrollRestoration" in history) history.scrollRestoration = "auto";
    } catch {
      // ignore
    }
    if (status !== "ready") return;
    const last = loadLastOpened();
    if (last) {
      const index = items.findIndex((i) => i.id === last);
      if (index >= 0) listHandle.current?.revealRow(index);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- restore once, when the inbox first loads
  }, [status]);

  const refresh = sync.refresh;
  const onHeaderRefresh = useStableCallback((opts?: { full?: boolean; auto?: boolean }) => {
    void refresh(opts);
  });

  // Filter writes go through the history API, so the URL (and `filters`) trails
  // them. Requests still on their way, oldest first, with the URL they were
  // made on top of: a fast second change builds on the newest request
  // instead of the stale URL, and is compared against it. Once the URL shows
  // one of them, the older ones are done; any other URL came from elsewhere
  // and is the base again.
  const requested = React.useRef<{ from: string; queue: { key: string; filters: Filters }[] }>({
    from: "",
    queue: [],
  });
  const urlKey = serializeInboxFilters(filters);

  function settleRequests() {
    const r = requested.current;
    const idx = r.queue.findIndex((q) => q.key === urlKey);
    if (idx !== -1) r.queue = r.queue.slice(idx + 1);
    else if (r.from !== urlKey) r.queue = [];
    r.from = urlKey;
  }

  // Settle on every URL the page renders, not only on the next write: an
  // outside navigation (say from ?repo=A back to /) must drop a request
  // that already landed, or the next change would bring repo=A back.
  useIsomorphicLayoutEffect(() => {
    settleRequests();
  }, [urlKey]);

  // Reset the resolved tray's local inspection state whenever filters change so
  // unchecked items or toggled-off chips never carry over to a different view.
  React.useEffect(() => {
    setInspectOpen(false);
    setExcludedIds(new Set());
    setActiveCategories(DEFAULT_RESOLVED_CATEGORIES);
  }, [urlKey]);

  React.useEffect(() => {
    if (resolvedSummary.total === 0) {
      setInspectOpen(false);
    }
  }, [resolvedSummary.total]);

  const sweepUndoExpiresAt = sweepUndo?.expiresAt ?? null;
  React.useEffect(() => {
    if (sweepUndoExpiresAt === null || undoBulkMutation.isPending) return;
    const tick = () => {
      const remainingMs = sweepUndoExpiresAt - Date.now();
      if (remainingMs <= 0) {
        setSweepUndo(null);
        return;
      }
      const nextSecs = Math.max(1, Math.ceil(remainingMs / 1000));
      setSweepUndo((prev) =>
        prev && prev.secondsLeft !== nextSecs ? { ...prev, secondsLeft: nextSecs } : prev
      );
    };
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, [sweepUndoExpiresAt, undoBulkMutation.isPending]);

  /** The filter the next change should build on: the newest request, else the URL. */
  function latestFilters(): Filters {
    settleRequests();
    return requested.current.queue.at(-1)?.filters ?? filters;
  }

  function setFilters(next: Filters) {
    settleRequests();
    requested.current.queue.push({ key: serializeInboxFilters(next), filters: next });
    try {
      saveInboxFilters(next);
    } catch {
      // ignore private-mode failures; URL remains canonical
    }
    replaceInboxUrl(`/${serializeInboxFilters(next)}`);
  }

  /** The quiet digest list takes over the main column until a real filter is picked. */
  const [quietView, setQuietView] = React.useState(false);

  // The sidebar lists own their selection gestures and hand back the
  // complete next set; an empty list means "all". Each one merges into the
  // newest requested filter, so a quick type click then repo click keeps
  // both, and a toggle that undoes a pending one is still written.
  // Activating the shown row in the Quiet view reports the same set: that
  // leaves Quiet, but with nothing new to say the URL is not written.
  function setTypeSelection(types: string[]) {
    setQuietView(false);
    const base = latestFilters();
    if (selectionKey(types) === selectionKey(base.types)) return;
    setFilters({ ...base, types });
  }

  function setRepoSelection(repos: string[]) {
    setQuietView(false);
    const base = latestFilters();
    if (selectionKey(repos) === selectionKey(base.repos)) return;
    setFilters({ ...base, repos });
  }

  function showQuietDigests() {
    setQuietView(true);
  }

  function toggle(id: string) {
    setSelected((prev) => nextSelection(items, prev, id));
  }

  function toggleAll() {
    setSelected((prev) => toggleAllSelection(items, prev));
  }

  function toggleResolvedCategory(category: ResolvedCategory) {
    setActiveCategories((prev) => ({ ...prev, [category]: !prev[category] }));
  }

  function toggleExcludeResolved(id: string) {
    setExcludedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function handleSweep(opts?: {
    confirmed?: boolean;
    captured?: {
      categories: ResolvedCategory[];
      excludeIds: string[];
      excludedByCategory: Record<ResolvedCategory, number>;
      repos: string[];
      types: string[];
      ages: Filters["ages"];
    };
  }) {
    if (!opts?.confirmed && notifQuery.isPlaceholderData) return;
    const categories =
      opts?.captured?.categories ??
      RESOLVED_CATEGORIES.map((c) => c.value).filter((c) => activeCategories[c]);
    const excludeIds = opts?.captured?.excludeIds ?? [...excludedIds];
    const excludedByCategory =
      opts?.captured?.excludedByCategory ??
      countExcludedByCategory(resolvedItems, excludedIds);
    const repos = opts?.captured?.repos ?? filters.repos;
    const types = opts?.captured?.types ?? filters.types;
    const ages = opts?.captured?.ages ?? filters.ages;
    if (categories.length === 0 || (!opts?.captured && clearCount <= 0)) return;
    if (!opts?.confirmed && clearCount > BULK_CONFIRM_THRESHOLD) {
      const parts = RESOLVED_CATEGORIES.flatMap((c) => {
        if (!activeCategories[c.value]) return [];
        const net = Math.max(0, resolvedSummary[c.value] - excludedByCategory[c.value]);
        return net > 0 ? [`${net} ${c.label.toLowerCase()}`] : [];
      });
      setConfirmSweep({
        count: clearCount,
        categories,
        excludeIds,
        excludedByCategory,
        repos,
        types,
        ages,
        breakdown: parts.join(", "),
      });
      return;
    }
    setNotice(null);
    if (drawerItem && !excludeIds.includes(drawerItem.id)) {
      const cat = resolvedCategoryOf(drawerItem);
      if (cat && categories.includes(cat)) {
        setDrawerItem(null);
      }
    }
    try {
      const body = await sweepMutation.mutateAsync({
        categories,
        repos,
        types,
        ages,
        excludeIds,
        excludedByCategory,
      });
      const updated = typeof body?.updated === "number" ? body.updated : 0;
      const ids = Array.isArray(body?.ids) ? body.ids : [];
      setInspectOpen(false);
      setExcludedIds(new Set());
      if (updated > 0 && ids.length > 0) {
        const windowMs = Math.max(1000, body?.undoWindowMs ?? 10_000);
        setSweepUndo({
          ids,
          count: updated,
          expiresAt: Date.now() + windowMs,
          secondsLeft: Math.max(1, Math.ceil(windowMs / 1000)),
        });
      } else {
        setSweepUndo(null);
      }
    } catch {
      say("Clearing resolved items failed. Restored previous state.");
    }
  }

  async function handleUndoSweep() {
    const current = sweepUndo;
    if (!current || current.ids.length === 0 || undoBulkMutation.isPending) return;
    setNotice(null);
    try {
      const body = await undoBulkMutation.mutateAsync({ ids: current.ids });
      setSweepUndo(null);
      await client
        .refetchQueries({ queryKey: ["notifications"] }, { cancelRefetch: false })
        .catch(() => null);
      const restored = typeof body?.updated === "number" ? body.updated : current.count;
      if (restored > 0) {
        say(
          `Restored ${restored} resolved ${restored === 1 ? "item" : "items"}.`,
          "info"
        );
      }
    } catch {
      say("Undo failed. Restore from the Done view if needed.");
    }
  }

  function stepRepo(delta: 1 | -1) {
    const current = filters.repos.length === 1 ? filters.repos[0]! : null;
    const target = nextRepoToReview(repoFacets, current, delta, {
      preferActionable: trayActive,
    });
    if (!target) return;
    setQuietView(false);
    setSelected(new Set());
    setFocusIdx(null);
    setFilters({ ...latestFilters(), repos: [target] });
  }

  function openDrawer(item: InboxItem) {
    const idx = items.findIndex((i) => i.id === item.id);
    if (idx >= 0) setFocusIdx(idx);
    setDrawerItem(item);
  }

  async function menuAction(item: InboxItem, action: ItemMenuAction) {
    if (action === "drawer") {
      openDrawer(item);
      return;
    }
    if (action === "copy") {
      const ok = await copyText(item.sourceUrl);
      say(
        ok ? "Link copied to clipboard." : "Copy failed in this browser.",
        ok ? "info" : "error"
      );
      return;
    }
    if (action === "open") {
      saveLastOpened(item.id);
      window.open(item.sourceUrl, "_blank", "noopener");
      return;
    }
    if (action === "sync") {
      await syncOne(item.id);
      return;
    }
    if (action === "select-repo") {
      setFilters({
        ...filters,
        repos: toggleInList(filters.repos, item.repositoryId),
      });
      return;
    }
    void apply(action, [item.id]);
  }

  function drawerAction(item: InboxItem, action: ItemMenuAction) {
    // Done closes the drawer right away. Unsubscribe waits for the
    // confirm dialog: cancel must leave the drawer exactly as it was,
    // and apply() closes it on the confirmed path.
    if (action === "done") setDrawerItem(null);
    menuAction(item, action);
  }

  async function syncOne(id: string) {
    setNotice(null);
    try {
      const result = await syncThread(id);
      if (result.gone === true) {
        // Confirmed server truth, safe to drop from the shared cache and
        // the snapshot. The snapshot follows cache updates on the next
        // render, but a pending triage intent would freeze it with the gone
        // row still in it, so drop the row here too.
        removeGoneThread(client, id);
        setViewSnapshot((prev) =>
          prev && prev.key === viewKey
            ? { key: prev.key, base: prev.base.filter((i) => i.id !== id) }
            : prev
        );
        setDrawerItem((prev) => (prev?.id === id ? null : prev));
        say("Thread is gone on GitHub; marked done.", "info");
      }
    } catch {
      say("Sync failed for this item.");
    }
  }

  async function apply(action: BulkAction, ids?: string[], opts?: { confirmed?: boolean }) {
    const targets = ids ?? [...selected];
    if (targets.length === 0) return;
    if (action === "unsubscribe" && !opts?.confirmed) {
      setConfirmUnsub(targets);
      return;
    }
    if (action === "done" && !opts?.confirmed && targets.length > BULK_CONFIRM_THRESHOLD) {
      setConfirmBulk({ action, ids: targets });
      return;
    }
    setNotice(null);
    const targetSet = new Set(targets);
    if (drawerItem && targetSet.has(drawerItem.id) && (action === "done" || action === "unsubscribe")) {
      setDrawerItem(null);
    }
    // The displayed list folds this intent over the trusted snapshot until
    // the mutation confirms or fails. Rollback lives in the mutation cache.
    const intent: PendingIntent = { action, ids: targets, state: filters.states, viewKey };
    pendingRef.current = [...pendingRef.current, intent];
    setSelected(new Set());
    try {
      const body = await bulkMutation.mutateAsync({ action, ids: targets });
      // The server committed locally and pushes to GitHub in the
      // background. Routine triage stays quiet; a large batch is
      // summarized, and a push that fails later shows the queued banner.
      const notice = describeBulkResult(action, {
        updated: typeof body?.updated === "number" ? body.updated : targets.length,
        queued: typeof body?.queued === "number" ? body.queued : 0,
        remote: typeof body?.remote === "string" ? body.remote : null,
      });
      if (notice) say(notice, "info");
    } catch {
      say("Action failed. Restored previous state.");
    } finally {
      releaseIntentsAfterRefetch([intent]);
    }
  }

  async function snoozeRepo(id: string, snoozedUntil: number | null) {
    setNotice(null);
    try {
      await updateRepo.mutateAsync({ id, patch: { snoozedUntil } });
      await notifQuery.refetch();
    } catch {
      say("Snooze failed. Previous setting restored.");
    }
  }

  async function dismissWoke(id: string) {
    setNotice(null);
    try {
      await updateRepo.mutateAsync({ id, patch: { dismissWoke: true } });
      await notifQuery.refetch();
    } catch {
      say("Dismiss Woke failed. Previous state restored.");
    }
  }

  /**
   * Sets a repo rhythm from any repo menu. The server recomputes
   * nextDueAt/lastPromotedAt and the inbox placement, so the refetch
   * moves items between the main flow and Quiet until due immediately.
   */
  async function setRhythm(id: string, rhythm: string) {
    setNotice(null);
    try {
      await updateRepo.mutateAsync({ id, patch: { rhythm } });
      await notifQuery.refetch();
    } catch {
      setNotice("Rhythm update failed. Previous setting restored.");
    }
  }

  /** Promotes one repo to the immediate rhythm so its quiet items surface now. */
  async function promoteRepo(id: string) {
    setNotice(null);
    try {
      await updateRepo.mutateAsync({ id, patch: { rhythm: "immediate" } });
      await notifQuery.refetch();
    } catch {
      say("Promotion failed. Previous setting restored.");
    }
  }

  /**
   * Bulk fan-out for the sidebar multi-selection: one existing
   * per-repository mutation per id, in parallel.
   */
  /**
   * Applies one patch to several repositories at the same time. Each
   * failure rolls back only its own repository; the inbox and the
   * repository list are refreshed once when every update has settled.
   */
  async function updateReposTogether(
    ids: string[],
    patch: { snoozedUntil?: number | null; rhythm?: string; dismissWoke?: boolean }
  ): Promise<{ succeeded: string[]; failed: string[] }> {
    const results = await Promise.allSettled(
      ids.map((id) => updateRepo.mutateAsync({ id, patch, deferRefresh: true }))
    );
    const succeeded = ids.filter((_, i) => results[i]?.status === "fulfilled");
    const failed = ids.filter((_, i) => results[i]?.status === "rejected");
    void client.invalidateQueries({ queryKey: queryKeys.repositories() });
    // Confirm the settled state from the server. A failed refresh leaves
    // the settled optimistic values in place and surfaces through the
    // shared refresh-failed notice.
    if (succeeded.length > 0) await notifQuery.refetch().catch(() => null);
    return { succeeded, failed };
  }

  async function bulkSnooze(ids: string[], snoozedUntil: number | null) {
    const fresh = ids.filter((id) => !pendingRepos.has(id));
    if (fresh.length === 0) return;
    const verb = snoozedUntil === null ? "unsnoozed" : "snoozed";
    setNotice(null);
    setPendingRepos((prev) => new Set([...prev, ...fresh]));
    const { succeeded, failed } = await updateReposTogether(fresh, { snoozedUntil });
    try {
      if (succeeded.length > 0) {
        const okNotice =
          succeeded.length === 1
            ? `Repository ${verb}.`
            : `${succeeded.length} repositories ${verb}.`;
        say(
          failed.length === 0
            ? okNotice
            : `${okNotice} Failed for ${failed
                .map((id) => repoFacets.find((r) => r.id === id)?.fullName ?? id)
                .join(", ")}; those repos were restored.`,
          failed.length === 0 ? "info" : "error"
        );
      } else {
        say("Snooze failed. Previous setting restored.");
      }
    } finally {
      setPendingRepos((prev) => {
        const next = new Set(prev);
        for (const id of fresh) next.delete(id);
        return next;
      });
    }
  }

  async function bulkDismissWoke(ids: string[]) {
    const fresh = ids.filter((id) => !pendingRepos.has(id));
    if (fresh.length === 0) return;
    setNotice(null);
    setPendingRepos((prev) => new Set([...prev, ...fresh]));
    const { succeeded, failed } = await updateReposTogether(fresh, { dismissWoke: true });
    try {
      if (succeeded.length > 0) {
        const okNotice =
          succeeded.length === 1
            ? "Woke indicator dismissed."
            : `Woke indicator dismissed for ${succeeded.length} repositories.`;
        say(
          failed.length === 0
            ? okNotice
            : `${okNotice} Failed for ${failed
                .map((id) => repoFacets.find((r) => r.id === id)?.fullName ?? id)
                .join(", ")}.`,
          failed.length === 0 ? "info" : "error"
        );
      } else {
        say("Dismiss Woke failed. Previous state restored.");
      }
    } finally {
      setPendingRepos((prev) => {
        const next = new Set(prev);
        for (const id of fresh) next.delete(id);
        return next;
      });
    }
  }

  async function bulkRhythm(ids: string[], rhythm: string) {
    const fresh = ids.filter((id) => !pendingRepos.has(id));
    if (fresh.length === 0) return;
    setNotice(null);
    setPendingRepos((prev) => new Set([...prev, ...fresh]));
    const { succeeded, failed } = await updateReposTogether(fresh, { rhythm });
    try {
      if (succeeded.length > 0) {
        const okNotice =
          succeeded.length === 1
            ? "Digest rhythm updated."
            : `${succeeded.length} repositories switched to the same rhythm.`;
        say(
          failed.length === 0
            ? okNotice
            : `${okNotice} Failed for ${failed
                .map((id) => repoFacets.find((r) => r.id === id)?.fullName ?? id)
                .join(", ")}; those repos were restored.`,
          failed.length === 0 ? "info" : "error"
        );
      } else {
        say("Rhythm update failed. Previous setting restored.");
      }
    } finally {
      setPendingRepos((prev) => {
        const next = new Set(prev);
        for (const id of fresh) next.delete(id);
        return next;
      });
    }
  }

  async function bulkDone(ids: string[]) {
    await markRepoDone(ids);
  }

  async function bulkRead(ids: string[]) {
    await markRepoRead(ids);
  }

  function repoDisplayName(id: string): string {
    return (
      repoFacets.find((r) => r.id === id)?.fullName ??
      collapsed.find((g) => g.repositoryId === id)?.repositoryName ??
      id
    );
  }

  /** Forces a fresh GitHub sync for one repository without touching other repos. */
  async function forceSyncRepo(id: string) {
    if (pendingRepos.has(id) || syncingRepoIds.has(id)) return;
    setNotice(null);
    const repoName = repoDisplayName(id);
    try {
      const result = await syncRepo(id);
      if (!result) return;
      if (result.fresh === false) {
        if (result.unreachable || result.reason === "not_found") {
          say(`${repoName} is no longer reachable on GitHub.`);
        } else {
          say(syncErrorMessage(result.reason));
        }
        return;
      }
      await client
        .refetchQueries({ queryKey: notifKey, exact: true }, { cancelRefetch: false })
        .catch(() => null);
      const markedDone = typeof result.markedDone === "number" ? result.markedDone : 0;
      say(
        markedDone > 0
          ? `Synced ${repoName} (${markedDone} marked done).`
          : `Synced ${repoName}.`,
        "info"
      );
    } catch {
      say(`Force sync failed for ${repoName}.`);
    }
  }

  /** Forces a fresh GitHub sync for several selected repositories with bounded concurrency. */
  async function bulkForceSync(ids: string[]) {
    const fresh = ids.filter((id) => !pendingRepos.has(id) && !syncingRepoIds.has(id));
    if (fresh.length === 0) return;
    if (fresh.length === 1) {
      await forceSyncRepo(fresh[0]!);
      return;
    }
    setNotice(null);
    const outcomes: Array<
      | { status: "fulfilled"; value: RepoSyncResponse | null }
      | { status: "rejected" }
      | undefined
    > = new Array(fresh.length);
    let next = 0;
    let stopReason: "auth" | "rate_limited" | null = null;
    async function worker() {
      while (!stopReason && next < fresh.length) {
        const idx = next++;
        const id = fresh[idx]!;
        try {
          const value = await syncRepo(id, { deferRefresh: true });
          outcomes[idx] = { status: "fulfilled", value };
          if (
            value &&
            value.fresh === false &&
            (value.reason === "auth" || value.reason === "rate_limited")
          ) {
            stopReason = value.reason;
          }
        } catch {
          outcomes[idx] = { status: "rejected" };
        }
      }
    }
    const workerCount = Math.min(BULK_FORCE_SYNC_CONCURRENCY, fresh.length);
    await Promise.all(Array.from({ length: workerCount }, worker));
    const succeeded: { id: string; markedDone: number }[] = [];
    const failed: { id: string; reason?: unknown; unreachable?: boolean }[] = [];
    let anyAuthError = stopReason === "auth";
    for (let i = 0; i < fresh.length; i += 1) {
      const id = fresh[i]!;
      const outcome = outcomes[i];
      if (!outcome) continue;
      if (outcome.status === "fulfilled" && outcome.value && outcome.value.fresh !== false) {
        const markedDone =
          typeof outcome.value.markedDone === "number" ? outcome.value.markedDone : 0;
        succeeded.push({ id, markedDone });
      } else if (outcome.status === "fulfilled" && outcome.value) {
        if (outcome.value.reason === "auth") anyAuthError = true;
        failed.push({
          id,
          reason: outcome.value.reason,
          unreachable: outcome.value.unreachable,
        });
      } else {
        failed.push({ id });
      }
    }
    void client.invalidateQueries({ queryKey: ["notifications"] });
    void client.invalidateQueries({ queryKey: queryKeys.repositories() });
    void client.invalidateQueries({ queryKey: ["thread"] });
    if (succeeded.length > 0) {
      void client.invalidateQueries({ queryKey: queryKeys.rateLimits() });
      await client
        .refetchQueries({ queryKey: notifKey, exact: true }, { cancelRefetch: false })
        .catch(() => null);
    }
    if (anyAuthError) {
      void client.invalidateQueries({ queryKey: queryKeys.connection() });
      void client.invalidateQueries({ queryKey: queryKeys.settings() });
    }
    if (succeeded.length > 0) {
      const totalMarkedDone = succeeded.reduce((n, item) => n + item.markedDone, 0);
      const okNotice =
        succeeded.length === 1
          ? totalMarkedDone > 0
            ? `Synced ${repoDisplayName(succeeded[0]!.id)} (${totalMarkedDone} marked done).`
            : `Synced ${repoDisplayName(succeeded[0]!.id)}.`
          : totalMarkedDone > 0
            ? `Synced ${succeeded.length} repositories (${totalMarkedDone} marked done).`
            : `Synced ${succeeded.length} repositories.`;
      if (stopReason) {
        say(`${okNotice} ${syncErrorMessage(stopReason)}`, "error");
        return;
      }
      say(
        failed.length === 0
          ? okNotice
          : `${okNotice} Failed for ${failed.map((f) => repoDisplayName(f.id)).join(", ")}.`,
        failed.length === 0 ? "info" : "error"
      );
      return;
    }
    if (stopReason) {
      say(syncErrorMessage(stopReason));
      return;
    }
    const reasons = new Set(failed.map((f) => f.reason).filter(Boolean));
    if (reasons.size === 1) {
      const only = [...reasons][0];
      if (only === "auth" || only === "rate_limited" || only === "network") {
        say(syncErrorMessage(only));
        return;
      }
    }
    say("Force sync failed for selected repositories.");
  }

  function handleBulkCopied(ids: string[], ok: boolean) {
    say(
      ok
        ? ids.length === 1
          ? "Repo link copied to clipboard."
          : `${ids.length} repo links copied to clipboard.`
        : "Copy failed in this browser.",
      ok ? "info" : "error"
    );
  }

  /** Marks every matching pending item of one or more repos done, with rollback on failure. */
  async function markRepoDone(
    repositoryIds: string | string[],
    opts?: {
      confirmed?: boolean;
      scope?: { states: Filters["states"]; types: Filters["types"]; ages: Filters["ages"] };
    }
  ) {
    // Placeholder facets belong to the previous filter while a filter change is
    // loading; block unconfirmed repo actions until the active filter's facets arrive.
    if (!opts?.confirmed && notifQuery.isPlaceholderData) return;
    const requested = Array.isArray(repositoryIds) ? repositoryIds : [repositoryIds];
    // Only repos with pending items under the active filters act. Zero-count
    // members are neither confirmed, busied, nor sent. Confirmed actions
    // already validated their repo list against the captured confirmation
    // scope, so they bypass live-facet eligibility checks.
    const pendingOf = (id: string) => {
      const facet = repoFacets.find((r) => r.id === id);
      const quietGroup = collapsed.find((g) => g.repositoryId === id);
      return (
        facet?.pending ??
        (((facet?.main ?? 0) + (facet?.quiet ?? 0)) || quietGroup?.pendingCount || 0)
      );
    };
    const ids = opts?.confirmed
      ? requested
      : requested.filter((id) => pendingOf(id) > 0);
    const first = requested[0] ?? "";
    const requestedName =
      requested.length === 1
        ? (repoFacets.find((r) => r.id === first)?.fullName ??
          collapsed.find((g) => g.repositoryId === first)?.repositoryName ??
          first)
        : `${requested.length} repositories`;
    if (ids.length === 0) {
      say(`No pending items for ${requestedName}.`, "info");
      return;
    }
    if (ids.some((id) => pendingRepos.has(id))) return;
    // Filters captured when the batch begins; completion navigation must
    // not clobber a filter change the user made while it ran.
    const startFilters = filters;
    const scope = opts?.scope ?? {
      states: startFilters.states,
      types: startFilters.types,
      ages: startFilters.ages,
    };
    if (!opts?.confirmed) {
      // Totals use the filter-scoped pending count so the dialog and mutation
      // match what the active filters select.
      let total = 0;
      let main = 0;
      for (const id of ids) total += pendingOf(id);
      for (const id of ids) main += repoFacets.find((r) => r.id === id)?.main ?? 0;
      // In the unread view, facet main + quiet matches the filter-scoped
      // pending total even when type or age filters are active. The all view
      // folds already-done rows into facet main, so only the unread view
      // shares the total's scope.
      const splitExact = isUnreadOnly(filters);
      const quiet = splitExact ? Math.max(0, total - main) : 0;
      if (total > BULK_CONFIRM_THRESHOLD) {
        setConfirmDone({ repositoryIds: ids, total, main, quiet, scope });
        return;
      }
    }
    setNotice(null);
    setPendingRepos((prev) => new Set([...prev, ...ids]));
    const repoName =
      ids.length === 1
        ? (repoFacets.find((r) => r.id === ids[0])?.fullName ??
          collapsed.find((g) => g.repositoryId === ids[0])?.repositoryName ??
          ids[0])
        : `${ids.length} repositories`;
    const prevDrawer = drawerItem;
    const startDrawerGen = drawerOpenGenRef.current;
    const scopeMatchesLive = sameRepoBulkScope(scope, startFilters);
    const deferOptimistic =
      hasRepoBulkAgeScope(scope) && (!scopeMatchesLive || Boolean(opts?.confirmed));
    const scopeNow = notifQuery.data?.now ?? Date.now();
    const targets = deferOptimistic
      ? []
      : items.filter(
          (i) =>
            ids.includes(i.repositoryId) &&
            (scopeMatchesLive || matchesRepoDoneScope(i, scope, scopeNow))
        );
    if (
      !deferOptimistic &&
      prevDrawer != null &&
      (scopeMatchesLive
        ? ids.includes(prevDrawer.repositoryId)
        : targets.some((t) => t.id === prevDrawer.id))
    ) {
      setDrawerItem(null);
    }
    const intents: PendingIntent[] = deferOptimistic
      ? []
      : scopeMatchesLive
        ? ids.map((repositoryId) => ({
            action: "done",
            ids: targets.filter((t) => t.repositoryId === repositoryId).map((t) => t.id),
            state: filters.states,
            repositoryId,
            viewKey,
          }))
        : targets.length > 0
          ? [
              {
                action: "done",
                ids: targets.map((t) => t.id),
                state: filters.states,
                viewKey,
              },
            ]
          : [];
    pendingRef.current = [...pendingRef.current, ...intents];
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set(prev);
      for (const t of targets) next.delete(t.id);
      return next;
    });
    // One request covers every repository and commits in one transaction,
    // so the batch succeeds or fails as a whole.
    let body: BulkMutationBody | null = null;
    try {
      body = await markRepoDoneMutation.mutateAsync({
        repositoryIds: ids,
        scope,
        confirmed: opts?.confirmed,
      });
    } catch {
      body = null;
    }
    const succeeded = body ? ids : [];
    const failed = body ? [] : ids;
    try {
      if (!body) {
        say("Mark all as done failed. Restored previous state.");
      } else {
        const updated = typeof body.updated === "number" ? body.updated : 0;
        if (updated === 0) {
          say(`No pending items for ${repoName}.`, "info");
        } else {
          // A narrower saved scope or a deferred change leaves the quiet
          // groups to the confirming refetch, so they are not counted here.
          const hiddenPending =
            scopeMatchesLive && !deferOptimistic
              ? collapsed
                  .filter((g) => ids.includes(g.repositoryId))
                  .reduce((n, g) => n + g.pendingCount, 0)
              : 0;
          const notice = describeRepoDoneResult(repoName, {
            updated,
            // A deferred change hid no rows yet, so it has no visible and
            // quiet split to report.
            visible: deferOptimistic ? updated : targets.length,
            hiddenPending,
          });
          if (notice) say(notice, "info");
        }
      }
      // The sidebar hides zero-item repos unless they are active
      // filters. When every active repo was just emptied, clear to all so
      // the emptied rows disappear immediately instead of lingering until
      // the next click; when only some were emptied, drop those from the
      // filter. Only the unread-only view hides the repo: the both-states
      // view keeps its done rows, and the done-only view disables this
      // action. Navigation follows only a batch that succeeded, and never
      // a filter the user changed while it ran. Every filter field counts.
      const liveFilters = filtersRef.current;
      const filtersUnchanged = filtersEqual(liveFilters, startFilters);
      if (isUnreadOnly(liveFilters) && filtersUnchanged && scopeMatchesLive && !deferOptimistic) {
        const activeSet = new Set(liveFilters.repos);
        const emptiedActive = succeeded.filter((id) => activeSet.has(id));
        if (activeSet.size > 0 && emptiedActive.length > 0) {
          if (liveFilters.repos.length === 1) {
            const nextRepo = nextRepoAfterMarkDone(
              repoFacets,
              liveFilters.repos[0] as string,
              succeeded
            );
            if (nextRepo !== null) {
              setFocusIdx(null);
              setFilters({
                ...liveFilters,
                repos: nextRepo === "all" ? [] : [nextRepo],
              });
            }
          } else if (emptiedActive.length >= activeSet.size) {
            setFocusIdx(null);
            setFilters({ ...liveFilters, repos: [] });
          } else {
            const nextRepos = liveFilters.repos.filter((id) => !succeeded.includes(id));
            setFocusIdx(null);
            setFilters({ ...liveFilters, repos: nextRepos });
          }
        } else if (activeSet.size === 0) {
          // No repo filter: nothing to navigate.
        }
      }
    } finally {
      // Restore the saved drawer only when it belongs to a failed repo,
      // the user has not opened another drawer since, and no drawer choice
      // was made while the batch ran (an open-then-close still counts as a
      // choice: the user deliberately dismissed the drawer).
      const newerDrawer = drawerItemRef.current;
      if (
        prevDrawer != null &&
        failed.includes(prevDrawer.repositoryId) &&
        (newerDrawer == null || newerDrawer.id === prevDrawer.id) &&
        drawerOpenGenRef.current === startDrawerGen
      ) {
        setDrawerItem(prevDrawer);
      }
      setPendingRepos((prev) => {
        const next = new Set(prev);
        for (const id of ids) next.delete(id);
        return next;
      });
      releaseIntentsAfterRefetch(intents);
    }
  }

  // Per-repo pending (busyRepoIds) replaced the global busy flag here, so
  // these flags carry view-wide disables (done-only and placeholder facets
  // during a filter transition). OR them with the per-repo flag in consumers:
  // a plain ?? would let a present but empty pending set swallow them.
  const markAllDoneBusy = isDoneOnly(filters) || notifQuery.isPlaceholderData;
  const markAllReadBusy = notifQuery.isPlaceholderData;

  /** Marks every matching unread item of one or more repos read, with rollback on failure. */
  async function markRepoRead(repositoryIds: string | string[]) {
    if (notifQuery.isPlaceholderData) return;
    const requested = Array.isArray(repositoryIds) ? repositoryIds : [repositoryIds];
    // Only repos with unread items under the active filters act; zero-count
    // members are neither busied nor sent.
    const readableOf = (id: string) => {
      const facet = repoFacets.find((r) => r.id === id);
      if (facet) return facet.unread ?? facet.main + facet.quiet;
      const quietGroup = collapsed.find((g) => g.repositoryId === id);
      return quietGroup ? (quietGroup.unreadCount ?? quietGroup.pendingCount) : 0;
    };
    const ids = requested.filter((id) => readableOf(id) > 0);
    const first = requested[0] ?? "";
    const requestedName =
      requested.length === 1
        ? (repoFacets.find((r) => r.id === first)?.fullName ??
          collapsed.find((g) => g.repositoryId === first)?.repositoryName ??
          first)
        : `${requested.length} repositories`;
    if (ids.length === 0) {
      say(`All items for ${requestedName} are already read.`, "info");
      return;
    }
    if (ids.some((id) => pendingRepos.has(id))) return;
    setNotice(null);
    setPendingRepos((prev) => new Set([...prev, ...ids]));
    const repoName =
      ids.length === 1
        ? (repoFacets.find((r) => r.id === ids[0])?.fullName ??
          collapsed.find((g) => g.repositoryId === ids[0])?.repositoryName ??
          ids[0])
        : `${ids.length} repositories`;
    const targets = items.filter((i) => ids.includes(i.repositoryId));
    const intents: PendingIntent[] = ids.map((repositoryId) => ({
      action: "read",
      ids: targets.filter((t) => t.repositoryId === repositoryId).map((t) => t.id),
      state: filters.states,
      repositoryId,
      viewKey,
    }));
    pendingRef.current = [...pendingRef.current, ...intents];
    // One request covers every repository and commits in one transaction,
    // so the batch succeeds or fails as a whole.
    let body: BulkMutationBody | null = null;
    try {
      body = await markRepoReadMutation.mutateAsync({
        repositoryIds: ids,
        scope: { states: filters.states, types: filters.types, ages: filters.ages },
      });
    } catch {
      body = null;
    }
    try {
      if (!body) {
        say("Mark all as read failed. Restored previous state.");
      } else {
        const updated = typeof body.updated === "number" ? body.updated : 0;
        if (updated === 0) {
          say(`All items for ${repoName} are already read.`, "info");
        } else {
          const notice = describeRepoActionResult("read", {
            updated,
            visible: targets.filter((t) => t.isRead === 0).length,
          });
          if (notice) say(notice, "info");
        }
      }
    } finally {
      setPendingRepos((prev) => {
        const next = new Set(prev);
        for (const id of ids) next.delete(id);
        return next;
      });
      releaseIntentsAfterRefetch(intents);
    }
  }

  function handleRepoCopied(_id: string, ok: boolean) {
    say(
      ok ? "Repo link copied to clipboard." : "Copy failed in this browser.",
      ok ? "info" : "error"
    );
  }

  function moveFocus(delta: number) {
    const next = nextFocusIndex(items.length, focusIdx, delta);
    if (next === null) return;
    loadMoreNear(next);
    setFocusIdx(next);
    requestAnimationFrame(() => listHandle.current?.revealRow(next, { focus: true }));
  }

  function stepDrawer(delta: number) {
    if (items.length === 0) return;
    const currentIdx = drawerItem
      ? items.findIndex((i) => i.id === drawerItem.id)
      : (focusIdx ?? -1);
    const baseIdx = currentIdx >= 0 ? currentIdx : delta > 0 ? -1 : items.length;
    const next = Math.min(items.length - 1, Math.max(0, baseIdx + delta));
    loadMoreNear(next);
    setFocusIdx(next);
    const nextItem = items[next];
    if (nextItem) {
      setDrawerItem(nextItem);
      saveLastOpened(nextItem.id);
    }
    requestAnimationFrame(() => listHandle.current?.revealRow(next));
  }

  // Stable handlers so the memoized rows skip renders that don't touch them.
  const onRowToggle = useStableCallback(toggle);
  const onToggleAll = useStableCallback(toggleAll);
  const onRowMenuAction = useStableCallback(menuAction);
  const onRowOpen = useStableCallback(openDrawer);
  const onDismissWoke = useStableCallback(dismissWoke);

  // Stable handlers so the memoized drawer skips unrelated inbox renders.
  const closeDrawer = useStableCallback(() => setDrawerItem(null));
  const onDrawerAction = useStableCallback(drawerAction);
  const drawerPrev = useStableCallback(() => stepDrawer(-1));
  const drawerNext = useStableCallback(() => stepDrawer(1));

  const drawerIdx = drawerItem ? items.findIndex((i) => i.id === drawerItem.id) : -1;
  const drawerPositionLabel =
    drawerItem && drawerIdx >= 0 ? `${drawerIdx + 1} of ${totalCount}` : undefined;

  React.useEffect(() => {
    if (!drawerItem) return;
    const fresh =
      items.find((i) => i.id === drawerItem.id) ??
      resolvedItems.find((i) => i.id === drawerItem.id);
    if (
      fresh &&
      (fresh.isRead !== drawerItem.isRead ||
        fresh.subject !== drawerItem.subject ||
        fresh.subjectState !== drawerItem.subjectState ||
        fresh.prMerged !== drawerItem.prMerged ||
        fresh.isWoke !== drawerItem.isWoke)
    ) {
      setDrawerItem(fresh);
    }
  }, [items, resolvedItems, drawerItem]);

  const itemsRef = React.useRef(items);
  itemsRef.current = items;
  const drawerItemRef = React.useRef(drawerItem);
  drawerItemRef.current = drawerItem;
  // Live filters for in-flight bulk actions to compare against: a filter
  // change mid-batch must not be clobbered by completion navigation.
  const filtersRef = React.useRef(filters);
  filtersRef.current = filters;
  // Counts drawer opens so a bulk batch can tell whether the user chose a
  // drawer while it ran. Closes do not count: the batch itself closes the
  // drawer at the start, and only a newer *choice* must block the restore.
  const drawerOpenGenRef = React.useRef(0);
  React.useEffect(() => {
    if (drawerItem != null) drawerOpenGenRef.current += 1;
  }, [drawerItem]);

  // Typed global UI actions from the palette or keyboard shortcuts elsewhere.
  // Sync requests are consumed globally by `useSyncFlow` / `GlobalSyncStatus`
  // so they run from any route without dropping or replaying on remount.
  const openThreadReq = useUIStore((s) => s.openThread);
  const scrollTopReq = useUIStore((s) => s.scrollTopRequest);
  // Palette-to-sidebar handoff: Cmd+K "Filter repository list to X" lands here.
  const repoListFilter = useUIStore((s) => s.repoListFilter);
  const setRepoListFilter = useUIStore((s) => s.setRepoListFilter);
  const seenScrollTop = React.useRef(scrollTopReq);

  React.useEffect(() => {
    if (!openThreadReq) return;
    useUIStore.getState().consumeOpenThread();
    const found = itemsRef.current.find((i) => i.id === openThreadReq.id);
    // Absent from the current filter view (different state, type, age, or
    // digest bucket): fall back to the palette's own snapshot so Enter
    // always opens what it promised instead of silently doing nothing.
    const item = found ?? (openThreadReq.item?.id === openThreadReq.id ? openThreadReq.item : undefined);
    if (!item) return;
    const idx = itemsRef.current.findIndex((i) => i.id === openThreadReq.id);
    if (idx >= 0) setFocusIdx(idx);
    setDrawerItem(item);
  }, [openThreadReq]);

  React.useEffect(() => {
    if (scrollTopReq === seenScrollTop.current) return;
    seenScrollTop.current = scrollTopReq;
    setSelected(new Set());
    window.scrollTo({ top: 0, behavior: "auto" });
  }, [scrollTopReq]);

  React.useEffect(() => {
    // Shift for the full-sync click is tracked by SyncStatusControls, so
    // pressing it does not re-render the inbox.
    function onModifierDown(e: KeyboardEvent) {
      if (isAltHintKey(e)) {
        setShowHints(true);
        e.preventDefault();
      }
    }
    function onModifierUp(e: KeyboardEvent) {
      if (isAltHintKey(e) || !e.altKey) setShowHints(false);
    }
    function onBlur() {
      setShowHints(false);
    }
    window.addEventListener("keydown", onModifierDown);
    window.addEventListener("keyup", onModifierUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onModifierDown);
      window.removeEventListener("keyup", onModifierUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  // The keyboard handler reads the current items and the current selection,
  // so it has to see the latest state on every keystroke. The ref keeps it
  // current without removing and re-adding the listener on every render.
  const keyHandlerRef = React.useRef<(e: KeyboardEvent) => void>(() => {});

  function confirmPendingDone(target: NonNullable<typeof confirmDone>) {
    setConfirmDone(null);
    void markRepoDone(target.repositoryIds, {
      confirmed: true,
      scope: target.scope,
    });
  }

  function confirmPendingBulk(target: NonNullable<typeof confirmBulk>) {
    setConfirmBulk(null);
    void apply(target.action, target.ids, { confirmed: true });
  }

  function confirmPendingSweep(target: NonNullable<typeof confirmSweep>) {
    setConfirmSweep(null);
    void handleSweep({
      confirmed: true,
      captured: {
        categories: target.categories,
        excludeIds: target.excludeIds,
        excludedByCategory: target.excludedByCategory,
        repos: target.repos,
        types: target.types,
        ages: target.ages,
      },
    });
  }

  function isConfirmDialogEnterFallback(e: KeyboardEvent): boolean {
    if (
      e.key !== "Enter" ||
      e.defaultPrevented ||
      e.repeat ||
      e.isComposing ||
      e.metaKey ||
      e.ctrlKey ||
      e.altKey ||
      e.shiftKey ||
      useUIStore.getState().paletteOpen
    ) {
      return false;
    }
    const dialog = confirmDialogRef.current;
    const target = e.target instanceof Element ? e.target : null;
    // Let any focused button inside the dialog (including Cancel) handle
    // Enter natively so Tab-to-Cancel still cancels.
    if (dialog && target && dialog.contains(target) && target.closest("button")) {
      return false;
    }
    return true;
  }

  React.useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        // The shortcuts dialog now lives in the global AppShell. When it is
        // open, leave selection and drawer alone so Escape only closes help.
        // An open context menu or filter dropdown owns its own Escape to
        // close; leave selection and drawer alone with it. Both checks are
        // O(1) flags, not DOM scans, because they run on every keystroke.
        if (useUIStore.getState().helpOpen || hasOpenOverlay()) return;
        if (confirmUnsub) {
          setConfirmUnsub(null);
          return;
        }
        if (confirmDone) {
          setConfirmDone(null);
          return;
        }
        if (confirmBulk) {
          setConfirmBulk(null);
          return;
        }
        if (confirmSweep) {
          setConfirmSweep(null);
          return;
        }
        if (drawerItem) setDrawerItem(null);
        else setSelected(new Set());
        return;
      }
      if (isEditableTarget(e.target)) return;
      // The shortcuts dialog, a context menu or a filter dropdown owns the
      // keyboard: list shortcuts stay quiet while one is open so j/k and
      // triage keys never act behind it.
      if (useUIStore.getState().helpOpen || hasOpenOverlay()) return;
      if (confirmUnsub) return;
      if (confirmDone) {
        if (isConfirmDialogEnterFallback(e)) {
          e.preventDefault();
          confirmPendingDone(confirmDone);
        }
        return;
      }
      if (confirmBulk) {
        if (isConfirmDialogEnterFallback(e)) {
          e.preventDefault();
          confirmPendingBulk(confirmBulk);
        }
        return;
      }
      if (confirmSweep) {
        if (isConfirmDialogEnterFallback(e)) {
          e.preventDefault();
          confirmPendingSweep(confirmSweep);
        }
        return;
      }
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "z" &&
        sweepUndo !== null &&
        !e.defaultPrevented &&
        !(
          e.target instanceof Element &&
          e.target.closest('aside[aria-label="Inbox filters"]')
        )
      ) {
        e.preventDefault();
        void handleUndoSweep();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const drawerOpen = drawerItem !== null;
      const activeId = drawerOpen ? drawerItem.id : focusIdx !== null ? items[focusIdx]?.id : undefined;
      if (e.key === "U" && e.shiftKey) {
        if (selected.size > 0) apply("unsubscribe");
        else if (activeId) apply("unsubscribe", [activeId]);
        return;
      }
      switch (e.key) {
        case "j":
        case "ArrowDown":
          e.preventDefault();
          if (drawerOpen) stepDrawer(1);
          else moveFocus(1);
          break;
        case "k":
        case "ArrowUp":
          e.preventDefault();
          if (drawerOpen) stepDrawer(-1);
          else moveFocus(-1);
          break;
        case "n":
          if (!drawerOpen) {
            e.preventDefault();
            stepRepo(1);
          }
          break;
        case "p":
          if (!drawerOpen) {
            e.preventDefault();
            stepRepo(-1);
          }
          break;
        case "[":
          if (drawerOpen) {
            e.preventDefault();
            stepDrawer(-1);
          }
          break;
        case "]":
          if (drawerOpen) {
            e.preventDefault();
            stepDrawer(1);
          }
          break;
        case "x":
          if (activeId) toggle(activeId);
          break;
        case "d":
          if (selected.size > 0) apply("done");
          else if (activeId) apply("done", [activeId]);
          break;
        case "w":
          if (
            !drawerOpen &&
            trayActive &&
            !quietView &&
            selected.size === 0 &&
            resolvedSummary.total > 0 &&
            clearCount > 0 &&
            !sweepBusy
          ) {
            e.preventDefault();
            void handleSweep();
          }
          break;
        case "u":
          if (selected.size > 0) apply("unread");
          else if (activeId) apply("unread", [activeId]);
          break;
        case "r":
          if (selected.size > 0) apply("read");
          else if (activeId) apply("read", [activeId]);
          break;
        case "s": {
          const targets = selected.size > 0 ? [...selected] : activeId ? [activeId] : [];
          (async () => {
            for (const id of targets) await syncOne(id);
          })();
          break;
        }
        case "o": {
          const item = drawerOpen ? drawerItem : focusIdx !== null ? items[focusIdx] : undefined;
          if (item) {
            saveLastOpened(item.id);
            window.open(item.sourceUrl, "_blank", "noopener");
          }
          break;
        }
        case "D": {
          if (!e.shiftKey) break;
          if (drawerOpen) break;
          const item = focusIdx !== null ? items[focusIdx] : undefined;
          if (item) openDrawer(item);
          break;
        }
        case "c": {
          const item = drawerOpen ? drawerItem : focusIdx !== null ? items[focusIdx] : undefined;
          if (item) void menuAction(item, "copy");
          break;
        }
        case "m": {
          // Single-key context menu for the focused row. Skipped while the
          // drawer is open: it has its own triage actions, and the row menu
          // would float above it.
          if (drawerOpen) break;
          const id = focusIdx !== null ? items[focusIdx]?.id : undefined;
          if (id) useUIStore.getState().requestMenu(id);
          break;
        }
        case "a":
          toggleAll();
          break;
        case "?":
          useUIStore.getState().openHelp();
          break;
      }
    }
    keyHandlerRef.current = onKey;
  });

  React.useEffect(() => {
    function listener(e: KeyboardEvent) {
      keyHandlerRef.current(e);
    }
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  const activeSingleRepoId = filters.repos.length === 1 ? (filters.repos[0] ?? null) : null;
  const activeSingleRepoName = activeSingleRepoId ? repoDisplayName(activeSingleRepoId) : undefined;
  const nextRepoId = nextRepoToReview(repoFacets, activeSingleRepoId, 1, {
    preferActionable: trayActive,
  });
  const nextRepoName = nextRepoId ? repoDisplayName(nextRepoId) : undefined;
  const showBulkBar = selected.size > 0;
  const showResolvedTray =
    !showBulkBar &&
    status === "ready" &&
    !quietView &&
    trayActive &&
    resolvedSummary.total > 0;
  const showListToolbar = status === "ready" && !quietView && items.length > 0;
  const showTopBar = showBulkBar || showResolvedTray || showListToolbar;

  return (
    <div className="flex w-full max-w-6xl flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold">Notifications</h1>
          <p className="text-sm text-muted-foreground">
            {isDoneOnly(filters)
              ? "Finished items. Mark anything unread to bring it back."
              : isAllStates(filters)
                ? "Every notification in one place. Digests stay collapsed until due."
                : "Triage unread notifications. Digests stay collapsed until due."}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <SyncStatusControls
            lastSyncAt={lastSyncAt}
            serverNow={syncServerNow}
            fetchedAt={fetchedAt}
            connected={conn?.connected ?? null}
            pollSecs={pollSecs}
            syncing={syncing}
            refreshing={refreshing}
            onRefresh={onHeaderRefresh}
          />
        </div>
      </div>
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
        <aside
          aria-label="Inbox filters"
          className="filter-aside relative w-full shrink-0 lg:sticky lg:top-2 lg:w-[var(--filter-w)] lg:self-start"
          style={
            {
              "--filter-w": `${sidebarWidth}px`,
              visibility: sidebarReady ? undefined : "hidden",
            } as React.CSSProperties
          }
        >
          <div
            data-sidebar-scroll
            className="subtle-scrollbar overflow-x-hidden lg:max-h-[calc(100vh-1rem)] lg:overflow-y-auto"
          >
            <FilterSidebar
              types={typeFacets}
              activeType={filters.types}
              repos={repoFacets}
              activeRepo={filters.repos}
              splitResolved={trayActive}
              onTypesChange={setTypeSelection}
              onReposChange={setRepoSelection}
              repoFilter={repoListFilter}
              onRepoFilterChange={setRepoListFilter}
              onSnooze={snoozeRepo}
              onDismissWoke={onDismissWoke}
              snoozeDisabled={updateRepo.isPending}
              onRhythm={setRhythm}
              rhythmDisabled={updateRepo.isPending}
              onMarkAllDone={markRepoDone}
              markAllDoneBusy={markAllDoneBusy}
              busyRepoIds={pendingRepos}
              onMarkAllRead={markRepoRead}
              markAllReadBusy={markAllReadBusy}
              onForceSync={forceSyncRepo}
              syncingRepoIds={syncingRepoIds}
              onCopied={handleRepoCopied}
              onBulkSnooze={bulkSnooze}
              onBulkDismissWoke={bulkDismissWoke}
              onBulkRhythm={bulkRhythm}
              onBulkDone={bulkDone}
              onBulkRead={bulkRead}
              onBulkForceSync={bulkForceSync}
              onBulkCopied={handleBulkCopied}
              quietGroups={collapsed}
              quietActive={quietView}
              onQuietView={showQuietDigests}
            />
          </div>
          <HintTooltip label="Drag to resize filters sidebar (double-click to reset)" side="right">
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize filters sidebar"
              aria-valuenow={Math.round(sidebarWidth)}
              aria-valuemin={FILTER_MIN_WIDTH}
              aria-valuemax={FILTER_MAX_WIDTH}
              tabIndex={0}
              data-resizing={resizingSidebar ? "true" : undefined}
              className="absolute inset-y-0 left-full z-10 hidden w-4 cursor-ew-resize touch-none select-none focus-visible:outline-none lg:flex lg:items-center lg:justify-center"
              onMouseEnter={() => {
                handleHoveredRef.current = true;
                setHandleVisible(true);
              }}
              onMouseLeave={() => {
                handleHoveredRef.current = false;
                if (!sidebarDragStartRef.current && !handleFocusedRef.current) {
                  setHandleVisible(false);
                }
              }}
              onFocus={() => {
                handleFocusedRef.current = true;
                setHandleVisible(true);
              }}
              onBlur={() => {
                handleFocusedRef.current = false;
                if (!sidebarDragStartRef.current && !handleHoveredRef.current) {
                  setHandleVisible(false);
                }
              }}
              onMouseDown={(e) => e.preventDefault()}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                sidebarDragStartRef.current = { clientX: e.clientX, width: sidebarWidth };
                setResizingSidebar(true);
                e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => {
                if (sidebarDragStartRef.current) resizeSidebarByDelta(e.clientX);
              }}
              onPointerUp={endSidebarResize}
              onPointerCancel={endSidebarResize}
              onDoubleClick={() => {
                setSidebarWidth(FILTER_DEFAULT_WIDTH);
                saveFilterWidth(FILTER_DEFAULT_WIDTH);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                  e.preventDefault();
                  const next = clampFilterWidth(
                    sidebarWidth + (e.key === "ArrowRight" ? 16 : -16)
                  );
                  setSidebarWidth(next);
                  saveFilterWidth(next);
                }
              }}
            >
              <span
                aria-hidden
                style={{
                  opacity: resizingSidebar || handleVisible ? 1 : 0,
                  transition: "opacity 150ms, background-color 150ms",
                }}
                className={cn(
                  "pointer-events-none h-full rounded-full",
                  resizingSidebar ? "w-[3px] bg-ring" : "w-0.5 bg-ring/75"
                )}
              />
            </div>
          </HintTooltip>
        </aside>
        <div className="flex min-w-0 flex-1 flex-col gap-4">
          <InboxFilters filters={filters} onChange={setFilters} />
          {showTopBar ? (
            <div
              className={cn(
                "flex flex-col gap-2 bg-background pb-2",
                !inspectOpen && "sticky top-2 z-10"
              )}
            >
              <BulkBar
                selectedCount={selected.size}
                busy={bulkBusy}
                showHints={showHints}
                onAction={apply}
                onClear={() => setSelected(new Set())}
              />
              {showResolvedTray ? (
                <ResolvedTray
                  summary={resolvedSummary}
                  activeCategories={activeCategories}
                  onToggleCategory={toggleResolvedCategory}
                  inspectOpen={inspectOpen}
                  onToggleInspect={() => setInspectOpen((prev) => !prev)}
                  resolvedItems={resolvedItems}
                  resolvedLoading={resolvedQuery.isFetching}
                  resolvedHasMore={resolvedQuery.hasNextPage === true}
                  onLoadMoreResolved={() => void resolvedQuery.fetchNextPage()}
                  excludedIds={excludedIds}
                  onToggleExclude={toggleExcludeResolved}
                  onOpenItem={openDrawer}
                  onSweep={() => void handleSweep()}
                  busy={sweepBusy || notifQuery.isPlaceholderData}
                  showHints={showHints}
                  showRepoName={filters.repos.length !== 1}
                />
              ) : null}
              {showListToolbar ? (
                <div className="rounded-lg bg-card shadow-sm">
                  <ListToolbar
                    items={items}
                    totalCount={totalCount}
                    heading={trayActive ? "Needs review" : undefined}
                    selected={selected}
                    showHints={showHints}
                    onToggleAll={toggleAll}
                  />
                </div>
              ) : null}
            </div>
          ) : null}
          {sweepUndo ? (
            <SweepUndoBanner
              count={sweepUndo.count}
              secondsLeft={sweepUndo.secondsLeft}
              busy={undoBulkMutation.isPending}
              onUndo={() => void handleUndoSweep()}
            />
          ) : null}
          {notice ? (
            <p
              role={noticeKind === "error" ? "alert" : "status"}
              className={
                noticeKind === "error"
                  ? "text-xs text-destructive"
                  : "text-xs text-muted-foreground"
              }
            >
              {notice}
            </p>
          ) : null}
          {queuedBanner ? (
            <div
              role="status"
              className="flex flex-wrap items-center gap-2 rounded-lg border border-input bg-card px-4 py-3 shadow-sm"
            >
              <p className="flex-1 text-sm text-muted-foreground">{queuedBanner}</p>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void refresh()}
                disabled={syncing}
              >
                Retry now
              </Button>
            </div>
          ) : null}
          {conn && !conn.connected ? (
            <div
              role="alert"
              className="flex flex-wrap items-center gap-2 rounded-lg border border-destructive/50 bg-card px-4 py-3 shadow-sm"
            >
              <p className="flex-1 text-sm">
                <span className="font-medium">GitHub disconnected.</span>{" "}
                <span className="text-muted-foreground">
                  Cached inbox below
                  {lastSyncAt !== null ? (
                    <>
                      {" · last synced "}
                      <SyncedAgo lastSyncAt={lastSyncAt} pollSecs={pollSecs} />
                    </>
                  ) : null}
                  .
                  Set GH_TOKEN or run `gh auth login` on the server, then retry.
                </span>
              </p>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void refresh()}
                disabled={syncing}
              >
                Retry
              </Button>
            </div>
          ) : null}
          {conn?.connected !== false && syncError ? (
            <div
              role="alert"
              className="flex flex-wrap items-center gap-2 rounded-lg border border-input bg-card px-4 py-3 shadow-sm"
            >
              <p className="flex-1 text-sm text-muted-foreground">
                {syncError}
                {lastSyncAt !== null ? (
                  <>
                    {" Last synced "}
                    <SyncedAgo lastSyncAt={lastSyncAt} pollSecs={pollSecs} />.
                  </>
                ) : null}
              </p>
              <PollWindowRetryButton
                lastSyncAt={lastSyncAt}
                pollSecs={pollSecs}
                syncing={syncing}
                onRetry={() => void refresh()}
              />
            </div>
          ) : null}
          {status === "loading" ? <LoadingInbox /> : null}
          {status === "error" ? <ErrorInbox onRetry={() => void notifQuery.refetch()} /> : null}
          {status === "ready" && items.length === 0 && !quietView ? (
            trayActive && resolvedSummary.total > 0 ? (
              <ResolvedOnlyEmptyState
                repoName={activeSingleRepoName}
                resolvedCount={resolvedSummary.total}
                nextRepoName={nextRepoName}
                onNextRepo={nextRepoId ? () => stepRepo(1) : undefined}
              />
            ) : showQuietNotice ? (
              <QuietEmptyState
                total={quietTotal}
                repoName={activeQuietGroup?.repositoryName}
                pendingCount={activeQuietGroup?.pendingCount}
                isSnoozed={activeQuietGroup?.isSnoozed ?? false}
                snoozeLabel={activeQuietGroup?.snoozeLabel}
                rhythm={activeQuietGroup?.rhythm}
                nextDueLabel={activeQuietGroup?.nextDueLabel}
                onUnsnooze={
                  activeQuietGroup
                    ? () => void snoozeRepo(activeQuietGroup.repositoryId, null)
                    : undefined
                }
                onPromote={
                  activeQuietGroup
                    ? () => void promoteRepo(activeQuietGroup.repositoryId)
                    : undefined
                }
                busy={updateRepo.isPending}
              />
            ) : (
              <EmptyInbox
                state={displayState(filters)}
                repoName={activeSingleRepoName}
                nextRepoName={nextRepoName}
                onNextRepo={nextRepoId ? () => stepRepo(1) : undefined}
              />
            )
          ) : null}
          {status === "ready" && !quietView && items.length > 0 ? (
        <NotificationList
          ref={listHandle}
          items={items}
          selected={selected}
          focusedId={focusIdx !== null ? items[focusIdx]?.id : undefined}
          showHints={showHints}
          syncingIds={syncingIds}
          activeRepos={filters.repos}
          onToggle={onRowToggle}
          onToggleAll={onToggleAll}
          onMenuAction={onRowMenuAction}
          onOpen={onRowOpen}
          onDismissWoke={onDismissWoke}
          onReachRow={loadMoreNear}
          hideToolbar
        />
          ) : null}
          {status === "ready" && quietView && collapsed.length > 0 ? (
            <DigestSection
              groups={collapsed}
              onSnooze={snoozeRepo}
              onDismissWoke={onDismissWoke}
              snoozeDisabled={updateRepo.isPending}
              onRhythm={setRhythm}
              rhythmDisabled={updateRepo.isPending}
              onMarkAllDone={markRepoDone}
              markAllDoneBusy={markAllDoneBusy}
              busyRepoIds={pendingRepos}
              onMarkAllRead={markRepoRead}
              markAllReadBusy={markAllReadBusy}
              onForceSync={forceSyncRepo}
              syncingRepoIds={syncingRepoIds}
              onCopied={handleRepoCopied}
            />
          ) : null}
          {status === "ready" && quietView && collapsed.length === 0 ? (
            <EmptyInbox state={displayState(filters)} />
          ) : null}
        </div>
      </div>
      {confirmUnsub ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-4">
          <div
            ref={confirmDialogRef}
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="confirm-unsub-title"
            aria-describedby="confirm-unsub-desc"
            className="w-full max-w-sm rounded-lg bg-card p-6 shadow-md"
          >
            <h2 id="confirm-unsub-title" className="font-semibold">
              Unsubscribe from {confirmUnsub.length} {confirmUnsub.length === 1 ? "thread" : "threads"}?
            </h2>
            <p id="confirm-unsub-desc" className="mt-2 text-sm text-muted-foreground">
              You will stop receiving notifications for{" "}
              {confirmUnsub.length === 1 ? "this thread" : "these threads"}. This cannot be
              undone from here.
            </p>
            <div className="mt-4 flex items-center justify-end gap-2">
              <Button type="button" variant="ghost" data-autofocus onClick={() => setConfirmUnsub(null)}>
                Cancel
              </Button>
              <Button
                type="button"
                className="focus-visible:ring-offset-2 focus-visible:ring-offset-card"
                onClick={() => {
                  const targets = confirmUnsub;
                  setConfirmUnsub(null);
                  void apply("unsubscribe", targets, { confirmed: true });
                }}
              >
                Unsubscribe
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      {confirmDone ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-4">
          <div
            ref={confirmDialogRef}
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="confirm-done-title"
            aria-describedby="confirm-done-desc"
            className="w-full max-w-sm rounded-lg bg-card p-6 shadow-md"
          >
            <h2 id="confirm-done-title" className="font-semibold">
              Mark {confirmDone.total} as done?
            </h2>
            <p id="confirm-done-desc" className="mt-2 text-sm text-muted-foreground">
              Removes {confirmDone.total} items from the inbox
              {confirmDone.quiet > 0
                ? ` (${confirmDone.main} visible + ${confirmDone.quiet} quiet)`
                : ""}
              {confirmDone.repositoryIds.length > 1
                ? ` across ${confirmDone.repositoryIds.length} repositories`
                : ""}
              {" "}and syncs to GitHub in the background. Other repos stay
              usable while it syncs. Restore from the Done view if needed.
            </p>
            <div className="mt-4 flex items-center justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setConfirmDone(null)}>
                Cancel
              </Button>
              <Button
                type="button"
                data-autofocus
                className="focus-visible:ring-offset-2 focus-visible:ring-offset-card"
                onClick={() => confirmPendingDone(confirmDone)}
              >
                Mark {confirmDone.total} done
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      {confirmBulk ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-4">
          <div
            ref={confirmDialogRef}
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="confirm-bulk-title"
            aria-describedby="confirm-bulk-desc"
            className="w-full max-w-sm rounded-lg bg-card p-6 shadow-md"
          >
            <h2 id="confirm-bulk-title" className="font-semibold">
              Mark {confirmBulk.ids.length} selected as done?
            </h2>
            <p id="confirm-bulk-desc" className="mt-2 text-sm text-muted-foreground">
              Removes {confirmBulk.ids.length} items from the inbox and syncs
              to GitHub in the background. Restore from the Done view if
              needed.
            </p>
            <div className="mt-4 flex items-center justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setConfirmBulk(null)}>
                Cancel
              </Button>
              <Button
                type="button"
                data-autofocus
                className="focus-visible:ring-offset-2 focus-visible:ring-offset-card"
                onClick={() => confirmPendingBulk(confirmBulk)}
              >
                Mark {confirmBulk.ids.length} done
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      {confirmSweep ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-4">
          <div
            ref={confirmDialogRef}
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="confirm-sweep-title"
            aria-describedby="confirm-sweep-desc"
            className="w-full max-w-sm rounded-lg bg-card p-6 shadow-md"
          >
            <h2 id="confirm-sweep-title" className="font-semibold">
              Clear {confirmSweep.count} resolved items?
            </h2>
            <p id="confirm-sweep-desc" className="mt-2 text-sm text-muted-foreground">
              Marks {confirmSweep.count} finished notifications done
              {confirmSweep.breakdown ? ` (${confirmSweep.breakdown})` : ""}.
              Undo stays available for 10 seconds before changes sync to GitHub.
            </p>
            <div className="mt-4 flex items-center justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setConfirmSweep(null)}>
                Cancel
              </Button>
              <Button
                type="button"
                data-autofocus
                className="focus-visible:ring-offset-2 focus-visible:ring-offset-card"
                onClick={() => confirmPendingSweep(confirmSweep)}
              >
                Clear {confirmSweep.count}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      {drawerItem ? (
        <ItemDrawer
          item={drawerItem}
          syncing={syncingIds.has(drawerItem.id)}
          onClose={closeDrawer}
          onAction={onDrawerAction}
          onDismissWoke={onDismissWoke}
          onPrev={drawerPrev}
          onNext={drawerNext}
          hasPrev={drawerIdx > 0}
          hasNext={drawerIdx >= 0 && drawerIdx < items.length - 1}
          positionLabel={drawerPositionLabel}
          prevId={drawerIdx > 0 ? items[drawerIdx - 1]?.id : undefined}
          nextId={drawerIdx >= 0 ? items[drawerIdx + 1]?.id : undefined}
        />
      ) : null}
    </div>
  );
}

export default function InboxPage() {
  return (
    <React.Suspense fallback={<LoadingInbox />}>
      <InboxView />
    </React.Suspense>
  );
}
