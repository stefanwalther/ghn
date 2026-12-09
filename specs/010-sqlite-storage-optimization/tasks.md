# Tasks: Local Storage Performance and Footprint Optimization

**Input**: Design documents from `/specs/010-sqlite-storage-optimization/`

**Prerequisites**: [plan.md](plan.md), [spec.md](spec.md), [research.md](research.md), [data-model.md](data-model.md), [contracts/storage-and-query-contracts.md](contracts/storage-and-query-contracts.md), [quickstart.md](quickstart.md)

**Tests**: Required (TDD-first is mandatory under Constitution Principle II). Every user story phase starts with failing unit and integration tests (including `EXPLAIN QUERY PLAN` assertions and WAL/concurrency checks) before production implementation.

**Organization**: Tasks are grouped by user story in priority order (`US1` through `US5`) so each story can be implemented, tested, and verified independently.

## Format: `[ID] [P?] [Story] Description`

- **[P]**: Can run in parallel (different files, no dependencies on incomplete tasks)
- **[Story]**: User story label (`US1`, `US2`, `US3`, `US4`, `US5`) used only in user story phases
- Exact file paths are included in every task description

## Path Conventions

Single-project Next.js layout at repository root (`db/`, `lib/`, `app/api/`, `scripts/perf/`, `tests/unit/`, `tests/integration/`).

---

## Phase 1: Setup (Baseline Measurement)

**Purpose**: Capture a reproducible pre-change baseline before modifying schema, PRAGMAs, or queries

- [X] T001 Capture pre-change fast gates and SQLite benchmark baselines by running `make check` and `bun run perf:db` against `scripts/perf/bench-sqlite.ts`

---

## Phase 2: Foundational (Shared Connection PRAGMAs, Schema Indexes, and Read Transactions)

**Purpose**: Shared SQLite connection tuning, index reconciliation, and `readTransaction` helper required across user stories

**CRITICAL**: No user story work begins until this phase passes its foundational verification checkpoint

- [X] T002 Write failing foundational tests in `tests/integration/sqlite-concurrency.test.ts` asserting `PRAGMA wal_autocheckpoint` equals `250`, `PRAGMA temp_store` equals `2` (`MEMORY`), `repositories` omits `repositories_rhythm_idx` (including idempotent drop when upgrading a legacy database that created it), `writeback_queue` has `writeback_queue_created_idx` and partial `writeback_queue_failed_idx`, and `readTransaction` uses `BEGIN DEFERRED`, refuses async callbacks with `TypeError("readTransaction callbacks must be synchronous")`, rolls back on throw, and does not block concurrent writers
- [X] T003 [P] Implement `readTransaction<T>(db: Db, work: (tx: Tx) => T): T` in `db/tx.ts` using `db.transaction(..., { behavior: "deferred" })` with the synchronous `isThenable` guard throwing `new TypeError("readTransaction callbacks must be synchronous")`
- [X] T004 [P] Update Drizzle index definitions in `db/schema.ts`: remove `repositories_rhythm_idx` from `repositories`, preserve `id INTEGER PRIMARY KEY AUTOINCREMENT` and `writeback_queue_thread_action_idx` on `writeback_queue`, and add `writeback_queue_created_idx` on `(createdAt, id)` plus partial `writeback_queue_failed_idx` on `(id)` with `.where(sql\`${t.attempts} > 0 OR ${t.lastError} IS NOT NULL\`)`
- [X] T005 Update `configureConnection` and `ensureSchema` in `db/ensure-schema.ts`: append `PRAGMA wal_autocheckpoint = 250;` and `PRAGMA temp_store = MEMORY;` after `synchronous = NORMAL`, replace `CREATE INDEX IF NOT EXISTS repositories_rhythm_idx` with `DROP INDEX IF EXISTS repositories_rhythm_idx;`, and add `CREATE INDEX IF NOT EXISTS writeback_queue_created_idx ON writeback_queue (created_at, id);` and `CREATE INDEX IF NOT EXISTS writeback_queue_failed_idx ON writeback_queue (id) WHERE attempts > 0 OR last_error IS NOT NULL;`
- [X] T006 Verify Phase 2 foundational tests pass by running `bun x vitest run tests/integration/sqlite-concurrency.test.ts`

