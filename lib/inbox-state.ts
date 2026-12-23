/**
 * The pure decision logic behind the inbox.
 *
 * These functions were moved out of the inbox screen so they can be checked
 * directly. Inside the component they were closures over component state,
 * which made them impossible to reach in isolation and impossible to point a
 * failure at a behaviour rather than at "the inbox page".
 */

export type BulkAction = "done" | "unsubscribe" | "read" | "unread";

export interface SelectableItem {
  id: string;
}

export interface ActionableItem {
  id: string;
  isRead?: number;
  isDone?: number;
}

/**
 * Toggles one item in the selection.
 *
 * The selection is a set, so toggling is set arithmetic and nothing more.
 */
export function nextSelection(
  items: SelectableItem[],
  selected: Set<string>,
  id: string
): Set<string> {
  const next = new Set(selected);
  if (next.has(id)) next.delete(id);
  else if (items.some((item) => item.id === id)) next.add(id);
  return next;
}

/**
 * Selects everything, or clears the selection when everything is already
 * selected.
 */
export function toggleAllSelection(
  items: SelectableItem[],
  selected: Set<string>
): Set<string> {
  if (items.length === 0) return new Set();
  if (items.every((item) => selected.has(item.id))) return new Set();
  return new Set(items.map((item) => item.id));
}

/**
 * The optimistic update for a triage action.
 *
 * "done" and "unsubscribe" remove the rows from the list. "read" marks them
 * as read. "unread" puts them back into the unread state.
 */
export function applyLocalAction<T extends ActionableItem>(
  items: T[],
  ids: string[],
  action: BulkAction
): T[] {
  const targetSet = new Set(ids);
  if (action === "done" || action === "unsubscribe") {
    return items.filter((item) => !targetSet.has(item.id));
  }
  if (action === "read") {
    return items.map((item) =>
      targetSet.has(item.id) ? { ...item, isRead: 1 } : item
    );
  }
  return items.map((item) =>
    targetSet.has(item.id) ? { ...item, isDone: 0, isRead: 0 } : item
  );
}

/**
 * Normalizes the legacy single-value state ("unread", "done", "all") and
 * the new multi-select arrays into set flags. "all" means both.
 */
function stateFlags(state: string | string[]): {
  hasUnread: boolean;
  hasDone: boolean;
  isAll: boolean;
  isDoneOnly: boolean;
  isUnreadOnly: boolean;
} {
  const list = Array.isArray(state) ? state : [state];
  const hasUnread = list.includes("unread");
  const hasDone = list.includes("done");
  const hasAll = list.includes("all");
  const unread = hasUnread || hasAll;
  const done = hasDone || hasAll;
  return {
    hasUnread: unread,
    hasDone: done,
    isAll: unread && done,
    isDoneOnly: done && !unread,
    isUnreadOnly: unread && !done,
  };
}
/**
 * The state-aware optimistic list update shared by the local working copy
 * and the query cache so both stay in sync.
 *
 * States is the multi-select set: ["unread"], ["done"], or both for all.
 * Mirrors applyLocalAction for the default unread view. Diverges only where
 * the filter demands it: marking done while viewing done-only is a no-op,
 * marking unread while viewing done-only removes the restored rows, and
 * marking done while viewing both marks the rows in place because the
 * confirmed server state keeps done rows in that view. The legacy "all"
 * string maps to both states so old snapshots keep working.
 */
export function applyOptimisticList<T extends ActionableItem>(
  items: T[],
  ids: string[],
  action: BulkAction,
  state: string | string[]
): T[] {
  const { isAll, isDoneOnly } = stateFlags(state);
  const targetSet = new Set(ids);
  if (action === "done" || action === "unsubscribe") {
    if (isDoneOnly) return items;
    if (isAll) {
      return items.map((item) =>
        targetSet.has(item.id) ? { ...item, isDone: 1, localUnread: false } : item
      );
    }
    return items.filter((item) => !targetSet.has(item.id));
  }
  if (action === "read") {
    return items.map((item) =>
      targetSet.has(item.id) ? { ...item, isRead: 1 } : item
    );
  }
  if (isDoneOnly) {
    return items.filter((item) => !targetSet.has(item.id));
  }
  return items.map((item) =>
    targetSet.has(item.id) ? { ...item, isDone: 0, isRead: 0 } : item
  );
}

/**
 * A triage intent that has been sent but not yet confirmed.
 *
 * Repo-wide actions name the repository because the server resolves the
 * ids, including quiet rows the client never sees.
 */
export interface PendingIntent {
  action: BulkAction;
  ids: string[];
  state: string | string[];
  repositoryId?: string;
  /** Serialized notifications query key of the view that sent the intent. */
  viewKey: string;
}

