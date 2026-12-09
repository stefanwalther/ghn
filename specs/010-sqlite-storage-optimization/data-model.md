# Data Model: Local Storage Performance and Footprint Optimization

**Feature**: [spec.md](spec.md) | **Plan**: [plan.md](plan.md) | **Date**: 2026-12-09

No table columns are added, renamed, or removed. Persistent storage changes consist strictly of two connection PRAGMAs, two targeted indexes on `writeback_queue`, the removal of one unused index on `repositories`, and a new synchronous deferred read-transaction helper in `db/tx.ts`.

---

## 1. Connection PRAGMAs (`db/ensure-schema.ts`)

Applied on every connection open in `configureConnection(sqlite)` (shared by production `bun:sqlite` in `db/client.ts` and Vitest `node:sqlite` in `tests/support/db-client.node.ts`):

| PRAGMA | Value | Status | Purpose |
| --- | --- | --- | --- |
| `busy_timeout` | `5000` | Existing | Wait up to 5 s on write lock contention before returning `SQLITE_BUSY` |
| `journal_mode` | `WAL` | Existing | Non-blocking concurrent reads during sync and background drain writes |
| `synchronous` | `NORMAL` | Existing | Safe WAL durability without redundant per-commit full fsync stalls |
| `wal_autocheckpoint` | `250` | **New** | Checkpoint passively every ~1 MB (250 x 4 KB pages) instead of ~4 MB (1,000 pages); pairs with `bun:sqlite`'s `journal_size_limit` so the WAL truncates promptly instead of idling at 2 to 3 MB |
| `temp_store` | `MEMORY` | **New** | Keep transient sorting/grouping temp B-trees (multi-repo `ORDER BY`, `GROUP BY last_error`) in RAM instead of disk |

Explicitly left unchanged:
- `foreign_keys` (`0` / `OFF`): Preserves graceful main-flow display for notifications whose repository row is absent (`placementMain` and test fixtures).
- `cache_size` (default `2000` pages = 8 MB): Already holds full working sets for 1 to 10 MB databases.
- `mmap_size` (default `0`): Avoids platform-specific virtual-memory quirks with no measured gain on cached small databases.

---

## 2. Schema and Index Deltas (`db/schema.ts` & `db/ensure-schema.ts`)

### `repositories` Table (existing columns unchanged)

| Index Name | Columns | Action | Rationale |
| --- | --- | --- | --- |
| `repositories_rhythm_idx` | `(rhythm)` | **Drop** (`DROP INDEX IF EXISTS`) | Unused by every query in the codebase; all reads scan ~85 rows or look up by primary key `id` |

Retained implicit indexes: `id` (`PRIMARY KEY`), `full_name` (`UNIQUE`).

### `writeback_queue` Table (existing columns unchanged, `AUTOINCREMENT` preserved)

| Index Name | Definition | Action | Queries Served |
| --- | --- | --- | --- |
| `writeback_queue_thread_action_idx` | `(thread_id, action)` | Existing | Per-thread withdrawal check in `drainWritebacks`, chunked deletes in `enqueueWritebacks`/`enqueueWritebacksSync`, `markWritebacksFailed`, `reapplyPendingReads` covering scan |
| `writeback_queue_created_idx` | `(created_at, id)` | **Add** | Covering scan for `queueHealthSummary` (`COUNT(*), MIN(created_at)`), chronological ordered scan for `GET /api/queue` (`ORDER BY created_at ASC, id ASC LIMIT 500`) without `TEMP B-TREE` |
| `writeback_queue_failed_idx` | `(id) WHERE attempts > 0 OR last_error IS NOT NULL` | **Add (partial)** | `failedWritebackDepth` on every `GET /api/notifications`; empty (0.0006 ms) when queued rows are freshly scheduled and have not failed |

`id INTEGER PRIMARY KEY AUTOINCREMENT` MUST remain unchanged: `drainWritebacks` relies on never-reused primary keys so an in-flight worker deleting the exact `id` it read before its HTTP call can never delete a newer replacement row queued for the same `thread_id`.

### `notifications`, `sync_state`, `muted_subjects`, `contribution_days` (unchanged)

All columns and existing indexes remain unchanged:
- `notifications`: `id` PK, `notifications_done_created_idx (is_done, created_at DESC, id DESC)`, `notifications_repo_done_created_idx (repository_id, is_done, created_at DESC, id DESC)`, `notifications_created_idx (created_at DESC, id DESC)`, `notifications_facets_idx (is_done, repository_id, reason, is_read, created_at, subject_type, subject_state, pr_merged, id)`.
- `sync_state`: `key` PK (now queried via `IN (...)` batches and `GLOB 'prefix*'` PK range seeks instead of `LIKE`).
- `muted_subjects`: `muted_subjects_repo_subject_uniq (repository_id, subject)`.
- `contribution_days`: `date` PK (now queried via `date >= ? AND date <= ?` PK range scan for `?days=N`).