**Checkpoint**: Foundation ready. All five PRAGMAs, queue indexes, unused-index cleanup, and `readTransaction` are live on both `bun:sqlite` and `node:sqlite`.

---

## Phase 3: User Story 1 - Bounded Storage Footprint and Rate-Limit-Aware Background Delivery (Priority: P1) 🎯 MVP

**Goal**: Stop background triage delivery immediately on `rate_limited`, commit `drainWritebacks` outcomes in compact atomic batches (`DRAIN_COMMIT_BATCH = 100`), and keep WAL growth tightly bounded under bulk clears.

**Independent Test**: Queue 400+ pending write-backs, run `drainWritebacks` against an offline stand-in (once succeeding and once returning `rate_limited` after initial items), verify zero remote calls and zero attempt increments on unclaimed rows after rate limit, verify withdrawal (`mark unread`) and ABA replacement safety, and verify WAL growth stays under 100 KB (`SC-001`, `SC-002`).

### Tests for User Story 1

> **NOTE: Write these tests FIRST and verify they FAIL before implementing T009-T010**

- [X] T007 [P] [US1] Write failing unit tests for `drainWritebacks` in `tests/unit/queue.test.ts`: verify early cutoff on `rate_limited` (remaining unclaimed IDs trigger zero remote calls and retain `attempts = 0`), batched `writeTransaction` commits across > `DRAIN_COMMIT_BATCH` (`100`) items, pre-dispatch skip for withdrawn `mark unread` threads, terminal `404`/`410` row removal, and ABA safety preserving a newly replaced `writeback_queue` row when an older in-flight call finishes
- [X] T008 [P] [US1] Write failing WAL-footprint and compaction integration tests in `tests/integration/sqlite-concurrency.test.ts` verifying that 400 `drainWritebacks` updates or deletes grow the `-wal` file by under 100 KB and that `wal_autocheckpoint = 250` compacts WAL growth on repeated write bursts

### Implementation for User Story 1

- [X] T009 [US1] Export `DRAIN_COMMIT_BATCH = 100` and refactor `drainWritebacks` in `lib/queue.ts` to run a worker pool sharing a `rateLimited` early-stop flag, keep pre-dispatch read-only lookups via `writeback_queue_thread_action_idx`, buffer outcomes (`succeeded`, `terminal`, `failed`), and flush them in `writeTransaction` using prepared `DELETE FROM writeback_queue WHERE id = ?` and `UPDATE writeback_queue SET attempts = attempts + 1, last_error = ? WHERE id = ?` whenever buffered outcomes reach `DRAIN_COMMIT_BATCH` and once in `finally`
- [X] T010 [US1] Wrap the chunked delete and insert loops of `enqueueWritebacks` in `lib/queue.ts` inside a single `writeTransaction` (reusing `enqueueWritebacksSync`) so non-sync callers also commit atomically without multi-statement WAL amplification
- [X] T011 [US1] Verify User Story 1 tests pass by running `bun x vitest run tests/unit/queue.test.ts tests/integration/sqlite-concurrency.test.ts tests/integration/bulk-route.test.ts`

**Checkpoint**: User Story 1 (MVP) is independently functional and verified. Bulk triage background delivery stops on rate limits and keeps WAL growth under 100 KB.

---

## Phase 4: User Story 2 - Fast Scoped Bulk Actions on Done-Heavy Notification Histories (Priority: P1)

**Goal**: Resolve repo-wide and multi-repo bulk `done` and `read` targets directly in SQL using active state, type, and age filters so `notifications_facets_idx` covers scoped lookups without scanning historical done-unread rows.

**Independent Test**: Populate a history with 90% completed rows (most carrying `is_read = 0`), run scoped single-repo and 5-repo bulk `read` and `done` (including a repo with 500 done-unread rows and 0 open rows), assert `EXPLAIN QUERY PLAN` uses `COVERING INDEX notifications_facets_idx (is_done=? AND repository_id=?)`, and verify exact parity with sidebar counts (`SC-003`).

### Tests for User Story 2

> **NOTE: Write these tests FIRST and verify they FAIL before implementing T013-T014**

