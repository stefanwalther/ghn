import { QueryClient } from "@tanstack/react-query";
import {
  keepPreviousData,
  queryOptions,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryKey,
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
import type { BulkAction } from "./inbox-state";
import type { ResolvedCategory } from "./filters";
import type { InboxBucket, ResolvedSummary } from "./notifications-query";
import {
  applyBulkToCache,
  applyRepoDoneToCache,
  applyRepoReadToCache,
  applySweepToCache,
  bucketOfKey,
  clearRepoWokeInCache,
  filtersOfKey,
  flattenPages,
  mergeItemInCache,
  removeItemFromCache,
  restoreRepoWokeInCache,
  snapshotRepoWokeInCache,
  type NotificationsCache,
  type RepoWokeSnapshot,
  type SweepCacheScope,
} from "./notifications-cache";
import { buildRepoBulkBody, type RepoBulkFilterScope } from "./repo-bulk-scope";
import { syncErrorMessage } from "./sync-errors";
import type { InboxItem } from "@/components/inbox/notification-list";
import type { DigestGroup } from "@/components/inbox/digest-section";
import type { RepoRowData } from "@/components/repos/repo-row";
import type { RepoFacet, TypeFacet } from "@/components/inbox/filter-sidebar";
import type { RateLimitsResult } from "./rate-limits";
import type { QueueHealth } from "./queue";
import { queryKeys } from "./query-keys";
import { useUIStore, type SyncMode } from "./ui-store";
import { serializeInboxFilters, type InboxFilters } from "./view-state";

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
  /** Client-side wall-clock time when this response arrived, paired with `now`. */
  receivedAt?: number;
  mainFlow: InboxItem[];
  collapsedSection: DigestGroup[];
  facets: { types: TypeFacet[]; repos: RepoFacet[] };
  resolvedSummary?: ResolvedSummary;
  lastSyncAt: number | null;
  stale: boolean;
  queueDepth: number;
  /** Main flow rows matching the filters (and active bucket), loaded or not. */
  totalCount: number;
  hasMore: boolean;
  /** Fetches the page after this one; null on the last page. */
  nextCursor: string | null;
}

export interface RepositoriesResponse {
  now?: number;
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
  page?: { limit?: number; cursor?: string | null; bucket?: InboxBucket }
): string {
  const params = new URLSearchParams(serializeInboxFilters(filters));
  if (page?.bucket && page.bucket !== "all") params.set("bucket", page.bucket);
  if (typeof page?.limit === "number") params.set("limit", String(page.limit));
  if (page?.cursor) params.set("cursor", page.cursor);
  const query = params.toString();
  return query ? `/api/notifications?${query}` : "/api/notifications";
}

/** Rows the inbox loads ahead: the next page starts once you come this close to the end. */
export const LOAD_MORE_WITHIN = 30;

async function fetchNotificationsPage(url: string): Promise<NotificationsResponse> {
  const data = await fetchJson<NotificationsResponse>(url, { cache: "no-store" });
  return { ...data, receivedAt: Date.now() };
}

/**
 * One page of up to `limit` rows, for views that need the first rows only.
 * The command palette asks for 400.
 */
export function useNotifications(
  filters: InboxFilters,
  options: { limit: number; enabled?: boolean }
) {
  return useQuery({
    queryKey: queryKeys.notifications(filters, options.limit),
    queryFn: () =>
      fetchNotificationsPage(notificationsUrl(filters, { limit: options.limit })),
    placeholderData: keepPreviousData,
    enabled: options.enabled,
  });
}

function nextPageCursor(last: NotificationsResponse): string | undefined {
  return last.hasMore && last.nextCursor ? last.nextCursor : undefined;
}

/**
 * The inbox: pages of 200 rows, loaded one after the other as the list
 * nears the end of what it has. `data` reads as one response with every
 * loaded row and the full-backlog facets.
 */
