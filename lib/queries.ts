import { QueryClient } from "@tanstack/react-query";
import {
  keepPreviousData,
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import * as React from "react";
import type {
  CheckSummary,
  DependabotAlertDetails,
  ReleaseDetails,
  SubjectContent,
  ThreadComment,
  WorkflowRun,
} from "@/lib/github";
import { type BulkAction, applyOptimisticList, applyRepoAction } from "./inbox-state";
import {
  matchAnyAge,
  matchesAnyTypeFilter,
  matchesTypeFilter,
  type AgeFilter,
} from "./filters";
import { syncErrorMessage } from "./sync-errors";
import type { InboxItem } from "@/components/inbox/notification-list";
import type { DigestGroup } from "@/components/inbox/digest-section";
import type { RepoRowData } from "@/components/repos/repo-row";
import type { RepoFacet, TypeFacet } from "@/components/inbox/filter-sidebar";
import type { RateLimitsResult } from "./rate-limits";
import type { QueueHealth } from "./queue";
import { queryKeys } from "./query-keys";
import { useUIStore, type SyncMode } from "./ui-store";
import {
  serializeInboxFilters,
  type InboxFilters,
  type StateFilter,
} from "./view-state";

/** Freshness window shared by inbox and palette (spec SC-001). */
export const QUERY_STALE_TIME_MS = 30_000;
export const QUERY_GC_TIME_MS = 5 * 60_000;

/** Client-side request bounds carried over from the hand-rolled fetch layer. */
export const REQUEST_TIMEOUT_MS = 30_000;
export const BULK_TIMEOUT_MS = 120_000;
export const SYNC_TIMEOUT_MS = 120_000;

/** Stable client factory: one instance per provider, never a module singleton. */
export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: QUERY_STALE_TIME_MS,
        gcTime: QUERY_GC_TIME_MS,
        retry: 1,
        refetchOnWindowFocus: false,
        refetchOnReconnect: true,
      },
      mutations: {
        retry: 0,
      },
    },
  });
}

/**
 * fetch with an abort timeout. Mirrors the previous per-page helper so bulk
 * triage keeps its long leash while everything else settles fast enough that
 * busy state always drains.
 */
export async function fetchWithTimeout(
  input: string,
  init: RequestInit | undefined,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchJson<T>(
  input: string,
  init?: RequestInit,
  timeoutMs: number = REQUEST_TIMEOUT_MS
): Promise<T> {
  const res = await fetchWithTimeout(input, init, timeoutMs);
  const data = (await res.json().catch(() => null)) as T | null;
  if (!res.ok) {
    const message =
      data !== null && typeof data === "object" && "error" in data &&
        typeof (data as { error?: unknown }).error === "string"
        ? (data as { error: string }).error
        : `request failed: ${input}`;
    throw new Error(message);
  }
  return (data ?? {}) as T;
}

export interface NotificationsResponse {
  now?: number;
  mainFlow: InboxItem[];
  collapsedSection: DigestGroup[];
  facets: { types: TypeFacet[]; repos: RepoFacet[] };
  lastSyncAt: number | null;
  stale: boolean;
  queueDepth: number;
}

export interface RepositoriesResponse {
  repositories: RepoRowData[];
}

export interface ConnectionResponse {
  connected: boolean;
  reason?: string;
  lastSyncAt?: number | null;
  pollIntervalSecs?: number;
}

export interface ThreadDetails extends SubjectContent {
  comments: ThreadComment[];
  checks: CheckSummary | null;
}

export type ThreadDetailsResponse = ThreadDetails & {
  content?: SubjectContent | null;
  runs?: WorkflowRun[];
  alert?: DependabotAlertDetails | null;
  release?: ReleaseDetails | null;
};

/** Same URL shape as the hand-rolled loader, so routes and caches line up. */
export function notificationsUrl(
  filters: InboxFilters,
  limit?: number | null
): string {
  const query = serializeInboxFilters(filters);
  if (typeof limit === "number") {
    return `/api/notifications${query}${query ? "&" : "?"}limit=${limit}`;
  }
  return `/api/notifications${query}`;
}

export function useNotifications(
  filters: InboxFilters,
  options?: { limit?: number | null; enabled?: boolean }
) {
  const limit = options?.limit ?? null;
  return useQuery({
    queryKey: queryKeys.notifications(filters, limit),
    queryFn: () =>
      fetchJson<NotificationsResponse>(notificationsUrl(filters, limit), {
        cache: "no-store",
      }),
    placeholderData: keepPreviousData,
    enabled: options?.enabled,
  });
}

export function useRepositories(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: queryKeys.repositories(),
    queryFn: () =>
      fetchJson<RepositoriesResponse>("/api/repositories", { cache: "no-store" }),
    enabled: options?.enabled,
  });
}

