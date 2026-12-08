# Data Model: UI Responsiveness and End-to-End Performance

**Feature**: [spec.md](spec.md) | **Plan**: [plan.md](plan.md) | **Date**: 2026-12-06

No table columns are added or removed. Changes to persistent storage consist strictly of SQLite runtime PRAGMAs, composite and unique indexes, and an idempotent pre-index deduplication step in `db/ensure-schema.ts`. Ephemeral caches and pagination cursors stay strictly in memory or query parameters.

---

## 1. SQLite Persistent Entities & Index Additions

### Runtime PRAGMAs (applied on open in `db/ensure-schema.ts`, `db/client.ts`, and `tests/support/db-client.node.ts`)

| PRAGMA | Value | Purpose |
| --- | --- | --- |
| `journal_mode` | `WAL` | Concurrent readers during background sync writes (existing) |
| `busy_timeout` | `5000` | Wait up to 5 s on write contention instead of throwing `SQLITE_BUSY` after 0.38 ms |
| `synchronous` | `NORMAL` | Safe WAL durability without redundant full-sync stalls on transaction commits |

### `notifications` Table (existing columns, new composite indexes)

Existing columns remain unchanged: `id` (PK), `repository_id` (FK -> `repositories.id`), `subject`, `subject_type`, `subject_state`, `reason`, `pr_merged`, `created_at`, `github_updated_at`, `is_read`, `is_done`, `local_unread`, `source_url`.

| Index Name | Columns | Covers |
| --- | --- | --- |
| `notifications_repo_idx` *(existing)* | `(repository_id)` | Single-repo lookups |
| `notifications_done_idx` *(existing)* | `(is_done)` | Legacy state scans |
| `notifications_done_created_idx` *(new)* | `(is_done, created_at DESC, id DESC)` | Default unread/done paginated `ORDER BY created_at DESC, id DESC` without filesort |
| `notifications_repo_done_created_idx` *(new)* | `(repository_id, is_done, created_at DESC, id DESC)` | Repo-filtered paginated inbox & repo-wide Done ID resolution |
| `notifications_created_idx` *(new)* | `(created_at DESC, id DESC)` | Every-state paginated inbox and the command palette, without filesort |
| `notifications_facets_idx` *(new)* | `(is_done, repository_id, reason, is_read, created_at, subject_type, subject_state, pr_merged, id)` | Covering index for the full-backlog facets: one pass, no table rows, no join |

`notifications_repo_read_idx` on `(repository_id, is_read)` was planned for the repo-wide `readable` count. That count went away when repo done and read became filter-scoped, so the index is not created and an existing one is dropped.

### `muted_subjects` Table (existing columns, new uniqueness constraint)

Existing columns remain unchanged: `repository_id` (`TEXT NOT NULL`), `subject` (`TEXT NOT NULL`).

| Index Name | Columns | Constraint & Upgrade Migration |
| --- | --- | --- |
| `muted_subjects_repo_subject_uniq` *(new)* | `(repository_id, subject)` | `UNIQUE`. Fixes latent bug where `.onConflictDoNothing()` silently inserted duplicate rows. |

**Idempotent Upgrade Rule in `db/ensure-schema.ts`**:
Before executing `CREATE UNIQUE INDEX IF NOT EXISTS muted_subjects_repo_subject_uniq ON muted_subjects (repository_id, subject)`, run:

```sql
DELETE FROM muted_subjects
WHERE rowid NOT IN (
  SELECT MIN(rowid) FROM muted_subjects GROUP BY repository_id, subject
);
```

This guarantees existing databases with historical duplicates migrate safely on boot with zero data loss and zero manual intervention.

### `writeback_queue`, `repositories`, `sync_state`, `contribution_days`

Schema definitions remain unchanged. All multi-row writes to `notifications`, `repositories`, `writeback_queue`, `muted_subjects`, `sync_state`, and `contribution_days` execute inside explicit SQLite transactions.

---

## 2. Pagination Cursor Model (`GET /api/notifications`)

Keyset pagination replaces unpaginated full-table array transfer while remaining stable when concurrent triage removes or updates rows on earlier pages.

### `NotificationCursor`

| Field | Type | Validation / Invariant |
| --- | --- | --- |
| `createdAt` | `number` (integer epoch ms) | Finite safe integer matching `notifications.created_at` |
| `id` | `string` | Non-empty `notifications.id` tie-breaker for equal `created_at` values |

- **Wire format**: URL-safe Base64 (`base64url`) encoding of compact JSON `{"c":<createdAt>,"i":"<id>"}`.
- **SQL Predicate (descending order)**:
  `(n.created_at < :createdAt) OR (n.created_at = :createdAt AND n.id < :id)` paired with `ORDER BY n.created_at DESC, n.id DESC`.
- **Malformed cursor handling**: Treated as HTTP `400` with `{ error: "invalid cursor" }` (never silently returning wrong rows).

---

## 3. Ephemeral Server In-Memory Cache Entities (Process-Local, Never Persisted)

All caches live strictly in process memory, never touch disk, and expose explicit clear helpers for deterministic unit/integration test isolation.