- [X] T012 [P] [US2] Write failing integration and query-plan tests in `tests/integration/bulk-route.test.ts`: assert `EXPLAIN QUERY PLAN` for `actionableIdsQuery` on scoped `action: "read"` and `"done"` (`states: ["unread"]` or `["done"]`) uses `SEARCH notifications USING COVERING INDEX notifications_facets_idx (is_done=? AND repository_id=?)` with zero table lookups, verify 0 updates on a repository with 500 done-unread rows and 0 open rows under open scope, verify multi-repo parity with sidebar counts across all state/type/age filter combinations (including quiet digests and unscoped callers), and verify ID-list bulk validation succeeds across > 250 IDs (chunked) and returns `422` if any ID is missing

### Implementation for User Story 2

- [X] T013 [US2] Export `actionableIdsQuery` and refactor `actionableIds` in `app/api/notifications/bulk/route.ts` to select only `{ id: notifications.id }` and apply `inArray(notifications.repositoryId, repositoryIds)`, `action === "read" ? eq(notifications.isRead, 0) : eq(notifications.isDone, 0)`, `stateCondition(scope.states)`, `typeCondition(scope.types)`, and `ageCondition(scope.ages, now)` directly in SQL (reusing helpers from `lib/notifications-query.ts` with a single request-level `now = nowMs()`)
- [X] T014 [US2] Chunk the `existing` ID validation lookup in `app/api/notifications/bulk/route.ts` using `chunkIds(ids)` (matching `updateChunked` and `enqueueWritebacksSync`) while preserving exact `422` rejection and `muted_subjects` deduplication
- [X] T015 [US2] Verify User Story 2 tests pass by running `bun x vitest run tests/integration/bulk-route.test.ts tests/unit/bulk.test.ts`

**Checkpoint**: User Stories 1 and 2 are both independently functional and verified.

---

## Phase 5: User Story 3 - Lightweight Pending-Queue Health Polling and Queue Inspection (Priority: P1)

**Goal**: Make the 15-second `/api/queue/health` poll run a single covering index query, collapse full `queueHealth` into one grouped query, remove the temp B-tree sort on `GET /api/queue`, and serve `failedWritebackDepth` from partial index `writeback_queue_failed_idx`.

**Independent Test**: Populate 400+ queue rows (empty, all-fresh with 0 failures, and mixed failures across multiple reasons), assert `GET /api/queue/health` executes exactly 1 covering query without `GROUP BY` or `TEMP B-TREE`, assert `GET /api/queue` avoids `TEMP B-TREE FOR ORDER BY`, assert `queueHealth` runs 1 grouped query, and assert `failedWritebackDepth` hits `writeback_queue_failed_idx` (`SC-004`).

### Tests for User Story 3

> **NOTE: Write these tests FIRST and verify they FAIL before implementing T018-T020**

- [X] T016 [P] [US3] Write failing integration and query-plan tests in `tests/integration/queue-health-route.test.ts`: assert `queueHealthSummary` matches `{ depth, oldestAgeMs }` for empty and populated queues, assert `EXPLAIN QUERY PLAN` uses `SCAN writeback_queue USING COVERING INDEX writeback_queue_created_idx` with zero `GROUP BY` and zero `TEMP B-TREE`, and spy on `sqlite.prepare` to verify `GET /api/queue/health` executes exactly 1 SQL query
- [X] T017 [P] [US3] Write failing integration and query-plan tests in `tests/integration/queue-route.test.ts`: assert `GET /api/queue` list query plan uses `SCAN writeback_queue USING INDEX writeback_queue_created_idx` with zero `TEMP B-TREE FOR ORDER BY`, assert `queueHealth` executes 1 grouped query returning exact `depth`, `oldestAgeMs`, and `reasonBreakdown` (mapping null `last_error` to `"unknown"`), and assert `failedWritebackDepth` plan uses `SCAN writeback_queue USING INDEX writeback_queue_failed_idx`

### Implementation for User Story 3

- [X] T018 [US3] Add `QueueHealthSummary` and `queueHealthSummary(db, now)` (`SELECT count(*) AS depth, min(created_at) AS oldest FROM writeback_queue`) and collapse `queueHealth(db, now)` into one query (`SELECT last_error, count(*) AS value, min(created_at) AS oldest FROM writeback_queue GROUP BY last_error`) in `lib/queue.ts`
- [X] T019 [US3] Update `GET` in `app/api/queue/health/route.ts` to call `queueHealthSummary(db, now)` instead of `queueHealth(db, now)` while preserving `{ depth, oldestAgeMs, fetchedAt }` and `Cache-Control: no-store`
- [X] T020 [US3] Verify `GET` in `app/api/queue/route.ts` uses `ORDER BY created_at ASC, id ASC LIMIT 500` matching `writeback_queue_created_idx` alongside the single-pass `queueHealth(db, now)`
- [X] T021 [US3] Verify User Story 3 tests pass by running `bun x vitest run tests/integration/queue-health-route.test.ts tests/integration/queue-route.test.ts tests/unit/queue.test.ts`