export interface RepoItem extends ActionableItem {
  repositoryId: string;
}

/**
 * One repo-wide triage action applied to a list. Done and unsubscribe keep
 * rows in the done-only view and mark them in place in the all view; read
 * only flips the flag. Shared by the display fold and the mutation caches so
 * the three stay consistent.
 */
export function applyRepoAction<T extends RepoItem>(
  items: T[],
  repositoryIds: string | readonly string[],
  action: "done" | "unsubscribe" | "read",
  state: string | string[]
): T[] {
  const repos = new Set(typeof repositoryIds === "string" ? [repositoryIds] : repositoryIds);
  const { isAll, isDoneOnly } = stateFlags(state);
  if (action === "read") {
    // The repo-wide endpoint marks every unread row of the repo, including
    // done-but-unread ones, so the optimistic pass flips them all; the
    // confirming refetch then agrees instead of restoring them.
    return items.map((item) =>
      repos.has(item.repositoryId)
        ? { ...item, isRead: 1, localUnread: false }
        : item
    );
  }
  if (isDoneOnly) return items;
  if (isAll) {
    return items.map((item) =>
      repos.has(item.repositoryId) ? { ...item, isDone: 1, localUnread: false } : item
    );
  }
  return items.filter((item) => !repos.has(item.repositoryId));
}

/**
 * The displayed list: pending intents folded over the last trusted server
 * snapshot. Server data that arrives while intents are pending never
 * touches the snapshot, so a pre-commit refetch cannot restore rows that
 * optimistic triage just removed.
 */
export function applyPendingIntents<T extends RepoItem>(
  base: T[],
  intents: PendingIntent[],
  viewKey: string
): T[] {
  return intents
    .filter((intent) => intent.viewKey === viewKey)
    .reduce((list, intent) => {
      if (intent.repositoryId === undefined) {
        return applyOptimisticList(list, intent.ids, intent.action, intent.state);
      }
      if (intent.action === "read" || intent.action === "done" || intent.action === "unsubscribe") {
        return applyRepoAction(list, intent.repositoryId, intent.action, intent.state);
      }
      return applyOptimisticList(list, intent.ids, intent.action, intent.state);
    }, base);
}

/**
 * The index the keyboard focus moves to.
 *
 * With nothing focused, moving down lands on the first row and moving up
 * lands on the last one. From a focused row the index is clamped to the
 * list.
 */
export function nextFocusIndex(
  count: number,
  current: number | null,
  delta: number
): number | null {
  if (count === 0) return null;
  if (current === null) return delta > 0 ? 0 : count - 1;
  return Math.min(count - 1, Math.max(0, current + delta));
}

export interface RepoCount {
  id: string;
  main: number;
  quiet: number;
  resolved?: number;
  isSnoozed?: boolean;
}

/**
 * Actionable counts for one repository row, matching the active inbox
 * filters: explicit filter-scoped fields first, then the visible badge
 * totals for legacy/test payloads that omit them.
 */
export interface RepoSummaryCount extends RepoCount {
  pending?: number;
  unread?: number;
  rhythm?: string;
}

export interface RepoSelectionSummary {
  /** Selected ids in sidebar display order. */
  ids: string[];
  /** Combined actionable pending total across the selection. */
  pending: number;
  /** Combined actionable unread total across the selection. */
  readable: number;
  /** Common rhythm, "mixed" on disagreement, null when nothing selected. */
  rhythm: string | null;
  /** Whether none, all, or some of the selection is snoozed. */
  snoozed: "none" | "all" | "mixed";
}

/**
 * Pure derivation of the combined menu target from the selection: combined
 * counts plus mixed-state flags. An entry stays enabled while its combined
 * count is above zero; the menu disables an entry only when no selected
 * repository can act on it.
 */
export function summarizeRepoSelection(
  repos: RepoSummaryCount[],
  ids: string[]
): RepoSelectionSummary {
  const wanted = new Set(ids);
  const members = repos.filter((r) => wanted.has(r.id));
  let pending = 0;
  let readable = 0;
  let snoozedCount = 0;
  for (const r of members) {
    pending += r.pending ?? r.main + r.quiet;
    readable += r.unread ?? r.main + r.quiet;
    if (r.isSnoozed === true) snoozedCount += 1;
  }
  // A rhythm counts as common only when every selected repository provides
  // a known rhythm and they all agree. Partial knowledge reports unknown
  // rather than promoting one repo's rhythm, and any disagreement is mixed.
  const knownRhythms = members
    .map((r) => r.rhythm)
    .filter((r): r is string => r !== undefined);
  const distinctRhythms = new Set(knownRhythms);
  return {
    ids: members.map((r) => r.id),
    pending,
    readable,
    rhythm:
      members.length === 0 || knownRhythms.length === 0
        ? null
        : distinctRhythms.size > 1
          ? "mixed"
          : knownRhythms.length < members.length
            ? null
            : (knownRhythms[0] as string),
    snoozed:
      members.length === 0 || snoozedCount === 0
        ? "none"
        : snoozedCount === members.length
          ? "all"
          : "mixed",
  };
}