export function useConnection(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: queryKeys.connection(),
    queryFn: () =>
      fetchJson<ConnectionResponse>("/api/connection", { cache: "no-store" }),
    enabled: options?.enabled,
  });
}

/** How long the drawer waits on an item before it prefetches the neighbours. */
export const THREAD_PREFETCH_DELAY_MS = 100;

/**
 * One thread preview, shared by the drawer and the neighbour prefetch so a
 * prefetched preview is the one the drawer reads. A preview is fresh for
 * the inbox's usual 30 seconds.
 */
function threadDetailsOptions(id: string) {
  return queryOptions({
    queryKey: queryKeys.thread(id),
    queryFn: () =>
      fetchJson<ThreadDetailsResponse>(
        `/api/thread?id=${encodeURIComponent(id)}`,
        { cache: "no-store" }
      ),
    staleTime: QUERY_STALE_TIME_MS,
  });
}

export function useThreadDetails(id: string, options?: { enabled?: boolean }) {
  return useQuery({
    ...threadDetailsOptions(id),
    placeholderData: keepPreviousData,
    enabled: (options?.enabled ?? true) && id.length > 0,
  });
}

/**
 * Prefetches the previews next to the open one once the drawer has rested
 * on an item for 100 ms, so stepping with j and k lands on a preview that
 * is already there. Stepping again or closing the drawer inside the delay
 * cancels the prefetch, so holding j does not fetch every item it passes.
 * A preview that is still fresh is not fetched again.
 */