**Checkpoint**: All P1 user stories (US1, US2, US3) are independently complete and verified (Milestone 1 ready).

---

## Phase 6: User Story 4 - Snapshot-Consistent, Faster Filtered Inbox and Quiet-Digest Reads (Priority: P2)

**Goal**: Wrap `readInboxPage` in one `readTransaction`, skip `inboxPageQuery` when `totalCount === 0`, optimize type-unfiltered `inboxQuietOrderQuery` via correlated covering `LIMIT 1` seeks, remove `LEFT JOIN repositories` on open-only page reads, and keep `age=7d` `inboxFacetQuery` on covering `notifications_facets_idx` without enabling `ANALYZE`.

**Independent Test**: Load the inbox across skewed datasets (90% done, 70% quiet open rows across 15+ weekly repos, zero-match single/7-repo filters, and `age=7d`), verify snapshot consistency under concurrent writes, verify 0 page queries when `totalCount === 0`, verify covering `LIMIT 1` quiet order and join-free open page plans, and verify `age=7d` facets stay on `notifications_facets_idx` (`SC-005`, `SC-006`).

### Tests for User Story 4

> **NOTE: Write these tests FIRST and verify they FAIL before implementing T024-T028**

- [X] T022 [P] [US4] Write failing unit parity tests in `tests/unit/notifications-query.test.ts`: verify `ageCondition(ages, now, { suppressIndex: true })` matches `matchAnyAge`, verify type-unfiltered and type-filtered `inboxQuietOrderQuery` match reference digest ordering (including equal-timestamp ID tie-breaks and age filters), verify open-only join-free page reads match `placementMain` (including orphan notifications missing from `repositories`, quiet-only repo filters, and multi-repo intersections), and verify zero-match views return exact facets and quiet groups with empty `mainFlow`
- [X] T023 [P] [US4] Write failing integration and query-plan tests in `tests/integration/notifications-route.test.ts`: verify `readInboxPage` executes inside a single `BEGIN DEFERRED` snapshot, skips main-flow page retrieval when `totalCount === 0` (asserted via `sqlite.prepare` spy), uses `CORRELATED SCALAR SUBQUERY` with `COVERING INDEX notifications_repo_done_created_idx (repository_id=? AND is_done=?)` for type-unfiltered `inboxQuietOrderQuery` and `COVERING INDEX notifications_facets_idx` for type-filtered `inboxQuietOrderQuery`, omits `repositories` join on open-only page retrieval when `quietRepositoryIds` is provided, and keeps `inboxFacetQuery` on `COVERING INDEX notifications_facets_idx` with zero `TEMP B-TREE` for `age=7d` and `type=pull_request&age=7d`

### Implementation for User Story 4

