# Phase 0 Research: Local Storage Performance and Footprint Optimization

**Feature**: [spec.md](spec.md) | **Date**: 2026-12-09

Every technical decision below is grounded in direct inspection of the codebase on `main` (`v0.18.1`, after PR #175 and PR #176), observed usage patterns from local server logs and workspace SQLite databases, `EXPLAIN QUERY PLAN` output on both `bun:sqlite` (SQLite 3.51.0) and `node:sqlite` (SQLite 3.50.4), and reproducible offline benchmarks up to 25,000 notifications.

---

## Verified Baseline Summary

Real local workspace usage differs from earlier synthetic benchmarks (which modeled 100% open notifications and an empty queue) in four structural ways:

- **Completed-row skew**: Real databases grow to ~87% `is_done = 1`, with ~58% of all rows having `is_done = 1` and `is_read = 0` because marking a notification done does not flip `is_read`.
- **Quiet-digest skew**: Up to ~70% of open notifications can belong to quiet weekly repositories that are not yet due.
- **Traffic mix**: Recurring `GET /api/queue/health` polling (every 15 s) is the highest-frequency endpoint (~3x `GET /api/notifications`), and ~70% of `GET /api/notifications` requests are repository-filtered (including multi-repo selections of up to 7 repositories and frequent zero-match views).
- **WAL growth**: Local workspace databases carried 2.2 to 3.0 MB `-wal` files (546 to 732 frames) alongside 0.4 to 1.0 MB main database files (2.3x to 7.1x bloat), paired with 400+ rate-limited rows in `writeback_queue`.

Measured baseline versus target on realistic skewed datasets (3,000 rows with 87% done / 413 queued rows; exploratory 25,000 rows with 90% done / 150 repos / 45 quiet weekly repos; and the repeatable `benchSkewed` 25,000-row / 90% done / 60% done-unread / 40 repos / 25 quiet fixture in `scripts/perf/bench-sqlite.ts`):

| Operation | Baseline (`v0.18.1`) | Measured Optimized | Target (`spec.md`) |
| --- | ---: | ---: | --- |
| 413 `drainWritebacks` updates (time / WAL) | 4.1 ms / 1,662 KB | 1.0 ms / 20 to 72.5 KB | < 100 KB WAL (`SC-001`) |
| 413 autocommit writes under `wal_autocheckpoint` | 2,035.9 KB (`1000`) | 32.0 KB (`250`) | <= 1.25x DB size (`SC-001`) |
| `actionableIds` (`read`, 5 repos @ 25k / 90% done) | 3.900 ms | 0.083 ms (47x) | < 1 ms (`SC-003`) |
| `GET /api/queue/health` (413 queued rows) | 0.048 ms (3 scans) | 0.009 ms (1 pass, 5.3x) | < 0.5 ms (`SC-004`) |
| `GET /api/queue` (413 queued rows) | 0.121 ms (temp sort) | 0.064 ms (index scan, 1.9x) | No temp B-tree (`SC-004`) |
| `failedWritebackDepth` (413 fresh rows, 0 failed) | 0.008 ms (table scan) | 0.0006 ms (partial idx, 13x) | < 0.1 ms (`SC-004`) |
| `inboxQuietOrderQuery` (933 quiet rows / 25k) | 0.158 ms / 0.270 ms | 0.016 ms / 0.038 ms (7-10x) | < 0.5 ms (`SC-005`) |
| `inboxPageQuery` (70% quiet open @ 25k `benchSkewed`, 40 repos / 25 quiet) | 0.438 ms (legacy join) | 0.289 ms (join-free, 32-34% faster) | >= 20% faster (`SC-005`) |
| `inboxFacetQuery` (`age=7d` @ 25k / 90% done) | 0.997 ms (table + sort) | 0.415 ms (covering idx, 2.4x) | < 1 ms (`SC-006`) |
| `readInboxPage` (7-repo multi-select @ 25k `benchSkewed`, 40 repos / 25 quiet) | 1.129 ms (complete legacy reader) | 0.937 ms (snapshot + join-free, no `ANALYZE`) | <= baseline (`SC-006`) |
| `pruneEmptyRepositories` (@ 25k rows) | 1.272 ms (all rows in JS) | 0.055 ms (`NOT EXISTS`, 23x) | >= 10x faster (`SC-007`) |
| `migrateSeedToLive` (@ 25k rows) | 1.209 ms (all IDs in JS) | 0.002 ms (`GLOB`, PK seek) | < 1 ms (`SC-007`) |

---

## Decision 1: Rate-Limit Cutoff and Batched Commits in `drainWritebacks`

- **Decision**: Refactor `drainWritebacks` in `lib/queue.ts` to mirror `drainQueue`'s shared `rateLimited` early-stop flag and flush queue deletions and failure updates in bounded `writeTransaction` batches (`DRAIN_COMMIT_BATCH = 100` outcomes, plus a final flush on completion or `rate_limited`), while keeping a lightweight pre-dispatch check per thread so withdrawn intents (`mark unread`) are never pushed remotely and deletions target only the exact `writeback_queue.id` rows inspected before the HTTP call.
- **Rationale**: Currently `drainWritebacks` executes one `SELECT` and one autocommit `DELETE` or `UPDATE` per notification and never halts on `rate_limited`. On 413 queued items, autocommit updates expand the WAL from 0 KB to 1,662 KB for a 24 KB table. Testing batch sizes on 400 deletes showed: `batchSize = 32` produced 152.9 KB WAL, `batchSize = 64` produced 96.6 KB, `batchSize = 100` produced 72.5 KB, and `batchSize = 400` produced 28.2 KB. Flushing every 100 outcomes (and immediately on completion or `rate_limited`) keeps 400-item WAL growth at ~72.5 KB (well below the 100 KB `SC-001` budget), commits small/medium batches (<= 100 items) in a single transaction (~20-28 KB), and still updates `/api/queue/health` incrementally during large multi-hundred-item drains. Keeping `DELETE ... WHERE id = ?` with `AUTOINCREMENT` preserves exact ABA safety if a user re-queues a thread while a remote call is in flight.
- **Alternatives considered**:
  - *Single transaction at the very end of `drainWritebacks` (identical to `drainQueue`)*: Lowest WAL (28 KB), but on a 1,000-item background drain taking 60+ seconds at concurrency 4, `/api/queue/health` would show zero progress until the entire batch finished and a process restart at item 800 would lose all 800 already-completed removals.
  - *Batch size of 32*: Exceeded the 100 KB WAL target (152.9 KB on 400 deletes) because each commit writes dirty index and table leaf pages to the WAL.
  - *Dropping pre-dispatch check and pre-fetching all queue IDs once*: Breaks the withdrawal invariant (`FR-002`) where marking a thread unread while a background drain is running must prevent the queued remote `DELETE`/`PATCH` from firing. A pre-dispatch read via `writeback_queue_thread_action_idx` takes ~0.001 ms and writes nothing to the WAL.

---

## Decision 2: Connection PRAGMAs and Non-Blocking Post-Activity WAL Checkpoints

- **Decision**: Add `PRAGMA wal_autocheckpoint = 250;` (~1 MB at 4 KB page size) and `PRAGMA temp_store = MEMORY;` to `configureConnection` in `db/ensure-schema.ts`, and pair it with a non-blocking `checkpointWalNonBlocking(db)` helper in `db/tx.ts` invoked after `POST /api/sync`, `drainWritebacks`, and `drainQueue` complete mutations. Keep existing `PRAGMA busy_timeout = 5000;`, `PRAGMA journal_mode = WAL;`, and `PRAGMA synchronous = NORMAL;`. Leave `cache_size` (already 2,000 pages = 8 MB), `mmap_size`, and `foreign_keys` unchanged.
- **Rationale**: Lowering `wal_autocheckpoint` from `1000` to `250` caps mid-burst WAL accumulation at ~1 MB across all write paths, and `temp_store = MEMORY` keeps temporary B-trees off disk. However, because the cached connection stays open and small workspaces (0.4 to 1.0 MB) can sit below 250 frames (~1 MB) after routine writes stop, `wal_autocheckpoint = 250` alone can leave up to 249 residual frames and push total on-disk footprint (`db + -wal + -shm`) above `SC-001`'s 1.25x budget. `checkpointWalNonBlocking(db)` solves this without blocking readers: it runs `PRAGMA wal_checkpoint(PASSIVE)` first, and only when `busy === 0 && log > 0 && checkpointed === log` does it run `PRAGMA wal_checkpoint(TRUNCATE)` under a temporary `PRAGMA busy_timeout = 0` (restored to `5000` in `finally`). When idle, `-wal` shrinks to 0 bytes (~1.0x footprint); when an external reader holds an older snapshot, it returns `false` in < 1 ms without waiting.
- **Alternatives considered**:
  - *Blocking `PRAGMA wal_checkpoint(TRUNCATE)` under the default 5 s `busy_timeout`*: Could stall up to 5 s if an external reader holds an active snapshot. Guarding `TRUNCATE` with `PASSIVE` + temporary `busy_timeout = 0` eliminates that blocking risk.
  - *Relying solely on `wal_autocheckpoint = 250`*: Leaves up to ~1 MB of uncheckpointed `-wal` on disk for databases smaller than ~4 MB, exceeding the 1.25x steady-state footprint target in Settings.
  - *Enabling `PRAGMA foreign_keys = ON`*: Zero orphan notifications exist in real databases, but `placementMain` (`lib/notifications-query.ts:125`) explicitly tolerates notifications without a matching `repositories` row and test fixtures rely on inserting notifications without always seeding every parent first. Changing this risks breaking tests without solving a performance problem.
  - *Setting `PRAGMA mmap_size = 67108864`*: Provided no measurable improvement on 1 to 10 MB databases already resident in SQLite's 8 MB page cache, while adding OS-dependent virtual memory behavior across macOS and Docker Linux containers.

---

## Decision 3: Push Scope Predicates Into SQL in `actionableIds` and Chunk Bulk ID Lookups

- **Decision**: Refactor `actionableIds` in `app/api/notifications/bulk/route.ts` to select only `{ id: notifications.id }` and apply `stateCondition(scope.states)`, `typeCondition(scope.types)`, and `ageCondition(scope.ages, now)` directly in the SQL `WHERE` clause (reusing the exported helpers from `lib/notifications-query.ts`) alongside `inArray(notifications.repositoryId, repositoryIds)` and `action === "read" ? eq(notifications.isRead, 0) : eq(notifications.isDone, 0)`. Also chunk the `existing` validation lookup at `app/api/notifications/bulk/route.ts:195-202` with `chunkIds(ids)` for consistency with `updateChunked` and `enqueueWritebacksSync`.
- **Rationale**: Previously `actionableIds` omitted `is_done` from SQL for `action === "read"` and filtered `states`, `types`, and `ages` in JavaScript. Because ~58% of real stored notifications have `is_done = 1` and `is_read = 0`, SQLite missed `notifications_facets_idx`, scanned all rows of the selected repositories via `notifications_repo_done_created_idx` with table lookups, and loaded hundreds of done rows only to drop them in JS. Pushing `stateCondition`, `typeCondition`, and `ageCondition` into SQL allows SQLite to answer from covering index `notifications_facets_idx (is_done=? AND repository_id=?)` with zero table lookups, cutting latency from 3.900 ms to 0.083 ms at 25,000 rows (47x) and from 0.116 ms to 0.002 ms on the 3k real-skew DB (58x). For unscoped whole-repo `action === "read"` (when `scope.states` is omitted or both states), SQLite still walks `notifications_repo_done_created_idx` safely and filters `is_read = 0` in SQL.
- **Alternatives considered**:
  - *Adding back `notifications_repo_read_idx (repository_id, is_read)`*: Adds a fifth secondary index to `notifications` (slowing every insert/update) when `notifications_facets_idx` already covers the default open-inbox (`is_done = 0`) and done-only (`is_done = 1`) scopes once `stateCondition` is in SQL.

---

## Decision 4: Single-Pass Queue Health Helpers and Two Targeted `writeback_queue` Indexes

- **Decision**:
  1. Add `queueHealthSummary(db, now)` in `lib/queue.ts` executing one query: `SELECT count(*) AS depth, min(created_at) AS oldest FROM writeback_queue`, and call it from `GET /api/queue/health`.
  2. Collapse `queueHealth(db, now)` (used by `GET /api/queue` and `POST /api/sync`) from three queries to one: `SELECT last_error, count(*) AS value, min(created_at) AS oldest FROM writeback_queue GROUP BY last_error`, deriving total `depth`, global `oldestCreatedAt`, and `reasonBreakdown` in a small JS loop over the handful of distinct error reasons.
  3. Add two indexes to `writeback_queue` in `db/schema.ts` and `db/ensure-schema.ts`:
     - `writeback_queue_created_idx` on `(created_at, id)`
     - `writeback_queue_failed_idx` on `(id) WHERE attempts > 0 OR last_error IS NOT NULL`
- **Rationale**: `GET /api/queue/health` polls every 15 seconds and was running three full scans (including a discarded `GROUP BY last_error` with temp B-tree). Switching to `queueHealthSummary` drops it from 0.048 ms to 0.009 ms (5.3x) on 413 rows and uses covering index `writeback_queue_created_idx`. `writeback_queue_created_idx` also eliminates `USE TEMP B-TREE FOR ORDER BY` on `GET /api/queue` (0.121 ms to 0.064 ms) and answers `MIN(created_at)` via a 0.001 ms covering scan. `writeback_queue_failed_idx` is empty whenever queued rows have not yet failed, making `failedWritebackDepth` (called on every `GET /api/notifications`) answer in 0.0006 ms instead of scanning hundreds of freshly queued rows. Both indexes are tiny (a few KB) because `writeback_queue` is a bounded transient buffer.
- **Alternatives considered**:
  - *Combining `created_at` into `writeback_queue_thread_action_idx`*: `writeback_queue_thread_action_idx` leads with `(thread_id, action)` for per-thread lookups and chunked deletes, so appending `created_at` cannot satisfy `ORDER BY created_at, id` or `MIN(created_at)` without a full index scan and sort.
  - *Keeping `queueHealth` at three queries and only changing `/api/queue/health`*: Leaves `POST /api/sync` and `GET /api/queue` paying three full scans when one grouped pass gives the exact same result.

---

## Decision 5: Synchronous `readTransaction` Snapshot and Zero-Match Short-Circuit in `readInboxPage`

- **Decision**: Add `readTransaction<T>(db: Db, work: (tx: Tx) => T): T` to `db/tx.ts` using `db.transaction(..., { behavior: "deferred" })` (with the same synchronous-callback guard as `writeTransaction`). Run the four reads inside `readInboxPage` (`repositories`, `inboxFacetQuery`, conditional `inboxQuietOrderQuery`, conditional `inboxPageQuery`) inside one `readTransaction`, keeping `readInboxPage`'s exported `async` return type (`Promise<InboxPage>`) unchanged for all callers. When `totalCount === 0`, skip `inboxPageQuery` completely and return `mainFlow: [], hasMore: false, nextCursor: null`.
- **Rationale**: Both `bun:sqlite` and `tests/support/db-client.node.ts` natively support `BEGIN DEFERRED` synchronous transactions (`db.transaction(..., { behavior: "deferred" })`). In SQLite WAL mode, a deferred read transaction acquires a single read mark on its first `SELECT`, never blocks writers or other readers, and guarantees that `repositories`, `facets`, `totalCount`, `collapsedSection`, and `mainFlow` observe one consistent snapshot even during a concurrent sync commit. That snapshot guarantee makes skipping `inboxPageQuery` when `totalCount === 0` 100% race-free, eliminating the page query on all empty-match and quiet-only repository filters seen in the logs.
- **Alternatives considered**:
  - *Skipping `inboxPageQuery` without a read transaction*: Safe in single-request isolation, but a sync commit landing between `inboxFacetQuery` and `inboxPageQuery` can already cause `totalCount` and `mainFlow` to disagree; a deferred read transaction costs ~0.002 ms and fixes consistency at the same time.
  - *Including `readSyncStatus` and `failedWritebackDepth` in `readInboxPage`*: Keeping `readInboxPage`'s existing signature and letting `GET /api/notifications` compose `readSyncStatus`, `failedWritebackDepth`, and `readInboxPage` preserves clean module boundaries and all existing unit/integration tests that call `readInboxPage` directly.

---

## Decision 6: Per-Repository Covering `LIMIT 1` Seeks for `inboxQuietOrderQuery`

- **Decision**: In `lib/notifications-query.ts`, when `query.filters.types.length === 0`, order quiet digest groups via a correlated scalar subquery over `repositories` (filtered to `inArray(r.id, quietRepositoryIds)`) that selects `(SELECT printf('%020d', n.created_at) || n.id FROM notifications n WHERE n.repository_id = r.id AND n.is_done = 0 [AND ageCondition] ORDER BY n.created_at DESC, n.id DESC LIMIT 1)`. When `query.filters.types.length > 0`, retain the existing `GROUP BY repository_id` query over covering index `notifications_facets_idx`.
- **Rationale**: Calling `max(printf('%020d', created_at) || id)` with `GROUP BY` prevents SQLite from applying its min/max index optimization, forcing a full scan and string format over every open row of every quiet repository (933 quiet open rows in the observed quiet-heavy workspace dataset). The correlated `ORDER BY created_at DESC, id DESC LIMIT 1` subquery seeks covering index `notifications_repo_done_created_idx (repository_id=? AND is_done=?)` and reads exactly one index entry per quiet repository (matching age bounds on `created_at` directly in the same index when an age filter is active). Measured speedup: 0.158 ms to 0.016 ms (10x) on the 1,343-row quiet-heavy dataset and 0.270 ms to 0.038 ms (7.1x) at 25,000 rows. When type filters are active, `notifications_repo_done_created_idx` does not carry `reason`/`subject_type`/`subject_state`/`pr_merged`, so keeping the covering `notifications_facets_idx` path avoids table lookups.
- **Alternatives considered**:
  - *Folding `max(printf(...))` into `inboxFacetQuery`*: Runs `printf` string formatting on every matching row (including main-flow rows) even when zero repositories are quiet, slowing the common non-quiet case.
  - *Running N separate prepared statements in a JS loop*: Same ~0.017 ms speed, but the correlated scalar subquery executes in a single SQLite statement with one plan that tests can inspect directly via `.toSQL()` and `EXPLAIN QUERY PLAN`.

---

## Decision 7: Eliminate `LEFT JOIN repositories` on Open-Only `inboxPageQuery`

- **Decision**: Extend `inboxPageQuery` with an optional parameter (or internal helper used by `readInboxPage`) accepting precomputed `quietRepositoryIds: string[]` when the view is open-only (`stateCondition` is `is_done = 0`). When `quietRepositoryIds` is provided:
  - Omit `LEFT JOIN repositories` and `placementMain(now)` completely; hydrate `knownRepository`, `repositoryName`, `rhythm`, and `lastPromotedAt` in `readInboxPage` from `reposById` (already loaded in the same `readTransaction`).
  - If `filters.repos` is non-empty, filter `filters.repos` to exclude `quietRepositoryIds` before building `inArray(n.repositoryId, effectiveRepos)` (if none remain, `totalCount` is already 0 and the query is skipped).
  - If `filters.repos` is empty and `quietRepositoryIds.length > 0`, apply `notInArray(n.repositoryId, quietRepositoryIds)` (chunk-safe for typical repo counts; if `quietRepositoryIds.length === 0`, no repository predicate is needed at all!).
  - When `quietRepositoryIds` is not supplied (standalone callers such as existing query-plan tests, or `state=done` / `state=all`), keep the existing query structure so `inboxPageQuery` stays 100% backward-compatible.
- **Rationale**: In the observed quiet-heavy workspace dataset, 70.4% of open notifications belonged to quiet weekly repos. Removing per-row `LEFT JOIN repositories` and the multi-branch `OR` in `placementMain(now)` cut `inboxPageQuery` latency by 28% on that 1,343-row dataset (0.280 ms to 0.201 ms) and by 24% at 25,000 rows (0.195 ms to 0.149 ms). Note: rows whose `repository_id` is absent from `repositories` are never in `quietRepositoryIds`, so `NOT IN (quietRepositoryIds)` naturally includes orphan notifications in the main flow, preserving bit-for-bit parity with `placementMain`.
- **Alternatives considered**:
  - *Adding `repository_id` as a trailing column to `notifications_done_created_idx (is_done, created_at DESC, id DESC, repository_id)`*: Measured 0.184 ms vs 0.201 ms (only 0.017 ms faster on 1,326 open rows, and 0.154 ms vs 0.149 ms at 25,000 rows, within measurement noise), while bloating `notifications_done_created_idx` by ~35% because `repository_id` strings repeat on every row. Not worth the extra storage and write amplification.

---

## Decision 8: Preserve Covering Index Plan on Age-Filtered `inboxFacetQuery` Without Unconditional `ANALYZE`

- **Decision**: In `inboxFacetQuery` (`lib/notifications-query.ts:212-229`), evaluate age bounds using SQLite's standard unary-plus term suppression (`+${n.createdAt} >= since` and `+${n.createdAt} < before`, via an optional parameter on `ageCondition`) so SQLite does not abandon covering index `notifications_facets_idx` for non-covering `notifications_done_created_idx` + `USE TEMP B-TREE FOR GROUP BY`. Do **not** run unconditional `ANALYZE` or `PRAGMA optimize` on startup.
- **Rationale**: Without `sqlite_stat1`, SQLite sees `is_done = 0 AND created_at >= ?`, picks `notifications_done_created_idx` (requiring table lookups for `repository_id`, `reason`, `is_read`, `subject_type`, `subject_state`, `pr_merged` plus a temp B-tree for `GROUP BY`), taking 0.997 ms at 25,000 rows versus 0.404 ms with no age filter. Unary `+created_at` keeps SQLite on covering index `notifications_facets_idx (is_done=?)`, dropping `facetOpen + age=7d` to 0.415 ms (2.4x faster) with zero table lookups and zero temp B-tree, and existing test `tests/integration/notifications-route.test.ts:759` explicitly accepts `notifications_facets_idx` (`notifications_(facets|done_created)_idx`). Meanwhile, testing `ANALYZE` at 10,000 rows (120 repos, 15% open) revealed a 4x regression on sparse 7-repo inbox queries (0.028 ms to 0.117 ms) because `bun:sqlite` is compiled without `SQLITE_ENABLE_STAT4` and `sqlite_stat1` assumes a uniform 50/50 split on `is_done`.
- **Alternatives considered**:
  - *Running `PRAGMA optimize(0x10002)` on connection open*: Solves `facetOpen + age=7d` (0.390 ms) but introduces the sparse 7-repo regression on skewed histories due to missing `stat4` histograms.
  - *Adding a separate `(is_done, created_at, ...)` covering facet index*: Duplicates the entire 236 KB 9-column `notifications_facets_idx` just for age-filtered facets, doubling facet index write amplification.

---

## Decision 9: Drop Unused `repositories_rhythm_idx` and Reject Redundant Partial Indexes on `notifications`

- **Decision**: Remove `repositories_rhythm_idx` from `db/schema.ts` and change `db/ensure-schema.ts` to execute `DROP INDEX IF EXISTS repositories_rhythm_idx;` on startup. Do **not** add partial `WHERE is_done = 0` indexes alongside existing `notifications` composite indexes, and do **not** add an `OR`-predicate partial index for `prefetchActiveSubjects`.
- **Rationale**:
  - Zero queries in the codebase filter on `repositories.rhythm` alone (every read either scans all ~85 rows or looks up by `id`). Dropping it removes dead index maintenance on every repository insert or rhythm change.
  - Because `is_done` is already the leading key of `notifications_facets_idx` and `notifications_done_created_idx`, open queries already scan only the contiguous leading `is_done = 0` leaf pages (~9 of 59 pages on the 3k real-skew DB). Benchmarking an added partial `notifications_open_facets_idx` at 10,000 rows produced 0.294 ms vs 0.291 ms baseline while increasing DB size (+128 KB) and write cost.
  - Testing `CREATE INDEX ... WHERE is_done = 0 AND ((subject_type = 'PullRequest' AND pr_merged = 0) OR subject_type = 'Issue')` on SQLite 3.51.0 confirmed the query planner ignores it for `prefetchActiveSubjects` and continues using `notifications_done_created_idx`.
- **Alternatives considered**:
  - *Replacing full `notifications_facets_idx` with a partial `WHERE is_done = 0` index*: Would force full table scans + temp B-tree sorts on `state=done` and `state=all` (used by the command palette and Done view).

---

## Decision 10: Batch Sync Bookkeeping, Use `GLOB` Prefix Ranges, Move Maintenance to SQL, and Bound Contributions Reads

- **Decision**:
  1. **`sync_state` batch helpers (`lib/sync.ts`)**: Add `readSyncStates(db, keys)` (`WHERE key IN (...)`) and `writeSyncStates(db, entries)` (single `writeTransaction` upsert) and use them in `readSyncStatus` (2 reads -> 1 read) and `POST /api/sync` (4 reads -> 1 read; 3-4 writes -> 1 atomic transaction).
  2. **Prefix-range scans (`lib/subject-retries.ts`, `lib/subject-states.ts`)**: Replace `like(syncState.key, `${PREFIX}%`)` with `sql`${syncState.key} GLOB ${`${PREFIX}*`}`` so SQLite uses `SEARCH sync_state USING INDEX sqlite_autoindex_sync_state_1 (key>? AND key<?)` instead of `SCAN sync_state`. Note: `GLOB` is case-sensitive and matches exact prefix characters (`subjectRetry:*`, `threadCheck:*`), and neither prefix contains glob metacharacters (`*`, `?`, `[`).
  3. **Batched `retryPendingSubjects` (`lib/subject-retries.ts`)**: Pre-fetch all candidate notification rows in chunked `inArray` queries (`chunkIds`) instead of an N+1 per-entry `SELECT` loop, and batch stale `sync_state` deletions and `githubUpdatedAt` backfills inside one `writeTransaction` before claiming due entries.
  4. **SQL-side maintenance queries (`lib/sync.ts`, `app/api/sync/route.ts`)**:
     - `pruneEmptyRepositories`: `DELETE FROM repositories WHERE NOT EXISTS (SELECT 1 FROM notifications WHERE notifications.repository_id = repositories.id)` with `.returning({ id: repositories.id })` (1.272 ms -> 0.055 ms at 25k rows, 23x faster).
     - `migrateSeedToLive`: `DELETE FROM notifications WHERE id GLOB 'n_*'` with `.returning({ id: notifications.id })` (1.209 ms -> 0.002 ms at 25k rows, PK range seek).
     - `backfillDueDates`: query `WHERE rhythm != 'immediate' AND next_due_at IS NULL` and commit updates inside one `writeTransaction`.
     - `refreshUnreachableFlags`: `SELECT DISTINCT repository_id FROM notifications WHERE is_done = 0 AND id NOT GLOB 'n_*'` (uses covering index `notifications_facets_idx` without loading all open rows into JS).
     - `applyRemoteDone`: query `WHERE is_done = 0 AND local_unread = 0` (filtering `local_unread` in SQL) and execute chunked `UPDATE`s inside `writeTransaction`.
     - `reapplyPendingReads`: query `WHERE action = 'read'` on `writeback_queue` (avoiding loading hundreds of `done` rows) and execute chunked `UPDATE`s inside `writeTransaction`.
     - `POST /api/sync` post-drain heal (`app/api/sync/route.ts:122-133`): chunk `doneIds` and `readIds` updates inside one `writeTransaction`.
  5. **Range-bounded contributions read (`app/api/contributions/route.ts`)**: Filter `GET /api/contributions?days=N` with `and(gte(contributionDays.date, dates[0]!), lte(contributionDays.date, dates[dates.length - 1]!))` so SQLite uses a primary-key range scan on `date` (`YYYY-MM-DD`, lexicographically sortable) instead of scanning all historical years.
- **Rationale**: Every change removes an O(N) full-table load into JS, an N+1 loop, or an unbatched autocommit write using standard SQLite primitives verified on both `bun:sqlite` 3.51.0 and `node:sqlite` 3.50.4, with zero schema complexity added.
- **Alternatives considered**:
  - *Adding a partial index `writeback_queue_read_idx (thread_id) WHERE action = 'read'` for `reapplyPendingReads`*: `reapplyPendingReads` runs only once per sync (not on hot polling or inbox reads), and `writeback_queue_thread_action_idx` already covers `(thread_id, action)` in a few KB; adding a third index on `writeback_queue` solely for once-per-sync read restoration is unnecessary overhead.
  - *Converting `sync_state` or `contribution_days` to `WITHOUT ROWID`*: Requires destructive table-rebuild migrations for negligible savings on 5 to 365 row tables. Rejected per Constitution III (Simplicity Over Abstraction).