export function usePrefetchThreads(ids: ReadonlyArray<string | null | undefined>) {
  const client = useQueryClient();
  // A string key, so a parent render with the same neighbours keeps the timer.
  const key = ids.filter((id): id is string => Boolean(id)).join("\n");
  React.useEffect(() => {
    if (!key) return;
    const timer = setTimeout(() => {
      for (const id of key.split("\n")) void client.prefetchQuery(threadDetailsOptions(id));
    }, THREAD_PREFETCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [client, key]);
}

export interface BulkMutationBody {
  updated?: number;
  queued?: number;
  remote?: string;
  repositoryId?: string;
  repositoryIds?: string[];
}

/**
 * Bulk triage mutation with instant sidebar counts and rollback.
 * The visible list stays a local working copy in the caller; the mutation
 * optimistically updates the notifications cache entry (list plus facets)
 * so the left menu reflects the triage before the 110 remote GitHub calls
 * settle. Snapshot restores on error, invalidation confirms on settle.
 */
export function useBulkAction(filters: InboxFilters) {
  const client = useQueryClient();
  const key = queryKeys.notifications(filters);
  return useMutation({
    mutationFn: (vars: { action: BulkAction; ids: string[] }) =>
      fetchJson<BulkMutationBody>(
        "/api/notifications/bulk",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids: vars.ids, action: vars.action }),
          cache: "no-store",
        },
        BULK_TIMEOUT_MS
      ),
    onMutate: async (vars) => {
      if (vars.ids.length === 0) return { previous: undefined };
      await client.cancelQueries({ queryKey: key });
      const previous = client.getQueryData<NotificationsResponse>(key);
      if (!previous) return { previous };
      const idsSet = new Set(vars.ids);
      const nextMainFlow = applyOptimisticList(
        previous.mainFlow,
        vars.ids,
        vars.action,
        filters.states
      );
      // Facet counts only change when rows leave the current state view:
      // done/unsubscribe out of unread-only, unread out of done-only.
      const isUnreadOnly =
        filters.states.includes("unread") && !filters.states.includes("done");
      const isDoneOnly =
        filters.states.includes("done") && !filters.states.includes("unread");
      const removesFromView =
        (vars.action === "done" || vars.action === "unsubscribe") && isUnreadOnly;
      const restoresFromDone = vars.action === "unread" && isDoneOnly;
      let next: NotificationsResponse = { ...previous, mainFlow: nextMainFlow };
      if (removesFromView || restoresFromDone) {
        const removed = previous.mainFlow.filter((item) => idsSet.has(item.id));
        if (removed.length > 0) {
          const nextTypes = previous.facets.types.map((facet) => {
            if (facet.value === "all") {
              return { ...facet, count: Math.max(0, facet.count - removed.length) };
            }
            const dec = removed.filter((item) =>
              matchesTypeFilter(item.reason, item.subjectType ?? null, facet.value, {
                prMerged: item.prMerged ?? false,
                subjectState: item.subjectState ?? null,
              })
            ).length;
            return { ...facet, count: Math.max(0, facet.count - dec) };
          });
          const nextRepos = previous.facets.repos.map((repo) => {
            const dec = removed.filter((item) => item.repositoryId === repo.id).length;
            if (dec === 0) return repo;
            return { ...repo, main: Math.max(0, repo.main - dec) };
          });
          next = { ...next, facets: { types: nextTypes, repos: nextRepos } };
        }
      }
      client.setQueryData<NotificationsResponse>(key, next);
      return { previous };
    },
    onError: (_error, _vars, context) => {
      if (context?.previous) client.setQueryData(key, context.previous);
    },
    // The server commits before it answers, so the caller is free as soon
    // as the request returns. The confirming refetch runs on its own and
    // must not hold the bulk bar or keyboard triage.
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ["notifications"] });
      void client.invalidateQueries({ queryKey: queryKeys.repositories() });
    },
  });
}

export type ThreadSyncResult =
  | { gone: true }
  | { gone: false; item: Partial<InboxItem> & { id: string } };

export type RepoBulkFilterScope = Pick<InboxFilters, "states" | "types" | "ages">;

function normalizeBulkStates(states: readonly StateFilter[]): StateFilter[] {
  if (
    states.length === 0 ||
    (states.includes("unread") && states.includes("done"))
  ) {
    return ["done", "unread"];
  }
  return [...new Set(states)].sort();
}

function normalizeBulkValues<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values.filter((v) => v !== "all"))].sort();
}

/** True when a repo bulk scope narrows by at least one concrete age bucket. */
export function hasRepoBulkAgeScope(scope: RepoBulkFilterScope): boolean {
  return normalizeBulkValues(scope.ages).length > 0;
}

/** True when two repo bulk filter scopes target the exact same slice of rows. */
export function sameRepoBulkScope(
  a: RepoBulkFilterScope,
  b: RepoBulkFilterScope
): boolean {
  const sa = normalizeBulkStates(a.states);
  const sb = normalizeBulkStates(b.states);
  if (sa.length !== sb.length || sa.some((v, i) => v !== sb[i])) return false;
  const ta = normalizeBulkValues(a.types);
  const tb = normalizeBulkValues(b.types);
  if (ta.length !== tb.length || ta.some((v, i) => v !== tb[i])) return false;
  const aa = normalizeBulkValues(a.ages);
  const ab = normalizeBulkValues(b.ages);
  return aa.length === ab.length && aa.every((v, i) => v === ab[i]);
}