- [X] T024 [US4] Add optional `{ suppressIndex?: boolean }` to `ageCondition` (using unary `+${n.createdAt}` bounds when `suppressIndex` is true) and pass `{ suppressIndex: true }` inside `inboxFacetQuery` in `lib/notifications-query.ts`
- [X] T025 [US4] Update `inboxQuietOrderQuery` in `lib/notifications-query.ts` to run the correlated scalar `ORDER BY created_at DESC, id DESC LIMIT 1` subquery over `repositories` (hitting `notifications_repo_done_created_idx`, with optional `ageCondition`) when `query.filters.types.length === 0`, retaining the `GROUP BY` covering `notifications_facets_idx` query when `query.filters.types.length > 0`
- [X] T026 [US4] Extend `inboxPageQuery` (or export `inboxOpenPageQuery`) in `lib/notifications-query.ts` with an open-only fast path accepting precomputed `quietRepositoryIds` that omits `LEFT JOIN repositories` and `placementMain(now)`, applying `notInArray(n.repositoryId, quietRepositoryIds)` when `filters.repos` is empty or intersecting `filters.repos` against `quietRepositoryIds`, while preserving standalone `inboxPageQuery(db, query, page)` for `state=done`, `state=all`, and direct callers
- [X] T027 [US4] Refactor `readInboxPage` in `lib/notifications-query.ts` to accept `Db` and run `repositories`, `inboxFacetQuery`, conditional `inboxQuietOrderQuery`, and conditional page retrieval synchronously inside one `readTransaction(db, (tx) => ...)` (keeping the `Promise<InboxPage>` return signature), skip page retrieval completely when `totalCount === 0`, and hydrate `repositoryName`, `rhythm`, `lastPromotedAt`, and `knownRepository` from `reposById`
- [X] T028 [US4] Update the existing `"the quiet order query plan"` test block in `tests/integration/notifications-route.test.ts` to assert both the type-unfiltered covering `notifications_repo_done_created_idx` scalar plan and the type-filtered covering `notifications_facets_idx` plan
- [X] T029 [US4] Verify User Story 4 tests pass by running `bun x vitest run tests/unit/notifications-query.test.ts tests/integration/notifications-route.test.ts`

**Checkpoint**: User Story 4 is independently complete and verified.

---

## Phase 7: User Story 5 - Lean Sync Bookkeeping, Range-Bounded Contributions, and Storage Hygiene (Priority: P2)

**Goal**: Batch multi-key `sync_state` reads/writes, convert `sync_state` `LIKE` prefix scans to PK-indexed `GLOB` scans, eliminate N+1 reads and unbatched writes in `retryPendingSubjects` and sync maintenance routines, and bound `GET /api/contributions?days=N` to the requested date window.

**Independent Test**: Seed a 25,000-row notification history, multi-year `contribution_days`, empty repositories, seed rows, pending retries/thread checks, and queued write-backs; verify `GLOB` PK range plans, single-lookup `readSyncStatus`, SQL-side maintenance parity with chunked transactional updates, and PK date-range scan on `?days=180` (`SC-007`, `SC-008`).

### Tests for User Story 5

> **NOTE: Write these tests FIRST and verify they FAIL before implementing T033-T037**

- [X] T030 [P] [US5] Write failing unit tests in `tests/unit/sync-maintenance.test.ts`: verify `readSyncStates` and `writeSyncStates` batch behavior, verify `pruneEmptyRepositories`, `migrateSeedToLive`, and `backfillDueDates` preserve exact return counts without full-table JS scans, verify `applyRemoteDone` skips `localUnread = 1` rows and chunks > 250 missing IDs atomically, and verify `reapplyPendingReads` ignores `done`/`unsubscribe` queue rows and chunks > 250 read IDs atomically
- [X] T031 [P] [US5] Write failing integration and query-plan tests in `tests/integration/sync-route.test.ts`: assert `EXPLAIN QUERY PLAN` for `readSubjectRetries` (`GLOB 'subjectRetry:*'`) and `readPendingThreadChecks` (`GLOB 'threadCheck:*'`) uses `SEARCH sync_state USING INDEX sqlite_autoindex_sync_state_1 (key>? AND key<?)` (zero `SCAN sync_state`), assert `retryPendingSubjects` batches notification lookups and stale deletes without N+1 per-row queries, assert `readSyncStatus` runs 1 `sync_state` query, assert `refreshUnreachableFlags` runs `SELECT DISTINCT repository_id` without pulling every open row, and assert post-drain healing chunks > 250 IDs inside one transaction
- [X] T032 [P] [US5] Write failing integration and query-plan tests in `tests/integration/contributions-route.test.ts`: seed multi-year records in `contribution_days` (e.g., 2024 and 2026) and assert `GET /api/contributions?days=180` executes `SEARCH contribution_days USING INDEX sqlite_autoindex_contribution_days_1 (date>=? AND date<=?)` and returns only dates inside the requested window

### Implementation for User Story 5

