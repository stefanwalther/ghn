# Implementation Plan: Local Storage Performance and Footprint Optimization

**Branch**: `t3/optimize-sqlite-usage-logs` | **Date**: 2026-12-09 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `specs/010-sqlite-storage-optimization/spec.md`

## Summary

Implement the ten verified SQLite storage, index, WAL, and query optimizations surfaced from real usage logs and local workspace databases on top of `v0.18.1` (PR #175 and PR #176):

1. **Core storage, WAL, queue, and bulk triage (P1, US1-US3)**:
   - Add `PRAGMA wal_autocheckpoint = 250` and `PRAGMA temp_store = MEMORY` in `db/ensure-schema.ts`.
   - Refactor `drainWritebacks` in `lib/queue.ts` to stop immediately on `rate_limited` and commit outcomes in atomic batches (`DRAIN_COMMIT_BATCH = 100`) while preserving pre-dispatch withdrawal checks and ABA-safe `id` deletes.
   - Push `stateCondition`, `typeCondition`, and `ageCondition` into SQL inside `actionableIds` (`app/api/notifications/bulk/route.ts`) and chunk `existing` ID validation.
   - Add single-pass `queueHealthSummary` for `GET /api/queue/health`, collapse `queueHealth` into one grouped query, and add `writeback_queue_created_idx (created_at, id)` plus partial `writeback_queue_failed_idx (id) WHERE attempts > 0 OR last_error IS NOT NULL`.
2. **Inbox read paths, sync maintenance, contributions, and index hygiene (P2, US4-US5)**:
   - Add synchronous `readTransaction` (`BEGIN DEFERRED`) in `db/tx.ts`, wrap `readInboxPage` for single-snapshot consistency, and skip `inboxPageQuery` when `totalCount === 0`.
   - Switch type-unfiltered `inboxQuietOrderQuery` to correlated covering `LIMIT 1` seeks on `notifications_repo_done_created_idx`, remove `LEFT JOIN repositories` on open-only `inboxPageQuery` when quiet repo IDs are precomputed, and guard `inboxFacetQuery` age filters with unary `+created_at` to keep covering `notifications_facets_idx` without enabling uniform `ANALYZE`.
   - Drop unused `repositories_rhythm_idx`, batch `sync_state` reads/writes, convert `LIKE` prefix scans to PK-indexed `GLOB` scans, batch `retryPendingSubjects`, move sync maintenance filters/dedupe into SQL with chunked transactional updates, and bound `GET /api/contributions?days=N` to the requested date window.

The work is structured in two clean vertical milestones (P1 core WAL/queue/bulk; P2 inbox/sync/contributions/hygiene) that can land together in one focused PR (~12 production files) or split cleanly into two sequential PRs per Constitution V.

## Technical Context

**Language/Version**: TypeScript (strict mode) on Bun 1.3 runtime; Next.js 15 App Router

**Primary Dependencies**: Drizzle ORM `0.45.2` over `bun:sqlite` (SQLite 3.51.0 in production) and `node:sqlite` via `BetterSQLiteSession` (`tests/support/db-client.node.ts`, SQLite 3.50.4 in Vitest integration tests); Next.js 15 API route handlers

**Storage**: Local SQLite database in WAL mode (`~/.local/share/ghn/ghn.db`, worktree-isolated under `worktrees/<slug>/ghn.db`, overridable via `GHN_DB_PATH` / `config.json`)

**Testing**: Vitest 5 (`unit`, `integration`, `component` projects on Node), Playwright E2E against built production server + local GitHub stand-in (`tests/support/github-stand-in.ts`), plus offline SQLite benchmark (`scripts/perf/bench-sqlite.ts`) using `os.tmpdir()` scratch databases; gates `make check` (`typecheck`, `lint`, `test:fast`, `test-help`, `test-build-version`) and `make coverage-check`

**Target Platform**: Local-first desktop web application running on macOS and Linux (plus Docker container image)

**Project Type**: Single-project full-stack Next.js web application (`app/`, `components/`, `lib/`, `db/`, `scripts/`, `tests/`)

**Performance Goals**:
- 400-item `drainWritebacks` WAL growth: < 100 KB per batch (down from 1,662 KB); steady on-disk footprint <= 1.25x compacted DB size (`SC-001`)
- Rate-limit stop in `drainWritebacks`: 0 remote calls and 0 attempt increments on unclaimed rows (`SC-002`)
- 5-repo scoped bulk `read` @ 25,000 rows (90% done): < 1 ms via covering index (`SC-003`)
- `GET /api/queue/health` (400+ rows): 1 read pass in < 0.5 ms; `GET /api/queue`: no `TEMP B-TREE`; `failedWritebackDepth` when 0 failed: < 0.1 ms (`SC-004`)
- `readInboxPage`: 0 page queries when `totalCount === 0`, type-unfiltered quiet order < 0.5 ms, open-inbox page >= 20% faster on 70% quiet open rows, single WAL snapshot (`SC-005`)
- `age=7d` facets @ 25,000 skewed rows: < 1 ms covering index scan, zero regression on 7-repo multi-select (`SC-006`)
- Sync maintenance @ 25,000 rows: `pruneEmptyRepositories` >= 10x faster, `migrateSeedToLive` < 1 ms, date-bounded contributions read, batched `sync_state` (`SC-007`)

**Constraints**:
- Zero real GitHub contact and zero real user-DB writes in tests or benchmarks (Constitution II)
- Zero secret files, credentials, personal paths, or private repository names in tracked artifacts (Constitution I & public-repo boundary)
- 100% HTTP response compatibility across all routes; zero table column changes
- Idempotent, zero-data-loss upgrade on existing SQLite databases when opened by `ensureSchema`
- Identical behavior across both `bun:sqlite` (3.51.0) and `node:sqlite` (3.50.4)

**Scale/Scope**: Real skewed histories of 3,000 to 25,000+ notifications (85% to 90%+ completed), 60 to 200+ repositories (15 to 45+ quiet weekly), 400+ queued write-backs, and multi-year daily contribution logs

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

### Pre-Research Gate Evaluation

- **I. Local-First, No Secret Files**: **PASS**. All changes are strictly local SQLite storage, query, and transaction improvements. No authentication, token handling, or secret files are touched.
- **II. Test-First With Offline Suite (NON-NEGOTIABLE)**: **PASS with obligation**. Every optimization starts with failing unit/integration tests covering exact behavior, `EXPLAIN QUERY PLAN` invariants, WAL/batching behavior, and concurrency on `node:sqlite` and `os.tmpdir()` scratch DBs against the local GitHub stand-in. Note one existing plan test in `tests/integration/notifications-route.test.ts:766` ("the quiet order query plan") explicitly asserts the old `notifications_facets_idx` plan for type-unfiltered quiet order; that test MUST be updated to assert the new covering `notifications_repo_done_created_idx` scalar plan while adding a companion test verifying the type-filtered `notifications_facets_idx` fallback.
- **III. Simplicity Over Abstraction**: **PASS with tracked exceptions**. Zero new tables, zero new HTTP endpoints, zero new client state or dependencies. Net schema complexity changes by +1 index overall (+2 small `writeback_queue` indexes, -1 dead `repositories_rhythm_idx`). The five localized additions (`writeback_queue` indexes, `readTransaction`, unary `+created_at` guard, dual-path `inboxQuietOrderQuery`, `DRAIN_COMMIT_BATCH` wave-flush) are documented in Complexity Tracking below with rejected simpler alternatives.
- **IV. Gates Before Merge**: **PASS with obligation**. All five fast gates (`make check`) plus `make coverage-check` MUST pass with zero coverage drop, plus `bun run perf:db` and `make build && make test-e2e` verification before PR readiness.
- **V. Small Reviewable Changes**: **PASS**. Changes touch only the database, queue, inbox query, sync, and contributions server layers (~12 production files) with zero UI/component churn, and cleanly divide into Milestone 1 (P1 WAL/queue/bulk) and Milestone 2 (P2 inbox/sync/contributions/hygiene) so they can ship as one focused PR or two small stacked PRs.

### Post-Design Re-Check (2026-12-09)

- **Principle I**: Verified across [research.md](research.md), [data-model.md](data-model.md), and [contracts/storage-and-query-contracts.md](contracts/storage-and-query-contracts.md). Zero credential changes, zero external services, and zero private paths/repo names in tracked docs.
- **Principle II**: Verified. All `node:sqlite` 3.50.4 and `bun:sqlite` 3.51.0 capabilities (`PRAGMA wal_autocheckpoint`, `PRAGMA temp_store`, partial index syntax, Drizzle `.where()`, `BEGIN DEFERRED` synchronous transactions, `GLOB` PK range plans) were empirically verified in Phase 0. [quickstart.md](quickstart.md) defines complete offline verification for `SC-001` through `SC-009`.
- **Principle III**: Verified. Rejected unnecessary complexity explicitly (no duplicate partial notification indexes, no `WITHOUT ROWID` table rebuilds, no `writeback_queue_read_idx` partial index, no unconditional `ANALYZE`, no `mmap_size` tuning, no `foreign_keys` migration). Every retained addition is justified in Complexity Tracking.
- **Principle IV & V**: Verified. Every FR (`FR-001` through `FR-019`) maps cleanly to targeted files and offline tests with clear upgrade idempotency and benchmark gates. No vacuous passes remain.

## Project Structure

### Documentation (this feature)

```text
specs/010-sqlite-storage-optimization/
├── spec.md                                     # Technology-agnostic requirements & budgets
├── checklists/
│   └── requirements.md                         # Validated specification quality checklist
├── plan.md                                     # This file (architecture & design plan)
├── research.md                                 # Phase 0 baseline benchmarks & 10 decisions
├── data-model.md                               # PRAGMAs, index deltas, tx model, drain state machine
├── quickstart.md                               # Offline validation & benchmark guide
├── contracts/
│   └── storage-and-query-contracts.md          # Route, query-plan, and upgrade contracts
└── tasks.md                                    # Phase 2 output (/speckit-tasks - created next)
```

### Source Code (repository root)

```text
db/
├── schema.ts                                   # Drop repositories_rhythm_idx; add writeback_queue created & failed partial indexes
├── ensure-schema.ts                            # Add wal_autocheckpoint=250 & temp_store=MEMORY; drop repositories_rhythm_idx; create queue indexes
└── tx.ts                                       # Add readTransaction (BEGIN DEFERRED, sync guard) alongside writeTransaction

lib/
├── queue.ts                                    # queueHealthSummary (1 query), 1-pass queueHealth, batched + rate-limit-stopping drainWritebacks
├── notifications-query.ts                      # readTransaction snapshot, totalCount===0 skip, covering LIMIT 1 quiet order, open-page join removal, +created_at facet guard
├── sync.ts                                     # readSyncStates/writeSyncStates batching; SQL-side pruneEmptyRepositories, migrateSeedToLive, backfillDueDates, applyRemoteDone, reapplyPendingReads
├── subject-retries.ts                          # GLOB PK range scan; chunked pre-fetch and transactional stale cleanup in retryPendingSubjects
└── subject-states.ts                           # GLOB PK range scan in readPendingThreadChecks

app/api/
├── queue/health/route.ts                       # Switch from queueHealth to lightweight queueHealthSummary
├── notifications/bulk/route.ts                 # Push state/type/age predicates into SQL actionableIds; chunk existing ID validation
├── sync/route.ts                               # Batch sync_state reads/writes; DISTINCT SQL refreshUnreachableFlags; transactional chunked post-drain heal
└── contributions/route.ts                      # Date-range filter (gte/lte) on contributionDays for ?days=N

scripts/perf/
└── bench-sqlite.ts                             # Add skewed-history & drainWritebacks WAL/queue/bulk/inbox benchmarks alongside existing sizes

tests/integration/
├── sqlite-concurrency.test.ts                  # Assert new PRAGMAs, dropped/added indexes, upgrade idempotency, readTransaction snapshot & sync guard
├── queue-health-route.test.ts                  # Assert single-pass summary behavior & query plans
├── queue-route.test.ts                         # Assert single-pass grouped health & no-temp-B-tree chronological plan
├── bulk-route.test.ts                          # Assert SQL-scoped actionableIds parity & covering index plan, chunked validation, batched/rate-limit drainWritebacks
├── notifications-route.test.ts                 # Assert snapshot consistency, totalCount===0 skip, updated quiet-order plans, open-page fast path, age=7d covering facet plan
├── sync-route.test.ts                          # Assert GLOB prefix plans, batched sync_state, SQL-side maintenance parity & chunking
├── sync-performance.test.ts                    # Verify zero regression on realistic sync workloads
└── contributions-route.test.ts                 # Assert date-range PK scan & multi-year archive isolation
```

**Structure Decision**: Single-project Next.js layout matching the existing repository (`db/`, `lib/`, `app/api/`, `scripts/perf/`, `tests/integration/`). All changes stay strictly inside server-side storage, query, and route modules with zero changes to `components/` or client-side state.

## Complexity Tracking

| Addition | Why Needed | Simpler Alternative Rejected Because |
| --- | --- | --- |
| Two `writeback_queue` indexes (`writeback_queue_created_idx` and partial `writeback_queue_failed_idx`) | `GET /api/queue/health` is the hottest route (every 15 s), `GET /api/queue` sorts by `(created_at, id)`, and `failedWritebackDepth` runs on every `GET /api/notifications` | Relying on `writeback_queue_thread_action_idx` forces table scans + temp B-tree sorts on every poll and scans all healthy in-flight rows on every inbox load |
| `readTransaction` (`BEGIN DEFERRED`) in `db/tx.ts` | Ensures `repositories`, `inboxFacetQuery`, `inboxQuietOrderQuery`, and `inboxPageQuery` share one WAL snapshot so skipping `inboxPageQuery` when `totalCount === 0` is race-free | Running separate autocommit `SELECT`s allows a concurrent sync commit to make `totalCount` and `mainFlow` disagree; `BEGIN IMMEDIATE` would needlessly serialize concurrent inbox reads behind writers |
| Wave-batched commits (`DRAIN_COMMIT_BATCH = 100`) in `drainWritebacks` | Cuts 400-row WAL growth from 1,662 KB to ~72.5 KB (under 100 KB `SC-001`) while still updating `/api/queue/health` incrementally during large drains | Autocommit per row caused the 2 to 3 MB WAL bloat; `batchSize = 32` produced 152.9 KB WAL; a single end-of-drain transaction would freeze the progress bar for 60+ s on 1,000-item drains |
| Dual-path `inboxQuietOrderQuery` (covering `LIMIT 1` subquery when untyped; `notifications_facets_idx` when typed) | Cuts type-unfiltered quiet-digest ordering 7x to 10x (0.158 ms -> 0.016 ms on 933 quiet rows) without adding new columns to `notifications_repo_done_created_idx` | Folding `max(printf(...))` into `inboxFacetQuery` penalizes every main-flow row even when zero repos are quiet; keeping only `GROUP BY` scans all quiet rows every load |
| Unary `+created_at` guard on `inboxFacetQuery` age bounds | Keeps age-filtered facets (`age=7d`) on covering `notifications_facets_idx` (0.997 ms -> 0.415 ms at 25k rows) without enabling `ANALYZE` | Enabling unconditional `ANALYZE` regressed 7-repo multi-select inbox reads 4x (0.028 ms -> 0.117 ms at 10k rows) because `bun:sqlite` lacks `SQLITE_ENABLE_STAT4` histograms |