/** True when an inbox row would be marked done by a repo-scoped done request. */
export function matchesRepoDoneScope(
  item: InboxItem,
  scope: RepoBulkFilterScope,
  now: number
): boolean {
  if (item.isDone !== 0) return false;
  if (scope.states.length > 0 && !scope.states.includes("unread")) return false;
  if (
    !matchesAnyTypeFilter(item.reason, item.subjectType ?? null, scope.types, {
      prMerged: item.prMerged ?? false,
      subjectState: item.subjectState ?? null,
    })
  ) {
    return false;
  }
  return matchAnyAge(item.createdAt, now, scope.ages);
}

function buildRepoBulkBody(
  repositoryIds: string[],
  action: "done" | "read",
  scope: RepoBulkFilterScope
) {
  const body: {
    repositoryIds: string[];
    action: "done" | "read";
    states?: StateFilter[];
    types?: string[];
    ages?: AgeFilter[];
  } = { repositoryIds, action };
  const allStates = scope.states.includes("unread") && scope.states.includes("done");
  if (!allStates && scope.states.length > 0) body.states = scope.states;
  if (scope.types.length > 0) body.types = scope.types;
  if (scope.ages.length > 0) body.ages = scope.ages;
  return body;
}

/**
 * Repo-scoped done mutation: marks every pending notification of one or
 * more repositories matching the active filters done in one request,
 * including quiet digests matching those filters. The server resolves the
 * ids; the client names the repositories and the scope.
 */