- [X] T033 [P] [US5] Implement `readSyncStates(db, keys)` (`inArray`) and `writeSyncStates(db, entries)` (single `writeTransaction` upsert), update `readSyncStatus`, and refactor `pruneEmptyRepositories` (`DELETE FROM repositories WHERE NOT EXISTS (...) RETURNING id`), `migrateSeedToLive` (`DELETE FROM notifications WHERE id GLOB 'n_*' RETURNING id`), `backfillDueDates` (`WHERE rhythm != 'immediate' AND next_due_at IS NULL` + `writeTransaction`), `applyRemoteDone` (`WHERE is_done = 0 AND local_unread = 0` + chunked `writeTransaction`), and `reapplyPendingReads` (`WHERE action = 'read'` + chunked `writeTransaction`) in `lib/sync.ts`
- [X] T034 [P] [US5] Replace `like(syncState.key, ...)` with `sql\`${syncState.key} GLOB ${`${PREFIX}*`}\`` in `readSubjectRetries` and batch candidate notification lookups (`chunkIds`) plus stale cleanup/backfill writes (`writeTransaction`) in `retryPendingSubjects` in `lib/subject-retries.ts`
- [X] T035 [P] [US5] Replace `like(syncState.key, ...)` with `sql\`${syncState.key} GLOB ${`${THREAD_CHECK_PREFIX}*`}\`` in `readPendingThreadChecks` in `lib/subject-states.ts`
- [X] T036 [US5] Update `POST` and `refreshUnreachableFlags` in `app/api/sync/route.ts` to batch `sync_state` reads/writes via `readSyncStates`/`writeSyncStates`, run `SELECT DISTINCT repository_id FROM notifications WHERE is_done = 0 AND id NOT GLOB 'n_*'`, and wrap chunked post-drain `doneIds`/`readIds` healing updates inside one `writeTransaction`
- [X] T037 [P] [US5] Update the `?days=N` branch of `GET` in `app/api/contributions/route.ts` to filter `contributionDays` with `and(gte(contributionDays.date, dates[0]!), lte(contributionDays.date, dates[dates.length - 1]!))`
- [X] T038 [US5] Verify User Story 5 tests pass by running `bun x vitest run tests/unit/sync-maintenance.test.ts tests/unit/sync.test.ts tests/unit/subject-states.test.ts tests/integration/sync-route.test.ts tests/integration/sync-performance.test.ts tests/integration/contributions-route.test.ts`

**Checkpoint**: All five user stories (US1 through US5) are independently complete and verified.

---

## Phase 8: Polish, Benchmarks, and Cross-Cutting Verification

**Purpose**: Extend offline benchmarks to lock in skewed-history gains and run full merge, coverage, and E2E gates

- [X] T039 Extend `scripts/perf/bench-sqlite.ts` and `tests/integration/perf-bench.test.ts` to benchmark skewed-history performance (90%-done scoped bulk `read`, 400-item `drainWritebacks` WAL bytes and rate-limit stop, queue health summary, type-unfiltered quiet-digest order, `age=7d` facets, and 7-repo multi-select) alongside the existing 500 / 2,500 / 10,000 benchmark suite
- [X] T040 Run `bun run perf:db` and confirm all metrics meet `SC-001` through `SC-008` thresholds in `specs/010-sqlite-storage-optimization/quickstart.md` (with no regression on 10,000-row `upsertThreads`)
- [X] T041 Run full fast merge gates (`make check`) and the merge-base coverage ratchet (`make coverage-check`) to verify zero typecheck, lint, test, or coverage regressions (`SC-009`)
- [X] T042 Run production build and Playwright end-to-end suite (`make build && make test-e2e`) to verify zero behavioral regressions (`SC-009`)
- [X] T043 Audit `git diff` across `db/`, `lib/`, `app/api/`, `scripts/perf/`, `tests/`, and `specs/010-sqlite-storage-optimization/` for public-repository hygiene (zero local paths, private repository names, or credentials) and Constitution compliance in `.specify/memory/constitution.md`

---

## Dependencies & Execution Order

### Phase Dependencies