export function useInfiniteNotifications(
  filters: InboxFilters,
  options?: { bucket?: InboxBucket; enabled?: boolean }
) {
  const bucket = options?.bucket ?? "all";
  return useInfiniteQuery({
    queryKey: queryKeys.notifications(filters, null, bucket),
    queryFn: ({ pageParam }) =>
      fetchNotificationsPage(notificationsUrl(filters, { cursor: pageParam, bucket })),
    initialPageParam: null as string | null,
    getNextPageParam: nextPageCursor,
    select: flattenPages,
    placeholderData: keepPreviousData,
    enabled: options?.enabled,
  });
}

type CacheSnapshot = Array<[QueryKey, NotificationsCache | undefined]>;

/**
 * Applies an optimistic change to every cached notifications entry, the
 * inbox pages and the palette page alike, each read with its own filters.
 * Returns the previous entries for the rollback.
 */
async function updateNotificationCaches(
  client: QueryClient,
  change: (
    data: NotificationsCache,
    filters: InboxFilters,
    bucket: InboxBucket
  ) => NotificationsCache
): Promise<CacheSnapshot> {
  await client.cancelQueries({ queryKey: ["notifications"] });
  const previous = client.getQueriesData<NotificationsCache>({ queryKey: ["notifications"] });
  for (const [key, data] of previous) {
    const filters = filtersOfKey(key);
    if (data && filters) {
      client.setQueryData<NotificationsCache>(key, change(data, filters, bucketOfKey(key)));
    }
  }
  return previous;
}

function restoreNotificationCaches(client: QueryClient, previous: CacheSnapshot | undefined) {
  for (const [key, data] of previous ?? []) client.setQueryData(key, data);
}

/** Applies a confirmed change to every cached notifications entry. */
function patchNotificationCaches(
  client: QueryClient,
  change: (data: NotificationsCache) => NotificationsCache
): void {
  for (const [key, data] of client.getQueriesData<NotificationsCache>({
    queryKey: ["notifications"],
  })) {
    if (data) client.setQueryData<NotificationsCache>(key, change(data));
  }
}

/** Drops a thread that is gone on GitHub from every cached view. */
export function removeGoneThread(client: QueryClient, id: string): void {
  patchNotificationCaches(client, (data) => removeItemFromCache(data, id));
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
  ids?: string[];
  queued?: number;
  remote?: string;
  undoWindowMs?: number;
  lossless?: boolean;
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
export function useBulkAction() {
  const client = useQueryClient();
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
      const previous = await updateNotificationCaches(client, (data, view) =>
        applyBulkToCache(data, view, vars.ids, vars.action)
      );
      return { previous };
    },
    onError: (_error, _vars, context) => {
      restoreNotificationCaches(client, context?.previous);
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

export interface SweepVariables extends SweepCacheScope {
  categories: ResolvedCategory[];
  delayMs?: number;
}

/**
 * Sweeps finished receipts (releases, merged PRs, closed items) matching the
 * tray's active filters and categories. Commits locally at once with a delayed
 * GitHub drain so Undo can roll back cleanly before any remote DELETE fires.
 */
export function useSweepResolved() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (vars: SweepVariables) =>
      fetchJson<BulkMutationBody>(
        "/api/notifications/bulk",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sweep: true,
            categories: vars.categories,
            repos: vars.repos,
            types: vars.types,
            ages: vars.ages,
            excludeIds: vars.excludeIds,
            ...(typeof vars.delayMs === "number" ? { delayMs: vars.delayMs } : {}),
          }),
          cache: "no-store",
        },
        BULK_TIMEOUT_MS
      ),
    onMutate: async (vars) => {
      const previous = await updateNotificationCaches(client, (data, view, bucket) =>
        applySweepToCache(data, view, bucket, vars)
      );
      return { previous };
    },
    onError: (_error, _vars, context) => {
      restoreNotificationCaches(client, context?.previous);
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ["notifications"] });
      void client.invalidateQueries({ queryKey: queryKeys.repositories() });
    },
  });
}