### `TokenCacheEntry` (`lib/github.ts`)

| Field | Type | Lifecycle & Safety Rules |
| --- | --- | --- |
| `token` | `string \| null` | Cached result of `gh auth token` CLI fallback only |
| `expiresAt` | `number` | `now + 60_000` (60 s TTL) |
| `inflight` | `Promise<string \| null> \| null` | Deduplicates simultaneous `gh auth token` spawns |

- **Bypass rules**: Env vars (`GHN_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`) are always evaluated first on every call and never cached. Empty `GHN_TOKEN=""` immediately returns `null` without consulting cache or CLI.
- **Invalidation**: Cleared immediately on any GitHub HTTP `401` or auth `403`, cleared on explicit `POST /api/sync` refresh when auth fails, and resettable via exported `clearTokenCache()`.

### `ConnectionProbeCache` (`lib/github.ts` / `app/api/connection/route.ts`)

| Field | Type | Lifecycle & Safety Rules |
| --- | --- | --- |
| `key` | `string` | Non-reversible hash of `(apiBase, token)` (raw token never stored in cache key) |
| `connected` | `boolean` | Last probe outcome |
| `viewerLogin` | `string \| null` | Authenticated GitHub login |
| `reason` | `SyncFailureReason \| undefined` | Failure classification when disconnected |
| `expiresAt` | `number` | `now + 60_000` for connected results (short 5 s or uncached on failure so recovery is fast) |

- **Bypass rules**: `POST /api/sync` and `/api/connection?fresh=1` bypass the cache; any GitHub HTTP `401` invalidates it immediately.

### `WorktreeSlugCache` (`lib/config.ts`)

- `Map<string, string | null>` keyed by `${cwd}\0${env.GIT_DIR ?? ""}\0${env.GIT_WORK_TREE ?? ""}`.
- Valid for process lifetime (a running server checkout does not change its git worktree topology); resettable via exported `clearWorktreeSlugCache()` in unit tests.

### `ThreadPreviewCache` (`app/api/thread/route.ts`)

| Field | Type | Lifecycle & Safety Rules |
| --- | --- | --- |
| `key` | `string` | `${apiBase}\0${notificationId}` |
| `payload` | `ThreadDetailsResponse` | Successful `200` preview payload only (errors are never cached) |
| `expiresAt` | `number` | `now + 60_000` (60 s TTL) |

- **Capacity**: Bounded LRU of `100` entries (oldest evicted on insert).
- **Invalidation**: Entry deleted immediately by `POST /api/thread/sync` for that `id`; resettable via exported `clearThreadCache()` in integration tests.

---

## 4. Client UI State Models (Page-Local, Never in Global Store for Records)

### `SharedMenuState` (hoisted in `NotificationList` & `FilterSidebar`)

- **Inbox item menu** (1 instance per `NotificationList`):
  `{ item: InboxItem; anchor: { x: number; y: number } | null; triggerEl: HTMLButtonElement | null } | null`
- **Repository menu** (1 instance per `FilterSidebar` / `DigestSection`):
  `{ kind: "single"; repo: RepoFacet; anchor: { x: number; y: number } | null; triggerEl: HTMLButtonElement | null } | { kind: "bulk"; anchorId: string; anchor: { x: number; y: number } | null; triggerEl: HTMLButtonElement | null } | null`

### `InfiniteInboxViewState` (`app/page.tsx` & `lib/queries.ts`)

- **Query data shape**: TanStack `InfiniteData<NotificationsResponse, string | null>` keyed by `queryKeys.notifications(filters)`.
- **Derived view**:
  - `pages[0]` supplies authoritative `facets`, `collapsedSection`, `totalCount`, `lastSyncAt`, `stale`, `queueDepth`.
  - `serverList` flattens deduplicated `pages.flatMap(p => p.mainFlow)`.
  - `hasMore` mirrors `hasNextPage` (`pages.at(-1)?.hasMore === true`).
  - Optimistic updates (`applyOptimisticList` / `applyRepoAction`) map across every loaded page in the infinite cache entry and decrement `totalCount` / `facets` consistently.
  - While `isPlaceholderData` is true during a filter transition, `NotificationList` remains mounted showing the previous view's rows until the new view's page 0 arrives, eliminating `<LoadingInbox />` unmounts.

### Write-Back Intent State Transitions

```text
[User Action: done | read | unsubscribe]
   │
   ▼  (1 atomic SQLite transaction, < 2 ms)
[Local DB Updated + writeback_queue Row Inserted] ──► HTTP 200 (remote: "background")
   │
   ├──► (User marks unread before drain) ──► [Local DB Reset + Queue Row Deleted] ──► Drain Skips Row
   │
   ▼  (after() / detached drainWritebacks, concurrency = 4)
[GitHub API Call]
   ├── 2xx / 404 / 410 ──► [Queue Row Deleted]
   └── 401 / 403 / 429 / 5xx / timeout ──► [attempts += 1, last_error recorded] ──► Persisted Banner + Next Sync Retry
```