- **Phase 1 (Setup)**: No dependencies. Starts immediately.
- **Phase 2 (Foundational)**: Depends on Phase 1. Blocks all user story phases (PRAGMAs, queue indexes, `repositories_rhythm_idx` removal, `readTransaction`).
- **Phase 3 (US1 - WAL & `drainWritebacks`, P1)**: Depends on Phase 2. Independently shippable MVP.
- **Phase 4 (US2 - Scoped bulk `actionableIds`, P1)**: Depends on Phase 2. Independent of US1 and US3.
- **Phase 5 (US3 - Queue health & queue indexes, P1)**: Depends on Phase 2 (`writeback_queue` indexes). Shares `lib/queue.ts` with US1, so run after T009-T010 if editing sequentially.
- **Phase 6 (US4 - Inbox snapshot, quiet order, open page, age facets, P2)**: Depends on Phase 2 (`readTransaction`). Touches `lib/notifications-query.ts`; independent of US1, US3, and US5 (coordinate with US2 only if `ageCondition` signature changes).
- **Phase 7 (US5 - Sync bookkeeping, maintenance, contributions, P2)**: Depends on Phase 2. Independent of US1-US4.
- **Phase 8 (Polish & Verification)**: Depends on all desired user stories completing.

### Within Each User Story

1. Write failing unit and integration tests first (Constitution Principle II).
2. Confirm tests fail for the expected reason before editing production code.
3. Implement minimal changes matching [contracts/storage-and-query-contracts.md](contracts/storage-and-query-contracts.md) and [data-model.md](data-model.md).
4. Re-run story test suites until green before moving on.

### Parallel Opportunities

- **Phase 2**: `T003` (`db/tx.ts`) and `T004` (`db/schema.ts`) can run in parallel.
- **Phase 3 (US1)**: `T007` (`tests/unit/queue.test.ts`) and `T008` (`tests/integration/sqlite-concurrency.test.ts`) can run in parallel.
- **Phase 5 (US3)**: `T016` (`tests/integration/queue-health-route.test.ts`) and `T017` (`tests/integration/queue-route.test.ts`) can run in parallel.
- **Phase 6 (US4)**: `T022` (`tests/unit/notifications-query.test.ts`) and `T023` (`tests/integration/notifications-route.test.ts`) can run in parallel.
- **Phase 7 (US5)**: All three test tasks (`T030`, `T031`, `T032`) can run in parallel, and four implementation tasks (`T033` `lib/sync.ts`, `T034` `lib/subject-retries.ts`, `T035` `lib/subject-states.ts`, `T037` `app/api/contributions/route.ts`) touch disjoint files and can run in parallel before `T036` (`app/api/sync/route.ts`).
- **Cross-story**: After Phase 2, US2 (`app/api/notifications/bulk/route.ts`), US4 (`lib/notifications-query.ts`), and US5 (`lib/sync.ts`, `lib/subject-retries.ts`, `lib/subject-states.ts`, `app/api/sync/route.ts`, `app/api/contributions/route.ts`) can proceed in parallel with US1/US3 (`lib/queue.ts`, `app/api/queue/**`).

---

## Parallel Example: User Story 5

```bash
# Write all failing tests for User Story 5 in parallel:
Task T030: tests/unit/sync-maintenance.test.ts
Task T031: tests/integration/sync-route.test.ts
Task T032: tests/integration/contributions-route.test.ts

# Implement disjoint modules in parallel after tests fail:
Task T033: lib/sync.ts
Task T034: lib/subject-retries.ts
Task T035: lib/subject-states.ts
Task T037: app/api/contributions/route.ts
```

---

## Implementation Strategy

### MVP First (Phase 1 + Phase 2 + User Story 1)

1. Complete Phase 1 baseline (`T001`) and Phase 2 foundational PRAGMAs/indexes/`readTransaction` (`T002`-`T006`).
2. Complete Phase 3 User Story 1 (`T007`-`T011`) to eliminate 82.5x background-drain WAL amplification, add `rate_limited` early stop, and cap steady WAL size.
3. Validate independently via `bun x vitest run tests/unit/queue.test.ts tests/integration/sqlite-concurrency.test.ts`.

### Incremental Delivery (Two-Milestone Option)

- **Milestone 1 (P1 Core Storage, Queue & Bulk)**: Phases 1-5 (`T001`-`T021`) deliver bounded WAL footprint, rate-limit-aware batched `drainWritebacks`, 47x faster scoped bulk `read`, and single-pass queue health plus chronological/partial queue indexes.
- **Milestone 2 (P2 Inbox Reads, Sync & Contributions)**: Phases 6-8 (`T022`-`T043`) deliver snapshot-consistent zero-match-skipping inbox reads, 7-10x faster quiet-digest ordering, join-free open-page reads, covering `age=7d` facets, batched/SQL-side sync maintenance, date-bounded contributions reads, and full offline benchmark plus E2E verification.