export function useMarkRepoDone(filters: InboxFilters) {
  const client = useQueryClient();
  const key = queryKeys.notifications(filters);
  return useMutation({
    mutationFn: (vars: {
      repositoryIds: string[];
      scope?: RepoBulkFilterScope;
      confirmed?: boolean;
    }) =>
      fetchJson<BulkMutationBody>(
        "/api/notifications/bulk",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            buildRepoBulkBody(vars.repositoryIds, "done", vars.scope ?? filters)
          ),
          cache: "no-store",
        },
        BULK_TIMEOUT_MS
      ),
    onMutate: async (vars) => {
      await client.cancelQueries({ queryKey: key });
      const previous = client.getQueryData<NotificationsResponse>(key);
      if (!previous) return { previous };
      const repos = new Set(vars.repositoryIds);
      const scope = vars.scope ?? filters;
      const scopeMatchesLive = sameRepoBulkScope(scope, filters);
      // Age cutoffs are evaluated against current server time on POST; defer
      // optimistic updates for age-scoped confirmations or mismatched scopes
      // so rows crossing an age boundary are not hidden before server refresh.
      if (hasRepoBulkAgeScope(scope) && (!scopeMatchesLive || vars.confirmed)) {
        return { previous };
      }
      // Done rows stay put in the done-only view and are marked in place
      // when both states show, matching the confirmed server state. Only
      // the unread-only view removes rows.
      const isUnreadOnly =
        filters.states.includes("unread") && !filters.states.includes("done");
      const leavesView = isUnreadOnly;
      const decrementTypes = (removed: InboxItem[]) =>
        previous.facets.types.map((facet) => {
          if (facet.value === "all") {
            return { ...facet, count: Math.max(0, facet.count - removed.length) };
          }
          const dec = removed.filter((item) =>
            matchesTypeFilter(item.reason, item.subjectType ?? null, facet.value, {
              prMerged: item.prMerged ?? false,
              subjectState: item.subjectState ?? null,
            })
          ).length;
          return { ...facet, count: Math.max(0, facet.count - dec) };
        });

      if (scopeMatchesLive) {
        const removed = leavesView
          ? previous.mainFlow.filter((item) => repos.has(item.repositoryId))
          : [];
        const nextMainFlow = applyRepoAction(
          previous.mainFlow,
          vars.repositoryIds,
          "done",
          filters.states
        );
        const nextRepos = previous.facets.repos.map((repo) =>
          repos.has(repo.id)
            ? leavesView
              ? { ...repo, main: 0, quiet: 0, pending: 0, unread: 0 }
              : { ...repo, pending: 0 }
            : repo
        );
        const nextCollapsed = leavesView
          ? (previous.collapsedSection ?? []).filter(
              (group) => !repos.has(group.repositoryId)
            )
          : (previous.collapsedSection ?? []);
        const next: NotificationsResponse = {
          ...previous,
          mainFlow: nextMainFlow,
          collapsedSection: nextCollapsed,
          facets: { types: decrementTypes(removed), repos: nextRepos },
        };
        client.setQueryData<NotificationsResponse>(key, next);
        return { previous };
      }

      // Saved confirmation scope differs from live filters: mutate only the
      // visible rows selected by the saved scope and decrement counts by
      // those rows; quiet and collapsed groups refresh on settle.
      const now = previous.now ?? Date.now();
      const matched = previous.mainFlow.filter(
        (item) => repos.has(item.repositoryId) && matchesRepoDoneScope(item, scope, now)
      );
      const matchedIds = matched.map((item) => item.id);
      const removed = leavesView ? matched : [];
      const nextMainFlow = applyOptimisticList(
        previous.mainFlow,
        matchedIds,
        "done",
        filters.states
      );
      const nextRepos = previous.facets.repos.map((repo) => {
        if (!repos.has(repo.id)) return repo;
        const repoMatched = matched.filter((item) => item.repositoryId === repo.id);
        const repoRemoved = removed.filter((item) => item.repositoryId === repo.id);
        const removedUnread = repoRemoved.filter((item) => item.isRead === 0).length;
        const nextMain = leavesView ? Math.max(0, repo.main - repoRemoved.length) : repo.main;
        const nextPending =
          repo.pending !== undefined
            ? Math.max(0, repo.pending - repoMatched.length)
            : undefined;
        const nextUnread =
          leavesView && repo.unread !== undefined
            ? Math.max(0, repo.unread - removedUnread)
            : repo.unread;
        return {
          ...repo,
          main: nextMain,
          ...(nextPending !== undefined ? { pending: nextPending } : {}),
          ...(nextUnread !== undefined ? { unread: nextUnread } : {}),
        };
      });
      const next: NotificationsResponse = {
        ...previous,
        mainFlow: nextMainFlow,
        facets: { types: decrementTypes(removed), repos: nextRepos },
      };
      client.setQueryData<NotificationsResponse>(key, next);
      return { previous };
    },
    onError: (_error, _vars, context) => {
      if (context?.previous) client.setQueryData(key, context.previous);
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ["notifications"] });
      void client.invalidateQueries({ queryKey: queryKeys.repositories() });
    },
  });
}

/**
 * Repo-scoped read mutation: marks every unread notification of one or more
 * repositories matching the active filters read in one request, including
 * matching quiet digests. Rows stay visible; only their read state changes.
 */
export function useMarkRepoRead(filters: InboxFilters) {
  const client = useQueryClient();
  const key = queryKeys.notifications(filters);
  return useMutation({
    mutationFn: (vars: { repositoryIds: string[]; scope?: RepoBulkFilterScope }) =>
      fetchJson<BulkMutationBody>(
        "/api/notifications/bulk",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            buildRepoBulkBody(vars.repositoryIds, "read", vars.scope ?? filters)
          ),
          cache: "no-store",
        },
        BULK_TIMEOUT_MS
      ),
    onMutate: async (vars) => {
      await client.cancelQueries({ queryKey: key });
      const previous = client.getQueryData<NotificationsResponse>(key);
      if (!previous) return { previous };
      const repos = new Set(vars.repositoryIds);
      const next: NotificationsResponse = {
        ...previous,
        mainFlow: applyRepoAction(previous.mainFlow, vars.repositoryIds, "read", filters.states),
        collapsedSection: (previous.collapsedSection ?? []).map((group) =>
          repos.has(group.repositoryId) ? { ...group, unreadCount: 0 } : group
        ),
        facets: {
          ...previous.facets,
          repos: previous.facets.repos.map((repo) =>
            repos.has(repo.id) ? { ...repo, unread: 0 } : repo
          ),
        },
      };
      client.setQueryData<NotificationsResponse>(key, next);
      return { previous };
    },
    onError: (_error, _vars, context) => {
      if (context?.previous) client.setQueryData(key, context.previous);
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ["notifications"] });
      void client.invalidateQueries({ queryKey: queryKeys.repositories() });
    },
  });
}

