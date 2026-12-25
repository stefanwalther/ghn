# Quickstart Validation Guide: Local Storage Performance and Footprint Optimization

**Feature**: [spec.md](spec.md) | **Plan**: [plan.md](plan.md) | **Date**: 2026-12-09

This guide lists the offline runnable checks that validate all functional requirements (`FR-001` through `FR-019`) and measurable outcomes (`SC-001` through `SC-009`) against synthetic SQLite databases under `os.tmpdir()` and the local GitHub stand-in, with zero network calls outside loopback and zero contact with any real user database.

---

## Prerequisites

- Bun installed (`bun --version`) and dependencies synced (`make install`)
- No real GitHub credentials required (tests inject deterministic stand-in URLs and isolated scratch databases)

---

## 1. Fast Merge Gates and Coverage Ratchet

Run all five mandatory local gates plus the merge-base coverage ratchet:

```bash
make check
make test-coverage
make coverage-check
```

Expected outcome:
- `typecheck`, `lint`, `test:unit`, `test:integration`, `test:component`, `test-help`, and `test-build-version` exit `0` (`SC-009`).
- `coverage-check` reports zero coverage regression against merge base (`SC-009`).
- `tests/integration/no-network.test.ts` passes with zero external traffic.

---

## 2. Targeted Storage, Query-Plan, and Concurrency Integration Tests

Run the integration suites covering every contract in [contracts/storage-and-query-contracts.md](contracts/storage-and-query-contracts.md) and [data-model.md](data-model.md):

```bash
bun x vitest run \
  tests/integration/sqlite-concurrency.test.ts \
  tests/integration/notifications-route.test.ts \
  tests/integration/bulk-route.test.ts \
  tests/integration/queue-health-route.test.ts \
  tests/integration/queue-route.test.ts \
  tests/integration/sync-route.test.ts \
  tests/integration/sync-performance.test.ts \
  tests/integration/contributions-route.test.ts \
  tests/integration/perf-bench.test.ts
```

What these suites verify:
- **PRAGMAs & schema upgrades (`SC-001`, `SC-008`)**: `wal_autocheckpoint = 250`, `temp_store = 2` (`MEMORY`), `repositories_rhythm_idx` absent (and dropped cleanly from legacy DBs), `writeback_queue_created_idx` and `writeback_queue_failed_idx` present, `readTransaction` synchronous enforcement and WAL snapshot consistency.
- **Background drain batching & rate-limit stop (`SC-001`, `SC-002`)**: `drainWritebacks` halts on `rate_limited` leaving unclaimed items untouched, commits in batches (`DRAIN_COMMIT_BATCH = 200`), respects withdrawn `mark unread` intents, and preserves ABA safety on replaced rows.
- **Scoped bulk resolution (`SC-003`)**: `POST /api/notifications/bulk` (`action: "read"` and `"done"`) uses covering index `notifications_facets_idx` for scoped states, matches sidebar counts identically, and chunks > 200 ID validations.
- **Queue polling & listing (`SC-004`)**: `GET /api/queue/health` runs a single covering query; `GET /api/queue` avoids `TEMP B-TREE FOR ORDER BY`; `queueHealth` runs one grouped pass; `failedWritebackDepth` hits partial index `writeback_queue_failed_idx`.
- **Inbox reads & query plans (`SC-005`, `SC-006`)**: `readInboxPage` executes inside one `readTransaction`, skips `inboxPageQuery` when `totalCount === 0`, uses covering `LIMIT 1` seeks for type-unfiltered quiet-digest order, excludes quiet repos without `LEFT JOIN` on open reads, and keeps `inboxFacetQuery` on covering `notifications_facets_idx` under `age=7d`.
- **Sync maintenance & contributions (`SC-007`)**: `sync_state` prefix lookups use PK range seeks (`GLOB`), `pruneEmptyRepositories` / `migrateSeedToLive` / `backfillDueDates` / `refreshUnreachableFlags` / `applyRemoteDone` / `reapplyPendingReads` execute SQL-side with chunked transactional updates, and `GET /api/contributions?days=180` uses a PK date-range scan.

---

## 3. Offline SQLite Benchmark (Existing + Skewed-History Scenarios)

Run the offline SQLite benchmark (extended to measure skewed 90%-done history, 400-item background drain WAL growth, scoped bulk read, queue health, quiet order, age-filtered facets, and 7-repo multi-select alongside existing 500 / 2,500 / 10,000 metrics):

```bash
bun run perf:db
```

### Pass Criteria and Verification Sources