/**
 * Restores swept rows via `action: "undo"`. When called within the sweep's
 * delay window, queued GitHub writebacks are withdrawn before firing.
 */
export function useUndoBulk() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (vars: { ids: string[] }) =>
      fetchJson<BulkMutationBody>(
        "/api/notifications/bulk",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids: vars.ids, action: "undo" }),
          cache: "no-store",
        },
        BULK_TIMEOUT_MS
      ),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ["notifications"] });
      void client.invalidateQueries({ queryKey: queryKeys.repositories() });
    },
  });
}

export type ThreadSyncResult =
  | { gone: true }
  | { gone: false; item: Partial<InboxItem> & { id: string } };

/**
 * Repo-scoped done mutation: marks every pending notification of one or
 * more repositories matching the scope done in one request, including
 * quiet digests matching it. The server resolves the ids; the client names
 * the repositories and the scope, which is the inbox filters at the moment
 * the user asked (a confirmation keeps the scope it showed).
 */
export function useMarkRepoDone() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (vars: {
      repositoryIds: string[];
      scope: RepoBulkFilterScope;
      confirmed?: boolean;
    }) =>
      fetchJson<BulkMutationBody>(
        "/api/notifications/bulk",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(buildRepoBulkBody(vars.repositoryIds, "done", vars.scope)),
          cache: "no-store",
        },
        BULK_TIMEOUT_MS
      ),
    onMutate: async (vars) => {
      const previous = await updateNotificationCaches(client, (data, view) =>
        applyRepoDoneToCache(data, view, vars.repositoryIds, vars.scope, {
          confirmed: vars.confirmed,
        })
      );
      return { previous };
    },
    onError: (_error, _vars, context) => {
      restoreNotificationCaches(client, context?.previous);
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ["notifications"] });
      void client.invalidateQueries({ queryKey: queryKeys.repositories() });
    },
  });
}

/**
 * Repo-scoped read mutation: marks every unread notification of one or more
 * repositories matching the scope read in one request, including matching
 * quiet digests. Rows stay visible; only their read state changes.
 */