/**
 * The repository to select after its pending items are marked done.
 *
 * The sidebar hides repositories with zero items unless they are the active
 * filter, so leaving the focus on an emptied repository would pin an empty
 * row in the list. Returns the next visible repository, the previous one when
 * the emptied row was last, "all" when nothing else remains, or null when no
 * navigation is needed (the emptied repo was not the active filter).
 *
 * Accepts one emptied repository or several (bulk done across a selection);
 * every emptied id is excluded from the remaining list.
 *
 * The display order matches the sidebar: regular repositories in facet order,
 * then snoozed repositories in facet order.
 */
export function nextRepoAfterMarkDone(
  repos: RepoCount[],
  activeRepoId: string,
  emptiedRepoId: string | string[]
): string | null {
  const emptied = new Set(
    Array.isArray(emptiedRepoId) ? emptiedRepoId : [emptiedRepoId]
  );
  if (!emptied.has(activeRepoId)) return null;
  if (activeRepoId === "all") return null;
  const visible = repos.filter(
    (r) => r.id === activeRepoId || r.main > 0 || r.quiet > 0
  );
  const display = [
    ...visible.filter((r) => !r.isSnoozed),
    ...visible.filter((r) => r.isSnoozed),
  ];
  const idx = display.findIndex((r) => r.id === activeRepoId);
  if (idx === -1) return null;
  const remaining = display.filter((r) => !emptied.has(r.id));
  if (remaining.length === 0) return "all";
  // Survivors before the active row decide the landing spot, so removing
  // rows above it does not skip the nearest survivor below it.
  const survivorsBefore = display
    .slice(0, idx)
    .filter((r) => !emptied.has(r.id)).length;
  if (survivorsBefore < remaining.length) return remaining[survivorsBefore]?.id ?? "all";
  return remaining[remaining.length - 1]?.id ?? "all";
}

/**
 * Picks the next or previous repository to review (`n` / `p` shortcuts and the
 * empty-repo Next button). When `preferActionable` is true (active resolved
 * tray), prefers non-snoozed repositories with actionable items
 * (`main - resolved > 0`) before falling back to any non-snoozed repository
 * with open main-flow items (`main > 0`). When false (dissolved tray), steps
 * across every non-snoozed repository with `main > 0`.
 */
export function nextRepoToReview(
  repos: RepoCount[],
  activeRepoId: string | null,
  delta: 1 | -1 = 1,
  opts?: { preferActionable?: boolean }
): string | null {
  const preferActionable = opts?.preferActionable ?? true;
  const regular = repos.filter((r) => !r.isSnoozed);
  const actionable = preferActionable
    ? regular.filter((r) => Math.max(0, r.main - (r.resolved ?? 0)) > 0)
    : [];
  const candidates = actionable.length > 0 ? actionable : regular.filter((r) => r.main > 0);
  const others = activeRepoId ? candidates.filter((r) => r.id !== activeRepoId) : candidates;
  if (others.length === 0) return null;
  if (!activeRepoId) {
    return delta > 0 ? others[0]!.id : others[others.length - 1]!.id;
  }
  const activeIdx = regular.findIndex((r) => r.id === activeRepoId);
  if (activeIdx === -1) {
    return delta > 0 ? others[0]!.id : others[others.length - 1]!.id;
  }
  const candidateIds = new Set(others.map((r) => r.id));
  const total = regular.length;
  for (let step = 1; step <= total; step += 1) {
    const idx = (activeIdx + delta * step + total) % total;
    const candidate = regular[idx];
    if (candidate && candidateIds.has(candidate.id)) return candidate.id;
  }
  return others[0]!.id;
}

export interface PollWindow {
  /** Whether the next refresh is still being held back. */
  inWindow: boolean;
  /** The seconds left before the next refresh is allowed. */
  countdownSecs: number;
}

/**
 * Whether the refresh button is being held back, and for how long.
 *
 * A sync that has never happened is never held back.
 */
export function pollWindow(
  lastSyncAt: number | null,
  pollSecs: number,
  nowMs: number
): PollWindow {
  if (lastSyncAt === null) return { inWindow: false, countdownSecs: 0 };
  const nextAllowedAt = lastSyncAt + pollSecs * 1000;
  if (nowMs >= nextAllowedAt) return { inWindow: false, countdownSecs: 0 };
  return {
    inWindow: true,
    countdownSecs: Math.ceil((nextAllowedAt - nowMs) / 1000),
  };
}
