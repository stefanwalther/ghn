# Storage, Query Plan, and Route Contracts

**Feature**: [spec.md](../spec.md) | **Plan**: [plan.md](../plan.md) | **Date**: 2026-12-09

All HTTP response schemas remain 100% backward-compatible with existing clients and tests. This document specifies the storage, query-plan, transaction, and behavioral contracts that each route and helper must satisfy.

---

## 1. Connection & Schema Contract (`db/ensure-schema.ts`, `db/schema.ts`, `db/tx.ts`)

### `configureConnection(sqlite)`
Must execute on every open in both production (`bun:sqlite`) and integration tests (`node:sqlite`):
- `PRAGMA busy_timeout = 5000;` (first, so WAL setup waits on locks)
- `PRAGMA journal_mode = WAL;`
- `PRAGMA synchronous = NORMAL;`
- `PRAGMA wal_autocheckpoint = 250;`
- `PRAGMA temp_store = MEMORY;`

### `ensureSchema(sqlite)` Index Reconciliation
Must leave every new or upgraded database with:
- `repositories`: **no** `repositories_rhythm_idx` (`DROP INDEX IF EXISTS repositories_rhythm_idx;`)
- `writeback_queue`:
  - `writeback_queue_thread_action_idx` on `(thread_id, action)`
  - `writeback_queue_created_idx` on `(created_at, id)`
  - `writeback_queue_failed_idx` on `(id) WHERE attempts > 0 OR last_error IS NOT NULL`
- `notifications`: existing 4 composite indexes unchanged (`notifications_done_created_idx`, `notifications_repo_done_created_idx`, `notifications_created_idx`, `notifications_facets_idx`)
- `muted_subjects`: `muted_subjects_repo_subject_uniq` unchanged

### `readTransaction<T>(db: Db, work: (tx: Tx) => T): T` (`db/tx.ts`)
- Executes `work(tx)` inside `db.transaction(..., { behavior: "deferred" })`.
- Refuses thenable return values with `TypeError("readTransaction callbacks must be synchronous")`, matching `writeTransaction`.
- Never blocks concurrent writers or other readers in WAL mode; rolls back cleanly if `work` throws.

### `checkpointWalNonBlocking(db: Db, opts?: WalCheckpointOptions): boolean` (`db/tx.ts`)
- Runs `PRAGMA wal_checkpoint(PASSIVE)` first and checks `busy !== 0` before interpreting negative counters (`log < 0 || checkpointed < 0`). Checkpoint-lock contention (`{ busy: 1, log: -1, checkpointed: -1 }`) is treated as blocked so retries continue; non-WAL mode (`{ busy: 0, log: -1, checkpointed: -1 }`) returns `false` without scheduling retries; an empty WAL (`busy === 0 && log === 0`) clears any pending retry timer and returns `true`.
- When all frames are checkpointed (`busy === 0 && checkpointed === log > 0`), runs `PRAGMA wal_checkpoint(TRUNCATE)` under a temporary `PRAGMA busy_timeout = 0` and restores `PRAGMA busy_timeout = 5000` in `finally`, truncating `-wal` to 0 bytes without blocking concurrent readers. While the connection remains open, SQLite retains a live 32 KB `-shm` file, so total settled footprint (`db + -wal + -shm`) stays within 1.25x for databases where that 32 KB `-shm` sidecar fits within the 0.25x headroom (verified in `sqlite-concurrency.test.ts` on the ~350 KB fixture and typical >= 0.4 MB workspaces).
- By default (`opts.retry !== false`), when an active reader or checkpoint lock prevents full truncation (`busy !== 0 || checkpointed < log`), schedules a deduplicated `unref()`-ed retry with capped exponential backoff (default `retryDelayMs = 100`, doubling up to default `maxRetryDelayMs = 5000`) that keeps retrying while the connection stays open and stops automatically once truncation succeeds or the handle closes. Setting `opts.retry = false` returns `false` without scheduling a new retry, and `opts.retryDelayMs` / `opts.maxRetryDelayMs` override the default backoff delays.
- Invoked after sync completion (`POST /api/sync`) and after writeback drains (`drainWritebacks`, `drainQueue`) that committed mutations.

---

## 2. Queue Health & Queue List Contract (`lib/queue.ts`, `app/api/queue/**`)

### `GET /api/queue/health`
- **HTTP response** (unchanged): `{ depth: number, oldestAgeMs: number, fetchedAt: number }` with `Cache-Control: no-store`.
- **Backing helper**: `queueHealthSummary(db, now)` runs **one** SQL query:
  `SELECT count(*) AS depth, min(created_at) AS oldest FROM writeback_queue`
- **Plan invariant**: `SCAN writeback_queue USING COVERING INDEX writeback_queue_created_idx` with zero `TEMP B-TREE` and zero `GROUP BY`.