`bun run perf:db` reports current-branch timings, 400-item drain WAL bytes, and rate-limit cutoff directly. Plan invariants, snapshot consistency, and settled 1.25x footprint checks are enforced by the Section 2 Vitest suites. Relative speedup multipliers compare current-branch runs against the `main` (`v0.18.1`) baseline recorded in [research.md](research.md) (or by re-running the benchmark on the merge-base commit).

| Check | Spec Criterion | Directly Measured by `bun run perf:db` / Section 2 Tests | Baseline Comparison (vs `main` in [research.md](research.md)) |
| --- | --- | --- | --- |
| 400-item `drainWritebacks` WAL growth & steady footprint | `SC-001` | `perf:db` & `sqlite-concurrency.test.ts`: < 100 KB pre-checkpoint peak WAL (`72.5 KB`) and `0.0 KB` settled WAL on 400-item drain; `sqlite-concurrency.test.ts`: settled `db + -wal + -shm <= 1.25x` on the ~350 KB fixture (where the live 32 KB `-shm` fits inside 0.25x headroom) with automatic reader-blocked retry | Down from 1,662 KB drain WAL and 2.3x to 7.1x local workspace bloat |
| 400-item `drainWritebacks` rate-limit cutoff | `SC-002` | `perf:db` & `sqlite-concurrency.test.ts`: 0 remote calls and 0 attempt increments on unclaimed rows after rate limit | N/A (absolute behavioral invariant) |
| 5-repo scoped bulk `read` @ 25k rows (90% done) | `SC-003` | `perf:db`: < 1 ms current-path latency; `bulk-route.test.ts`: covering `notifications_facets_idx` plan with 0 out-of-scope rows inspected | >= 20x faster than unscoped JS post-filtering on `main` (3.900 ms baseline) |
| Queue health polling, list, & failed depth (400+ rows) | `SC-004` | `perf:db`: health summary < 0.5 ms and failed depth < 0.1 ms; `queue-health-route.test.ts` & `queue-route.test.ts`: 1 covering pass and no `TEMP B-TREE` | >= 4x faster than three-pass `queueHealth` on `main` (0.048 ms baseline) |
| Empty-match skip, quiet order, & open-page path @ 25k | `SC-005` | `perf:db` (`benchSkewed`, 25k rows / 40 repos / 25 quiet): `quiet-digest order (25 repos)` < 0.5 ms and live `open-page (70% quiet)` join-free vs legacy `LEFT JOIN` comparison (>= 20% faster); `notifications-route.test.ts` & `notifications-query.test.ts`: 0 page queries when `totalCount === 0`, single `readTransaction` snapshot, join-free open page plan | Quiet order >= 5x faster than `main` (0.270 ms baseline in `research.md`); `open-page (70% quiet)` speedup evaluated live on the identical `benchSkewed` fixture (`0.289 ms` vs `0.438 ms` join, 32-34% faster) |
| `age=7d` facets & 7-repo multi-select @ 25k skewed | `SC-006` | `perf:db` (`benchSkewed`, 25k rows / 40 repos / 25 quiet): `age=7d covering facets` < 1 ms and live apples-to-apples `7-repo multi-select inbox` complete `readInboxPage` vs complete legacy reader comparison on the same fixture; `notifications-route.test.ts`: covering `notifications_facets_idx` plan | `age=7d` facets >= 2x faster than `main` (0.997 ms baseline in `research.md`); `7-repo multi-select inbox` evaluated live on the identical `benchSkewed` fixture (`0.937 ms` vs `1.129 ms` complete legacy reader in `research.md`) |
| Sync maintenance & 180-day contributions @ 25k | `SC-007` | `sync-route.test.ts`, `sync-maintenance.test.ts`, & `contributions-route.test.ts`: SQL-side pruning, `GLOB` PK seeks, batched `sync_state`, PK date-range scan | Empty-repo prune >= 10x faster and seed cleanup < 1 ms vs `main` (1.272 ms / 1.209 ms baselines) |
| 10,000-row `upsertThreads` & upgrade hygiene | `SC-008` | `perf:db`: 500 / 2,500 / 10,000 insert & update timings; `sqlite-concurrency.test.ts`: zero data loss and `repositories_rhythm_idx` dropped | Insert/update throughput <= `main` `bun run perf:db` baseline |

---

## 4. Production Build and End-to-End Regression Check

```bash
make build
make test-e2e
```

Expected outcome:
- Production `.next/` bundle compiles cleanly.
- All Playwright E2E specs pass with zero behavioral regressions (`SC-009`).