export function useMarkRepoRead() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (vars: { repositoryIds: string[]; scope: RepoBulkFilterScope }) =>
      fetchJson<BulkMutationBody>(
        "/api/notifications/bulk",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(buildRepoBulkBody(vars.repositoryIds, "read", vars.scope)),
          cache: "no-store",
        },
        BULK_TIMEOUT_MS
      ),
    onMutate: async (vars) => {
      const previous = await updateNotificationCaches(client, (data, view) =>
        applyRepoReadToCache(data, view, vars.repositoryIds, vars.scope)
      );
      return { previous };
    },
    onError: (_error, _vars, context) => {
      restoreNotificationCaches(client, context?.previous);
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
        const item = data.item;
        patchNotificationCaches(client, (cached) => mergeItemInCache(cached, id, item));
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

export interface RepoSyncResponse {
  now?: number;
  repositoryId?: string;
  fullName?: string;
  fresh?: boolean;
  reason?: unknown;
  retryable?: boolean;
  unreachable?: boolean;
  upserted?: number;
  markedDone?: number;
  subjectStatesUpdated?: number;
  queueDepth?: number;
}

/**
 * Per-repository force sync: pulls every notification for one repository
 * directly from GitHub without waiting on the global poll window, reconciles
 * remote-done threads and live PR/issue states, and tracks overlapping
 * per-repo syncs independently.
 */
export function useRepoSync() {
  const client = useQueryClient();
  const [syncingRepoIds, setSyncingRepoIds] = React.useState<Set<string>>(new Set());
  const inFlightRef = React.useRef<Set<string>>(new Set());
  const { mutateAsync } = useMutation({
    mutationFn: (vars: { id: string; deferRefresh?: boolean }) =>
      fetchJson<RepoSyncResponse>(
        `/api/repositories/${encodeURIComponent(vars.id)}/sync`,
        {
          method: "POST",
          cache: "no-store",
        },
        SYNC_TIMEOUT_MS
      ),
    onSettled: (data, _error, vars) => {
      if (vars.deferRefresh) return;
      void client.invalidateQueries({ queryKey: ["notifications"] });
      void client.invalidateQueries({ queryKey: queryKeys.repositories() });
      void client.invalidateQueries({ queryKey: ["thread"] });
      if (data?.fresh) {
        void client.invalidateQueries({ queryKey: queryKeys.rateLimits() });
      }
      if (data && data.fresh === false && data.reason === "auth") {
        void client.invalidateQueries({ queryKey: queryKeys.connection() });
        void client.invalidateQueries({ queryKey: queryKeys.settings() });
      }
    },
  });

  const syncRepo = React.useCallback(
    async (id: string, opts?: { deferRefresh?: boolean }): Promise<RepoSyncResponse | null> => {
      if (inFlightRef.current.has(id)) return null;
      inFlightRef.current.add(id);
      setSyncingRepoIds((prev) => new Set(prev).add(id));
      try {
        return await mutateAsync({ id, deferRefresh: opts?.deferRefresh });
      } finally {
        inFlightRef.current.delete(id);
        setSyncingRepoIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }
    },
    [mutateAsync]
  );

  return { syncRepo, syncingRepoIds, isPending: syncingRepoIds.size > 0 };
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
  opts?: { full?: boolean; auto?: boolean }
): Promise<SyncResponse | null> {
  const full = opts?.full === true;
  const auto = opts?.auto === true && !full;
  if (auto && useUIStore.getState().activeSyncRuns.length > 0) {
    return null;
  }
  const mode: SyncMode = full ? "full" : "refresh";
  const runId = useUIStore.getState().beginSync(mode);
  let ok = false;
  try {
    const data = await fetchJson<SyncResponse>(
      "/api/sync",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(full ? { full: true } : auto ? { auto: true } : {}),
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
        silent: auto,
      });
    } else {
      ok = true;
      useUIStore.getState().finishSync(runId, {
        mode,
        ok: true,
        error: null,
        pollSecs,
        silent: auto,
      });
    }
    return data;
  } catch {
    useUIStore.getState().finishSync(runId, {
      mode,
      ok: false,
      error: "Sync failed. Showing last loaded data.",
      silent: auto,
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
export function useSyncFlow(filters: InboxFilters, options?: { bucket?: InboxBucket }) {
  const client = useQueryClient();
  useSyncRequestConsumer();
  const notifQuery = useInfiniteNotifications(filters, { bucket: options?.bucket });
  const connectionQuery = useConnection();
  const syncing = useUIStore((s) => s.activeSyncRuns.length > 0);
  const pollSecs = useUIStore((s) => s.syncPollSecs);
  const syncError = useUIStore((s) => s.syncError);
  // No clock here: the poll-window countdown and "synced 2 mins ago" tick
  // inside leaf components (components/inbox/sync-status-controls.tsx), so
  // an idle inbox never re-renders its rows once a second.

  const refresh = React.useCallback(
    async (opts?: { full?: boolean; auto?: boolean }) => {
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
  const serverNow =
    typeof notifQuery.data?.now === "number" ? notifQuery.data.now : null;
  const fetchedAt =
    typeof notifQuery.data?.receivedAt === "number"
      ? notifQuery.data.receivedAt
      : notifQuery.dataUpdatedAt > 0
        ? notifQuery.dataUpdatedAt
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
    serverNow,
    fetchedAt,
    stale,
    syncError,
    conn,
  };
}

export interface RepositoryPatch {
  rhythm?: string;
  snoozedUntil?: number | null;
  pinned?: boolean;
  dismissWoke?: boolean;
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
          repositories: previous.repositories.map((repo) => {
            if (repo.id !== vars.id) return repo;
            const { dismissWoke, ...fields } = vars.patch;
            const next = { ...repo, ...fields };
            if (dismissWoke === true && repo.isWoke) {
              next.isWoke = false;
              next.wokeAt = null;
              next.snoozedUntil = null;
            } else if (vars.patch.snoozedUntil !== undefined) {
              next.isWoke = false;
              next.wokeAt = null;
            }
            return next;
          }),
        });
      }
      let previousWoke: Array<[QueryKey, RepoWokeSnapshot]> | undefined;
      if (vars.patch.dismissWoke === true) {
        await client.cancelQueries({ queryKey: ["notifications"] });
        previousWoke = [];
        for (const [notifKey, data] of client.getQueriesData<NotificationsCache>({
          queryKey: ["notifications"],
        })) {
          if (!data || !filtersOfKey(notifKey)) continue;
          const snap = snapshotRepoWokeInCache(data, vars.id);
          if (snap) {
            previousWoke.push([notifKey, snap]);
            client.setQueryData<NotificationsCache>(notifKey, clearRepoWokeInCache(data, vars.id));
          }
        }
      }
      return { before, previousWoke };
    },
    onError: (_error, vars, context) => {
      // Restore only this repository, so a failure cannot undo the
      // optimistic change of a sibling updated at the same time.
      const before = context?.before;
      if (before) {
        client.setQueryData<RepositoriesResponse>(key, (old) =>
          old
            ? {
                ...old,
                repositories: old.repositories.map((repo) => (repo.id === vars.id ? before : repo)),
              }
            : old
        );
      }
      for (const [notifKey, snap] of context?.previousWoke ?? []) {
        client.setQueryData<NotificationsCache>(notifKey, (old) =>
          old ? restoreRepoWokeInCache(old, vars.id, snap) : old
        );
      }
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

export type QueueRefetchInterval =
  | number
  | false
  | ((data: QueueResponse | undefined) => number | false);

export function useQueue(options?: {
  enabled?: boolean;
  refetchIntervalMs?: QueueRefetchInterval;
}) {
  const interval = options?.refetchIntervalMs;
  return useQuery({
    queryKey: queryKeys.queue(),
    queryFn: () =>
      fetchJson<QueueResponse>("/api/queue", { cache: "no-store" }),
    enabled: options?.enabled,
    refetchInterval:
      typeof interval === "function"
        ? (q) => interval(q.state.data)
        : (interval ?? false),
  });
}

/** Adaptive fallback polling cadence while queue rows are pending. */
export const QUEUE_FALLBACK_ACTIVE_POLL_MS = 2_000;
/** Adaptive fallback polling cadence while the queue is empty. */
export const QUEUE_FALLBACK_IDLE_POLL_MS = 15_000;
/** Bounded SSE reconnect backoff sequence (capped at 5 seconds). */
export const QUEUE_SSE_RECONNECT_DELAYS_MS = [2_000, 4_000, 5_000] as const;
/** Max wait for the first SSE snapshot before falling back to polling. */
export const QUEUE_SSE_HANDSHAKE_TIMEOUT_MS = 5_000;

export type LiveQueueMode = "idle" | "connecting" | "live" | "polling";

function isQueueResponse(value: unknown): value is QueueResponse {
  if (typeof value !== "object" || value === null) return false;
  const rec = value as Record<string, unknown>;
  if (!Array.isArray(rec.items)) return false;
  if (typeof rec.fetchedAt !== "number") return false;
  if (typeof rec.health !== "object" || rec.health === null) return false;
  const health = rec.health as Record<string, unknown>;
  return typeof health.depth === "number" && typeof health.oldestAgeMs === "number";
}

function adaptiveQueuePollInterval(data: QueueResponse | undefined): number {
  return (data?.health.depth ?? 0) > 0
    ? QUEUE_FALLBACK_ACTIVE_POLL_MS
    : QUEUE_FALLBACK_IDLE_POLL_MS;
}

function isDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

/**
 * Live queue subscription for `/event-queue`. Writes incoming SSE snapshots
 * straight into the TanStack Query `queryKeys.queue()` cache so the viewer
 * stays synchronized without polling while SSE is connected, falls back
 * automatically to adaptive short polling with bounded reconnect backoff if
 * SSE is unavailable or drops, and suspends connections while the tab is hidden.
 */
export function useLiveQueue(options?: { enabled?: boolean }) {
  const enabled = options?.enabled ?? true;
  const client = useQueryClient();
  const [mode, setMode] = React.useState<LiveQueueMode>("idle");
  const [visible, setVisible] = React.useState<boolean>(isDocumentVisible);

  const query = useQueue({
    enabled,
    refetchIntervalMs:
      enabled && visible && mode === "polling" ? adaptiveQueuePollInterval : false,
  });

  const refetchRef = React.useRef(query.refetch);
  refetchRef.current = query.refetch;
  const needsFallbackRefetchRef = React.useRef(false);

  React.useEffect(() => {
    if (!enabled || typeof document === "undefined") return;
    let wasVisible = isDocumentVisible();
    setVisible(wasVisible);
    const onVisibility = () => {
      const nowVisible = isDocumentVisible();
      setVisible(nowVisible);
      if (nowVisible && !wasVisible) {
        if (typeof EventSource !== "function") {
          void refetchRef.current();
        } else {
          needsFallbackRefetchRef.current = true;
        }
      }
      wasVisible = nowVisible;
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled]);

  React.useEffect(() => {
    if (!enabled) {
      needsFallbackRefetchRef.current = false;
    }
    if (!enabled || !visible) {
      setMode("idle");
      return;
    }

    if (typeof EventSource !== "function") {
      setMode("polling");
      return;
    }

    let disposed = false;
    let es: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
    let retryIndex = 0;
    let pollingActive = false;

    const clearReconnect = () => {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const clearHandshake = () => {
      if (handshakeTimer !== null) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
    };

    const onSnapshot = (event: Event) => {
      if (disposed) return;
      const raw = (event as MessageEvent).data;
      if (typeof raw !== "string") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return;
      }
      if (!isQueueResponse(parsed)) return;
      retryIndex = 0;
      pollingActive = false;
      clearReconnect();
      clearHandshake();
      needsFallbackRefetchRef.current = true;
      void client.cancelQueries(
        { queryKey: queryKeys.queue(), exact: true },
        { revert: true, silent: true }
      );
      client.setQueryData<QueueResponse>(queryKeys.queue(), parsed);
      setMode("live");
    };

    const closeSource = () => {
      clearHandshake();
      if (!es) return;
      es.removeEventListener("snapshot", onSnapshot);
      es.onerror = null;
      es.close();
      es = null;
    };

    const scheduleReconnect = () => {
      if (disposed || reconnectTimer !== null) return;
      const delay =
        QUEUE_SSE_RECONNECT_DELAYS_MS[
          Math.min(retryIndex, QUEUE_SSE_RECONNECT_DELAYS_MS.length - 1)
        ]!;
      retryIndex += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    };

    const onError = () => {
      if (disposed) return;
      closeSource();
      pollingActive = true;
      setMode("polling");
      if (needsFallbackRefetchRef.current) {
        needsFallbackRefetchRef.current = false;
        void refetchRef.current();
      }
      scheduleReconnect();
    };

    const connect = () => {
      if (disposed) return;
      closeSource();
      const source = new EventSource("/api/queue/stream");
      es = source;
      source.addEventListener("snapshot", onSnapshot);
      source.onerror = onError;
      handshakeTimer = setTimeout(() => {
        handshakeTimer = null;
        if (disposed || es !== source) return;
        if (!pollingActive) {
          needsFallbackRefetchRef.current = true;
        }
        onError();
      }, QUEUE_SSE_HANDSHAKE_TIMEOUT_MS);
    };

    setMode("connecting");
    connect();

    return () => {
      disposed = true;
      clearReconnect();
      closeSource();
    };
  }, [client, enabled, visible]);

  return { query, mode };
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