### `GET /api/queue` & `POST /api/sync` (`queueHealth(db, now)`)
- **HTTP response** (unchanged): `GET /api/queue` returns `{ items, health: { depth, oldestAgeMs, reasonBreakdown }, fetchedAt }`.
- **`queueHealth(db, now)`**: Executes **one** SQL query:
  `SELECT last_error, count(*) AS value, min(created_at) AS oldest FROM writeback_queue GROUP BY last_error`
  When 0 rows return, returns `{ depth: 0, oldestAgeMs: 0, reasonBreakdown: {} }`. Otherwise sums `value` into `depth`, takes the minimum `oldest` across groups for `oldestAgeMs = Math.max(0, now - minOldest)`, and maps `last_error ?? "unknown"` to `value`.
- **`GET /api/queue` list plan invariant**: `ORDER BY created_at ASC, id ASC LIMIT 500` uses `SCAN writeback_queue USING INDEX writeback_queue_created_idx` with zero `TEMP B-TREE FOR ORDER BY`.

### `failedWritebackDepth(db)` (called on every `GET /api/notifications`)
- **Query** (unchanged semantics): `SELECT count(*) FROM writeback_queue WHERE attempts > 0 OR last_error IS NOT NULL`.
- **Plan invariant**: `SCAN writeback_queue USING INDEX writeback_queue_failed_idx` (partial index). When all rows have `attempts = 0 AND last_error IS NULL`, scans 0 entries.

### `drainWritebacks(db, token, ids, action, concurrency = 4)`
- **Return shape** (unchanged): `{ succeeded: number, failed: number, skipped: number }`.
- **Rate-limit cutoff**: Shares a `rateLimited` boolean across workers. Once any remote call returns `{ ok: false, reason: "rate_limited" }`, workers stop claiming subsequent `ids` immediately. Unclaimed rows stay untouched in `writeback_queue` (zero remote calls, zero `attempts` increment).
- **Batched commits**: Buffers completed outcomes (`succeeded`, `terminal`, `failed`) and flushes them in a single `writeTransaction` whenever the buffer reaches `DRAIN_COMMIT_BATCH` (`200`) and once unconditionally in `finally` at drain completion or rate-limit stop.
- **Withdrawal & ABA safety**: Re-checks pending row IDs via `writeback_queue_thread_action_idx` before dispatching each remote call; deletes strictly by those pre-checked `id` values inside the flush transaction.

---

## 3. Bulk Triage Scope Contract (`app/api/notifications/bulk/route.ts`)

### `POST /api/notifications/bulk` (Repo-Scoped `repositoryId` / `repositoryIds`)
- **HTTP request & response** (unchanged): accepts `{ repositoryId | repositoryIds, action: "done" | "read", states?, types?, ages? }` and returns `{ updated, action, repositoryId | repositoryIds, remote?: "background", queued? }`.
- **SQL-backed `actionableIds`**:
  - Selects only `notifications.id`.
  - Applies `inArray(notifications.repositoryId, repositoryIds)`, `action === "read" ? eq(notifications.isRead, 0) : eq(notifications.isDone, 0)`, `stateCondition(scope.states)`, `typeCondition(scope.types)`, and `ageCondition(scope.ages, now)` directly in SQL (using the single `now = nowMs()` captured for the request).
  - **Plan invariant** (default open scope `states: ["unread"]` or `states: ["done"]`, for both `action: "done"` and `action: "read"`): `SEARCH notifications USING COVERING INDEX notifications_facets_idx (is_done=? AND repository_id=?)` with zero table row lookups.
- **ID-list validation**: `existing` lookup chunks `ids` with `chunkIds(ids)` inside a read loop (matching `updateChunked` and `enqueueWritebacksSync`), returning `422` if total matched rows !== `ids.length`.

---

## 4. Inbox Query Contract (`lib/notifications-query.ts`, `app/api/notifications/route.ts`)

### `readInboxPage(db, query, page)`
- **Return shape** (unchanged): `Promise<InboxPage>`.
- **Snapshot consistency**: Runs `repositories` load, `inboxFacetQuery`, conditional `inboxQuietOrderQuery`, and conditional `inboxPageQuery` inside one `readTransaction(db, (tx) => ...)`.
- **Zero-match skip**: When `totalCount === 0`, skips `inboxPageQuery` completely and returns `mainFlow: [], hasMore: false, nextCursor: null`.

### `inboxFacetQuery(db, query)`
- Evaluates `ageCondition(filters.ages, now, { suppressIndex: true })` so each timestamp bound uses unary `+created_at` (`+notifications.created_at >= ?` / `< ?`).
- **Plan invariant** (including `age=7d`, `type=pull_request&age=7d`, default open, `state=done`, `state=all`): `USING COVERING INDEX notifications_facets_idx` with zero `repositories` join and zero `TEMP B-TREE FOR GROUP BY`.

### `inboxQuietOrderQuery(db, query, quietRepositoryIds)`
- **Type-unfiltered (`query.filters.types.length === 0`)**: Uses correlated scalar `LIMIT 1` subquery per quiet repository over `repositories`:
  ```sql
  SELECT r.id AS repositoryId,
    (SELECT printf('%020d', n.created_at) || n.id
     FROM notifications n
     WHERE n.repository_id = r.id AND n.is_done = 0 [AND ageCondition]
     ORDER BY n.created_at DESC, n.id DESC
     LIMIT 1) AS newest
  FROM repositories r
  WHERE r.id IN (...)
  ```
  - **Plan invariant**: `CORRELATED SCALAR SUBQUERY` with `SEARCH n USING COVERING INDEX notifications_repo_done_created_idx (repository_id=? AND is_done=?)`.