Explicitly rejected index changes:
- **No duplicate partial `WHERE is_done = 0` notification indexes**: Existing composite indexes already lead with `is_done`, so open queries read only the leading open leaf pages.
- **No `OR`-predicate partial index for `prefetchActiveSubjects`**: Verified ignored by SQLite 3.51.0's query planner.
- **No unconditional `ANALYZE` / `sqlite_stat1`**: Without `SQLITE_ENABLE_STAT4` histograms, `sqlite_stat1` assumes a uniform 50/50 split on `is_done` and regresses sparse multi-repo inbox queries on 90%-done histories.

---

## 3. Transaction Boundaries (`db/tx.ts`)

| Helper | SQLite Mode | Callback Contract | Used By |
| --- | --- | --- | --- |
| `writeTransaction(db, work)` | `BEGIN IMMEDIATE` | Synchronous (`isThenable` refused), rolls back on throw | `upsertThreads`, `drainQueue`, `drainWritebacks` (batched flushes), `applyActiveSubjectUpdates`, `POST /api/notifications/bulk`, `GET /api/contributions` upsert, `writeSyncStates`, `backfillDueDates`, `applyRemoteDone`, `reapplyPendingReads`, `retryPendingSubjects` stale cleanup, `POST /api/sync` post-drain heal |
| `readTransaction(db, work)` *(new)* | `BEGIN DEFERRED` | Synchronous (`isThenable` refused), acquires one consistent WAL snapshot on first `SELECT`, never blocks writers | `readInboxPage` (`repositories`, `inboxFacetQuery`, conditional `inboxQuietOrderQuery`, conditional `inboxPageQuery`) |

---

## 4. Background Write-Back Drain State Machine (`drainWritebacks`)

```text
[Scheduled IDs + Action from POST /api/notifications/bulk]
   │
   ▼  (serialized via process-local drainTail lock)
[Worker Pool (concurrency = 4) claims next id while !rateLimited]
   │
   ├──► Pre-dispatch check (read-only via writeback_queue_thread_action_idx):
   │      - 0 matching rows (withdrawn by mark-unread or max attempts) -> skipped += 1
   │      - pendingRowIds found -> call GitHub API (outside any DB transaction)
   │
   ▼  (GitHub response arrives)
[Buffer Outcome in pendingOutcomes]
   ├── 2xx -> { kind: "succeeded", rowIds }
   ├── 404 / 410 (terminal) -> { kind: "terminal", rowIds }
   └── other error -> { kind: "failed", rowIds, reason }
         └── if reason === "rate_limited" -> set rateLimited = true (stop claiming new ids)
   │
   ▼  (flush when pendingOutcomes.length >= DRAIN_COMMIT_BATCH (200), or in finally at end/cutoff)
[Single writeTransaction (BEGIN IMMEDIATE)]
   ├── prepared DELETE FROM writeback_queue WHERE id = ? (for succeeded + terminal rowIds)
   └── prepared UPDATE writeback_queue SET attempts = attempts + 1, last_error = ? WHERE id = ? (for failed rowIds)
```

Key invariants preserved:
1. No network call ever executes inside a SQLite transaction.
2. Withdrawing a thread (`mark unread`) before a worker claims it skips the remote call completely.
3. Deleting by exact pre-checked `rowIds` guarantees a newly enqueued replacement row (higher `AUTOINCREMENT` `id`) is never deleted by an in-flight completion.
4. On `rate_limited`, at most `concurrency` (4) already-in-flight requests finish and flush in one transaction; all remaining unclaimed IDs stay untouched with zero remote calls and zero incremented `attempts`.

---

## 5. Upgrade & Migration Idempotency

On every process open, `ensureSchema(sqlite)` runs in deterministic order:
1. `configureConnection(sqlite)` applies all 5 PRAGMAs (`busy_timeout` first so WAL setup waits on locks).
2. `CREATE TABLE IF NOT EXISTS ...` creates missing tables.
3. `ALTER TABLE ... ADD COLUMN` adds any missing columns on legacy databases.
4. Index reconciliation creates required composite and queue indexes (`IF NOT EXISTS`) and drops obsolete indexes (`DROP INDEX IF EXISTS repositories_rhythm_idx;`, alongside existing legacy drops).
5. `ensureUniqueMutes(sqlite)` ensures `muted_subjects_repo_subject_uniq`.

Running `ensureSchema` repeatedly on a fresh or upgraded database is a no-op with zero data loss.