export interface ThreadSyncBody {
  gone?: boolean;
  item?: Partial<InboxItem> & { id: string };
}

/**
 * Per-thread sync with its own pending-id set so overlapping syncs each keep
 * their row spinner. Merged items land in the cache; gone threads are
 * reported for the caller to drop locally.
 */
export function useThreadSync(filters: InboxFilters) {
  const client = useQueryClient();
  const key = queryKeys.notifications(filters);
  const [syncingIds, setSyncingIds] = React.useState<Set<string>>(new Set());
  const mutation = useMutation({
    mutationFn: (vars: { id: string }) =>
      fetchJson<ThreadSyncBody>(
        "/api/thread/sync",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: vars.id }),
          cache: "no-store",
        },
        REQUEST_TIMEOUT_MS
      ),
    onSettled: (_data, _error, vars) => {
      client.invalidateQueries({ queryKey: key });
      // The server dropped its cached preview; drop the client's copy too.
      void client.invalidateQueries({ queryKey: queryKeys.thread(vars.id) });
    },
  });

  const syncOne = async (id: string): Promise<ThreadSyncResult> => {
    setSyncingIds((prev) => new Set(prev).add(id));
    try {
      const data = await mutation.mutateAsync({ id });
      if (data?.gone === true) return { gone: true };
      if (data?.item) {
        client.setQueryData<NotificationsResponse>(key, (old) =>
          old
            ? {
                ...old,
                mainFlow: old.mainFlow.map((row) =>
                  row.id === id ? { ...row, ...data.item } : row
                ),
              }
            : old
        );
        return { gone: false, item: data.item };
      }
      return { gone: false, item: { id } };
    } finally {
      setSyncingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  return { syncOne, syncingIds, isPending: mutation.isPending || syncingIds.size > 0 };
}

export interface SyncResponse {
  fresh?: boolean;
  pollIntervalSecs?: number;
  lastSyncAt?: number;
  reason?: unknown;
  notModified?: boolean;
}

export interface ConnectionState {
  connected: boolean;
  reason?: string;
}

/**
 * Runs a GitHub sync through the shared QueryClient and UI sync state so the
 * flight survives route changes and updates every route's queries on settle.
 */
export async function executeSync(
  client: QueryClient,
  opts?: { full?: boolean }
): Promise<SyncResponse | null> {
  const full = opts?.full === true;
  const mode: SyncMode = full ? "full" : "refresh";
  const runId = useUIStore.getState().beginSync(mode);
  let ok = false;
  try {
    const data = await fetchJson<SyncResponse>(
      "/api/sync",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(full ? { full: true } : {}),
        cache: "no-store",
      },
      SYNC_TIMEOUT_MS
    );
    const pollSecs =
      data && typeof data.pollIntervalSecs === "number"
        ? data.pollIntervalSecs
        : undefined;
    if (data && data.fresh === false) {
      useUIStore.getState().finishSync(runId, {
        mode,
        ok: false,
        error: syncErrorMessage(data.reason),
        pollSecs,
      });
    } else {
      ok = true;
      useUIStore.getState().finishSync(runId, {
        mode,
        ok: true,
        error: null,
        pollSecs,
      });
    }
    return data;
  } catch {
    useUIStore.getState().finishSync(runId, {
      mode,
      ok: false,
      error: "Sync failed. Showing last loaded data.",
    });
    return null;
  } finally {
    void client.invalidateQueries({ queryKey: ["notifications"] });
    void client.invalidateQueries({ queryKey: queryKeys.repositories() });
    void client.invalidateQueries({ queryKey: queryKeys.connection() });
    void client.invalidateQueries({ queryKey: queryKeys.settings() });
    if (ok) {
      void client.invalidateQueries({ queryKey: queryKeys.rateLimits() });
    }
    // Ambient header chip listens for this to refresh today's contributions
    // alongside the notification sync. Guarded for SSR; server TTL (5 min
    // for today) absorbs duplicate syncs.
    try {
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("ghn:sync-settled"));
      }
    } catch {
      // never let ambient refresh break sync
    }
  }
}