- **Type-filtered (`query.filters.types.length > 0`)**: Keeps `GROUP BY n.repository_id` with `max(printf('%020d', n.created_at) || n.id)` over `COVERING INDEX notifications_facets_idx (is_done=? AND repository_id=?)`.
- *Note on existing tests*: Update `tests/integration/notifications-route.test.ts` ("the quiet order query plan") to verify both the type-unfiltered covering `notifications_repo_done_created_idx` scalar plan and the type-filtered covering `notifications_facets_idx` plan.

### `inboxPageQuery` Open-View Fast Path
- Accepts optional precomputed `quietRepositoryIds` for open-only views (`is_done = 0` without `done`), or uses a dedicated internal open-page builder called by `readInboxPage`:
  - Omits `LEFT JOIN repositories` and `placementMain(now)`.
  - Excludes `quietRepositoryIds` via `notInArray(n.repositoryId, quietRepositoryIds)` when `filters.repos` is empty and `quietRepositoryIds.length > 0`, or intersects `filters.repos` with non-quiet repositories when `filters.repos` is non-empty.
  - Hydrates `knownRepository`, `repositoryName`, `rhythm`, and `lastPromotedAt` in JS from `reposById` loaded in the same `readTransaction`.
  - Orphan notifications (missing from `repositories`) are absent from `quietRepositoryIds` and remain in main flow identically to `placementMain`.
- Existing standalone `inboxPageQuery(db, query, page)` signature and query plans remain intact for direct callers and `state=done` / `state=all`.

---

## 5. Sync, Retries, and Contributions Contracts (`lib/sync.ts`, `lib/subject-retries.ts`, `lib/subject-states.ts`, `app/api/sync/route.ts`, `app/api/contributions/route.ts`)

### Batched `sync_state` Bookkeeping (`lib/sync.ts`)
- `readSyncStates(db, keys)`: single `SELECT key, value FROM sync_state WHERE key IN (...)` returning `Map<string, string>`. Used by `readSyncStatus` and `POST /api/sync`.
- `writeSyncStates(db, entries)`: single `writeTransaction` batching `INSERT ... ON CONFLICT(key) DO UPDATE SET value = excluded.value`. Used by `POST /api/sync` when persisting `pollIntervalSecs`, `lastModified`, `viewerLogin`, and `lastSyncAt`.

### Prefix-Range Lookups & Batched Retry Reconciliation
- `readSubjectRetries` (`lib/subject-retries.ts`) and `readPendingThreadChecks` (`lib/subject-states.ts`): use `GLOB 'subjectRetry:*'` and `GLOB 'threadCheck:*'`.
  - **Plan invariant**: `SEARCH sync_state USING INDEX sqlite_autoindex_sync_state_1 (key>? AND key<?)` (zero `SCAN sync_state`).
- `retryPendingSubjects` (`lib/subject-retries.ts`):
  - Pre-fetches candidate notification rows in chunks (`chunkIds`) instead of per-entry `SELECT`s.
  - Batches stale `sync_state` deletes and `githubUpdatedAt` backfills inside one `writeTransaction`.

### SQL-Side Maintenance Queries
- `pruneEmptyRepositories(db)`: single `DELETE FROM repositories WHERE NOT EXISTS (SELECT 1 FROM notifications WHERE notifications.repository_id = repositories.id) RETURNING id`.
- `migrateSeedToLive(db)`: single `DELETE FROM notifications WHERE id GLOB 'n_*' RETURNING id` (PK range seek).
- `backfillDueDates(db, now)`: queries `WHERE rhythm != 'immediate' AND next_due_at IS NULL` and commits updates in one `writeTransaction` (0 writes when already populated).
- `refreshUnreachableFlags` (`app/api/sync/route.ts`): `SELECT DISTINCT repository_id FROM notifications WHERE is_done = 0 AND id NOT GLOB 'n_*'` (uses covering index `notifications_facets_idx`).
- `applyRemoteDone(db, seenIds, queuedThreadIds)`: selects `{ id }` with `WHERE is_done = 0 AND local_unread = 0` and commits chunked `UPDATE`s inside one `writeTransaction`.
- `reapplyPendingReads(db)`: selects `{ threadId }` from `writeback_queue WHERE action = 'read'` and commits chunked `UPDATE`s inside one `writeTransaction`.
- `POST /api/sync` post-drain heal (`app/api/sync/route.ts`): executes chunked `doneIds` and `readIds` updates inside one `writeTransaction`.

### Date-Bounded Contributions Read (`app/api/contributions/route.ts`)
- `GET /api/contributions?days=N`: queries `contribution_days` with `WHERE date >= dates[0] AND date <= dates[dates.length - 1]`.
- **Plan invariant**: `SEARCH contribution_days USING INDEX sqlite_autoindex_contribution_days_1 (date>=? AND date<=?)` (zero full-table `SCAN contribution_days`).