/**
 * Claims pending palette or store sync requests and runs them via `executeSync`.
 * Safe to mount in both `AppShell` and `InboxView` (and under React StrictMode):
 * `consumePendingSync(n)` claims each request atomically at most once so it runs
 * on any route and never double-fires or replays on remount.
 */
export function useSyncRequestConsumer(): void {
  const client = useQueryClient();
  const pendingSync = useUIStore((s) => s.pendingSync);

  React.useEffect(() => {
    if (!pendingSync) return;
    if (!useUIStore.getState().consumePendingSync(pendingSync.n)) return;
    void executeSync(client, pendingSync.full ? { full: true } : undefined);
  }, [client, pendingSync]);
}

/**
 * Central sync flow: manual refresh, poll window, and the truthful header
 * state derived from the shared notifications, connection, and sync store.
 */
export function useSyncFlow(filters: InboxFilters) {
  const client = useQueryClient();
  useSyncRequestConsumer();
  const notifQuery = useNotifications(filters);
  const connectionQuery = useConnection();
  const syncing = useUIStore((s) => s.activeSyncRuns.length > 0);
  const pollSecs = useUIStore((s) => s.syncPollSecs);
  const syncError = useUIStore((s) => s.syncError);
  // No clock here: the poll-window countdown and "synced 2 mins ago" tick
  // inside leaf components (components/inbox/sync-status-controls.tsx), so
  // an idle inbox never re-renders its rows once a second.

  const refresh = React.useCallback(
    async (opts?: { full?: boolean }) => {
      await executeSync(client, opts);
    },
    [client]
  );

  const lastSyncAt =
    typeof notifQuery.data?.lastSyncAt === "number"
      ? notifQuery.data.lastSyncAt
      : typeof connectionQuery.data?.lastSyncAt === "number"
        ? connectionQuery.data.lastSyncAt
        : null;
  const stale = notifQuery.data?.stale === true;
  const connData = connectionQuery.data;
  const conn: ConnectionState | null = connData
    ? { connected: connData.connected === true, reason: connData.reason }
    : null;

  return {
    refresh,
    syncing,
    pollSecs,
    lastSyncAt,
    stale,
    syncError,
    conn,
  };
}

export interface RepositoryPatch {
  rhythm?: string;
  snoozedUntil?: number | null;
  pinned?: boolean;
}

/**
 * Repository digest settings with optimistic row update and rollback.
 * Facet counts elsewhere refresh via invalidation on settle.
 */
export function useUpdateRepository() {
  const client = useQueryClient();
  const key = queryKeys.repositories();
  return useMutation({
    /**
     * `deferRefresh` skips the confirming refetch so a caller updating many
     * repositories at once can refresh a single time when all settle.
     */
    mutationFn: (vars: { id: string; patch: RepositoryPatch; deferRefresh?: boolean }) =>
      fetchJson<unknown>(
        `/api/repositories/${vars.id}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(vars.patch),
          cache: "no-store",
        },
        REQUEST_TIMEOUT_MS
      ),
    onMutate: async (vars) => {
      await client.cancelQueries({ queryKey: key });
      const previous = client.getQueryData<RepositoriesResponse>(key);
      const before = previous?.repositories.find((repo) => repo.id === vars.id);
      if (previous) {
        client.setQueryData<RepositoriesResponse>(key, {
          ...previous,
          repositories: previous.repositories.map((repo) =>
            repo.id === vars.id ? { ...repo, ...vars.patch } : repo
          ),
        });
      }
      return { before };
    },
    onError: (_error, vars, context) => {
      // Restore only this repository, so a failure cannot undo the
      // optimistic change of a sibling updated at the same time.
      const before = context?.before;
      if (!before) return;
      client.setQueryData<RepositoriesResponse>(key, (old) =>
        old
          ? {
              ...old,
              repositories: old.repositories.map((repo) => (repo.id === vars.id ? before : repo)),
            }
          : old
      );
    },
    onSettled: (_data, _error, vars) => {
      if (vars.deferRefresh) return;
      void client.invalidateQueries({ queryKey: key });
      void client.invalidateQueries({ queryKey: ["notifications"] });
    },
  });
}

export interface SettingsResponse {
  database: { configPath: string; databasePath: string; sizeBytes: number | null };
  github: {
    connected: boolean;
    viewerLogin: string | null;
    reason: string | null;
    tokenPresent: boolean;
    tokenSource: string;
    ghCliAuthenticated: boolean;
    ghCliDetail: string | null;
  };
}

export function useSettings() {
  return useQuery({
    queryKey: queryKeys.settings(),
    queryFn: () =>
      fetchJson<SettingsResponse>("/api/settings", { cache: "no-store" }),
  });
}

export interface SettingsDatabaseResponse {
  database: SettingsResponse["database"];
}

export interface SettingsGithubResponse {
  github: SettingsResponse["github"];
}

export function useSettingsDatabase() {
  return useQuery({
    queryKey: queryKeys.settingsDatabase(),
    queryFn: () =>
      fetchJson<SettingsDatabaseResponse>("/api/settings/database", {
        cache: "no-store",
      }),
  });
}

export function useSettingsGithub() {
  return useQuery({
    queryKey: queryKeys.settingsGithub(),
    queryFn: () =>
      fetchJson<SettingsGithubResponse>("/api/settings/github", {
        cache: "no-store",
      }),
  });
}

export function useRateLimits() {
  return useQuery({
    queryKey: queryKeys.rateLimits(),
    queryFn: async () => {
      const payload = await fetchJson<RateLimitsResult & { error?: string }>(
        "/api/rate-limits",
        { cache: "no-store" }
      );
      if (!payload?.usage) {
        throw new Error(
          typeof payload?.error === "string"
            ? payload.error
            : "Failed to load rate limits."
        );
      }
      return payload;
    },
  });
}

export interface QueueItem {
  id: number;
  threadId: string;
  action: string;
  attempts: number;
  lastError: string | null;
  createdAt: number;
}

export interface QueueResponse {
  items: QueueItem[];
  health: QueueHealth;
  fetchedAt: number;
}

export function useQueue(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: queryKeys.queue(),
    queryFn: () =>
      fetchJson<QueueResponse>("/api/queue", { cache: "no-store" }),
    enabled: options?.enabled,
  });
}

export interface QueueHealthResponse {
  depth: number;
  oldestAgeMs: number;
  fetchedAt: number;
}

/** Default poll cadence for the top event-queue progressbar health check. */
export const QUEUE_HEALTH_POLL_MS = 15_000;

/**
 * Lightweight queue health for the experimental top progressbar. Stays
 * disabled until the flag is on so the default path adds no requests.
 */
export function useQueueHealth(
  options?: { enabled?: boolean; refetchIntervalMs?: number }
) {
  return useQuery({
    queryKey: queryKeys.queueHealth(),
    queryFn: () =>
      fetchJson<QueueHealthResponse>("/api/queue/health", {
        cache: "no-store",
      }),
    enabled: options?.enabled,
    refetchInterval: options?.refetchIntervalMs ?? QUEUE_HEALTH_POLL_MS,
  });
}
