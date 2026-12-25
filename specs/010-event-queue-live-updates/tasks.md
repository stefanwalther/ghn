# Tasks: Live Updates for the Event Queue Viewer

**Input**: Design documents from `/specs/010-event-queue-live-updates/`

**Prerequisites**: `plan.md` (required), `spec.md` (required for user stories), `research.md`, `data-model.md`, `contracts/queue-stream-api.md`, `quickstart.md`

**Tests**: Constitution Principle II mandates test-first development with the offline Vitest suite. Test tasks are included before implementation in every phase. Write each test first and confirm it FAILS before implementing the corresponding code.

**Organization**: Tasks are grouped by user story (P1 then P2) to deliver independently testable increments.

## Format: `[ID] [P?] [Story] Description`

- **[P]**: Can run in parallel (different files, no dependencies on incomplete tasks)
- **[Story]**: Which user story this task belongs to (`US1`, `US2`, `US3`); omitted in Setup, Foundational, and Polish phases
- Include exact repository-relative file paths in every task description

## Path Conventions

- Single Next.js App Router project: `app/`, `components/`, `lib/`, `db/`, `tests/` at repository root

## Phase 1: Setup (Shared Infrastructure)

**Purpose**: Ensure dependencies are present and establish a green baseline before changing queue and viewer code

- [X] T001 Install dependencies if absent (`bun install`) and record a green baseline across existing queue suites in `tests/unit/queue.test.ts`, `tests/integration/queue-route.test.ts`, `tests/integration/bulk-route.test.ts`, and `tests/component/event-queue-page.test.tsx`

---

## Phase 2: Foundational (Blocking Prerequisites)

**Purpose**: Build the shared snapshot reader, the `globalThis`-anchored coalescing event bus, test cache reset wiring, and post-commit notifications across every `writeback_queue` writer

**⚠️ CRITICAL**: No user story work can begin until this phase is complete

### Tests for Foundational Phase

> **NOTE: Write these tests FIRST and ensure they FAIL before implementation**

- [X] T002 [P] Write failing unit tests for `QueueEventBus` covering leading-plus-trailing coalescing with default `QUEUE_NOTIFY_COALESCE_MS = 200`, custom `coalesceMs`, subscribe/unsubscribe, `getQueueListenerCount()`, `globalThis.__ghnQueueEvents` singleton identity, `resetQueueEventBus()`, and `.unref?.()` timer hygiene in `tests/unit/queue-events.test.ts`
- [X] T003 [P] Write failing unit tests for `readQueueSnapshot(db, now)` (`items` ordered `created_at ASC, id ASC`, capped at `QUEUE_LIST_LIMIT = 500`, `health.depth` non-negative `COUNT(*)`, `health.oldestAgeMs = 0` when empty, `health.reasonBreakdown` grouping `null` `lastError` under `"unknown"` and summing to `depth`, `fetchedAt`), `clearQueuedWritebacksSync(tx, ids)` returning deleted count, and post-commit `notifyQueueChanged()` emission from `enqueueWriteback`, `enqueueWritebacks`, `markWritebacksFailed` (only when `ids.length > 0`), `drainWritebacks` (after delete or retry update, never on `skipped`), and `drainQueue` (only when `processed > 0`) in `tests/unit/queue.test.ts`
- [X] T004 [P] Write failing integration tests verifying `POST /api/notifications/bulk` emits a post-commit queue change notification on bulk enqueue and on `action === "unread"` when queued rows are deleted, and emits zero notifications on `action === "unread"` when no queued rows match in `tests/integration/bulk-route.test.ts`

### Implementation for Foundational Phase

- [X] T005 Implement `QueueEventBus` (`QUEUE_NOTIFY_COALESCE_MS = 200`, `globalThis.__ghnQueueEvents`, `subscribeQueueChanges`, `notifyQueueChanged`, `getQueueListenerCount`, `resetQueueEventBus`, single unref'd trailing timer) in `lib/queue-events.ts` (depends on T002)
- [X] T006 [P] Register `resetQueueEventBus()` inside `beforeEach` in `tests/support/reset-server-caches.ts` so every unit and integration test starts with zero listeners and timers (depends on T005)
- [X] T007 Export `QUEUE_LIST_LIMIT = 500`, `QueueSnapshotItem`, `QueueSnapshot`, `readQueueSnapshot(db, now)`, and `clearQueuedWritebacksSync(tx, ids)` (returning deleted count via `.returning({ id: writebackQueue.id }).all()`) and invoke `notifyQueueChanged()` post-commit across `enqueueWriteback`, `enqueueWritebacks`, `markWritebacksFailed`, `drainWritebacks`, and `drainQueue` in `lib/queue.ts` (depends on T003, T005)
- [X] T008 [P] Delegate `GET /api/queue` to `readQueueSnapshot(db, now)` while preserving `Cache-Control: no-store` and existing `{ items, health, fetchedAt }` response shape in `app/api/queue/route.ts` (depends on T007)
- [X] T009 [P] Replace the raw `writebackQueue` delete on `action === "unread"` with `clearQueuedWritebacksSync(tx, ids)` and call `notifyQueueChanged()` after `writeTransaction` commits (`commitAndPushLater` unconditionally, `unread` only when `cleared > 0`) in `app/api/notifications/bulk/route.ts` (depends on T004, T007)

**Checkpoint**: Foundation ready - all `writeback_queue` writers emit coalesced post-commit notifications and share one canonical 500-row snapshot reader; `tests/unit/queue-events.test.ts`, `tests/unit/queue.test.ts`, `tests/integration/queue-route.test.ts`, and `tests/integration/bulk-route.test.ts` pass.

---

## Phase 3: User Story 1 - Watch queue activity update live without refreshing (Priority: P1) 🎯 MVP

**Goal**: Stream live queue snapshots over `GET /api/queue/stream` with burst coalescing and idle comment heartbeats, and subscribe `/event-queue` via `useLiveQueue` so Pending count, Oldest wait, Failure mix, table rows, and last-updated timestamp update automatically in TanStack Query without manual refreshes.

**Independent Test**: Enable `eventQueue`, open `/event-queue`, trigger enqueue, retry failure, unread withdrawal, and background/sync drain changes, and confirm all summary cards and table rows (oldest first, capped at 500) update automatically within 1 second with zero manual refreshes and zero redundant snapshot pushes during idle periods.

### Tests for User Story 1

> **NOTE: Write these tests FIRST and ensure they FAIL before implementation**

- [X] T010 [P] [US1] Write failing integration tests for `GET /api/queue/stream` verifying SSE headers (`Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`), `retry: 3000` preamble, immediate initial `id: 1` `event: snapshot` JSON frame matching `QueueResponse`, live `snapshot` frames on enqueue/fail/unread/drain, burst coalescing settling on final state, `: keepalive` comment frames without `event: snapshot` while idle, and zero leaked listeners (`getQueueListenerCount() === 0`) after `request.signal` abort or `ReadableStream.cancel()` in `tests/integration/queue-stream-route.test.ts`
- [X] T011 [P] [US1] Write failing component tests with a controllable `EventSource` mock verifying live `snapshot` events update Pending count, Oldest wait, Failure mix, pending rows (`action` values `"done"`, `"read"`, `"unsubscribe"`), and empty-queue transition without clicking Refresh, cancel stale in-flight `GET /api/queue` fetches via `cancelQueries`, ignore malformed JSON/shape frames safely, and preserve existing `fetch`-only test cases in `tests/component/event-queue-page.test.tsx`

### Implementation for User Story 1

- [X] T012 [US1] Implement `GET /api/queue/stream` (`export const dynamic = "force-dynamic"`, SSE response headers per `specs/010-event-queue-live-updates/contracts/queue-stream-api.md`, `retry: 3000` preamble, immediate initial `event: snapshot` with monotonic `id`, serialized `inFlight`/`dirty` snapshot pump using `readQueueSnapshot`, `QUEUE_STREAM_HEARTBEAT_MS = 25_000` `: keepalive` comment timer with `.unref?.()`, and idempotent `close()` wired to `request.signal` abort, `ReadableStream.cancel()`, and enqueue errors) in `app/api/queue/stream/route.ts` (depends on T010)
- [X] T013 [US1] Extend `useQueue` with optional `refetchIntervalMs?: number | false` (default `false`) and add `useLiveQueue({ enabled })` opening `EventSource("/api/queue/stream")`, validating incoming `QueueResponse` frames (`Array.isArray(parsed.items)` and `typeof parsed.health?.depth === "number"`), calling `client.cancelQueries({ queryKey: queryKeys.queue() })` before `client.setQueryData(queryKeys.queue(), parsed)`, and returning `{ query, mode }` in `lib/queries.ts` (depends on T011, T012)
- [X] T014 [US1] Switch `EventQueuePage` from `useQueue` to `useLiveQueue({ enabled: mounted && enabled })` while preserving loading skeleton, feature-disabled notice, empty-queue state, error-with-Retry, and manual `Refresh` (`aria-label="Refresh event queue"`) behavior in `app/event-queue/page.tsx` (depends on T013)

**Checkpoint**: User Story 1 (MVP) is complete and independently testable via `tests/integration/queue-stream-route.test.ts` and `tests/component/event-queue-page.test.tsx`.

---

## Phase 4: User Story 2 - Keep updating seamlessly when the live connection drops (Priority: P2)

**Goal**: Automatically switch `/event-queue` to adaptive short polling (`2_000 ms` active while `depth > 0`, `15_000 ms` idle when `depth === 0`) whenever SSE drops, errors, or is unavailable, automatically retry SSE on bounded backoff (`[2_000, 4_000, 5_000]` ms) to resume live updates and stop polling once recovered, and display a subtle `Live` / `Polling` / `Connecting` badge beside the manual Refresh button.

**Independent Test**: Simulate an SSE drop on `/event-queue` while queue state changes, verify the header badge switches from `Live` to `Polling` and adaptive short polling updates the table, verify manual Refresh works in every mode, then allow SSE reconnect and verify the badge returns to `Live` and polling stops.

### Tests for User Story 2

> **NOTE: Write these tests FIRST and ensure they FAIL before implementation**

- [X] T015 [US2] Write failing component tests covering `EventSource` `onerror` closing the failed instance and enabling adaptive short polling (`2_000 ms` when `depth > 0`, `15_000 ms` when `depth === 0`), bounded reconnect backoff (`2_000 -> 4_000 -> 5_000 ms` cap), recovery back to `"live"` resetting backoff and stopping polling, immediate `"polling"` fallback when `typeof EventSource !== "function"`, header `<Badge>` text and `aria-label` (`"Live"` / `"Live updates connected"`, `"Polling"` / `"Fallback polling active"`, `"Connecting"` / `"Connecting to live updates"`), and manual Refresh working in every state in `tests/component/event-queue-page.test.tsx`

### Implementation for User Story 2

- [X] T016 [US2] Export `QUEUE_FALLBACK_ACTIVE_POLL_MS = 2_000`, `QUEUE_FALLBACK_IDLE_POLL_MS = 15_000`, `QUEUE_SSE_RECONNECT_DELAYS_MS = [2_000, 4_000, 5_000]`, and `LiveQueueMode = "idle" | "connecting" | "live" | "polling"`, and implement `onerror` close-and-fallback, adaptive `refetchIntervalMs`, bounded reconnect timer, `EventSource`-absent polling mode, and recovery-to-live transitions in `useLiveQueue` in `lib/queries.ts` (depends on T015)
- [X] T017 [US2] Add the subtle `<Badge variant="muted">` connection status indicator (static emerald dot + `"Live"`, static amber dot + `"Polling"`, or static muted dot + `"Connecting"`, hidden during `!mounted`, `!enabled`, and initial `isPending`, with matching `aria-label` and `title`) beside the manual `Refresh` button in `app/event-queue/page.tsx` (depends on T016)

**Checkpoint**: User Stories 1 and 2 both work independently; dropped streams degrade seamlessly to polling and recover automatically.

---

## Phase 5: User Story 3 - Stay dormant when disabled or away from the page (Priority: P2)

**Goal**: Guarantee zero SSE connections and zero fallback polling when the `eventQueue` flag is off, when on any other page, when unmounted, or while the Event queue tab is hidden, with immediate reconnect and refresh when returning to a visible tab.

**Independent Test**: Verify zero `EventSource` constructions and zero `/api/queue` requests when `eventQueue` is disabled; verify unmount and cross-tab flag disable immediately close `EventSource` and clear timers; verify `visibilitychange` to `"hidden"` suspends SSE and polling and returning to `"visible"` immediately reconnects and refreshes data.

### Tests for User Story 3

> **NOTE: Write these tests FIRST and ensure they FAIL before implementation**

- [X] T018 [US3] Write failing component tests verifying zero `EventSource` and zero `/api/queue` calls while `eventQueue` flag is off, immediate `EventSource.close()` and timer cleanup on unmount and on cross-tab `FEATURE_FLAGS_EVENT` / `storage` flag disable, and `document` `visibilitychange` suspending SSE and fallback polling when `"hidden"` and immediately reconnecting (or refetching in polling-only mode) when `"visible"` in `tests/component/event-queue-page.test.tsx`

### Implementation for User Story 3

- [X] T019 [US3] Wire `document` `visibilitychange` listener in `useLiveQueue` (`"hidden"` closes `EventSource`, clears reconnect timer, sets mode `"idle"` and `refetchIntervalMs` to `false`; `"visible"` immediately opens a fresh `EventSource` or calls `query.refetch()` when `EventSource` is unavailable) and enforce immediate cleanup on unmount or `enabled === false` in `lib/queries.ts` (depends on T018)
- [X] T020 [US3] Extend `tests/component/event-queue-flag.test.tsx` to assert toggling `eventQueue` off leaves zero active `EventSource` instances or queue fetches (depends on T019)

**Checkpoint**: All three user stories pass independently with zero background connections when disabled, navigated away, or hidden.

---

## Phase 6: Polish & Cross-Cutting Concerns

**Purpose**: End-to-end verification, merge gates, coverage ratchet, and manual quickstart walkthrough

- [X] T021 [P] Add Playwright E2E test verifying live updates on `/event-queue` (flag-off dormancy, live updates without clicking Refresh during triage/drain against the offline stand-in, and clean disconnect on navigation) in `tests/e2e/event-queue-live.spec.ts`
- [X] T022 Run all required merge gates (`bun run typecheck`, `bun run lint`, `bun run test:unit`, `bun run test:integration`, `bun run test:component`, `bun run coverage:check`) per `package.json` and `specs/010-event-queue-live-updates/quickstart.md`
- [X] T023 Execute the manual validation checklist (`make build && make start`, plus optional `bun run test:e2e -- tests/e2e/event-queue-live.spec.ts`) in `specs/010-event-queue-live-updates/quickstart.md` and confirm clean `git status`

---

## Dependencies & Execution Order

### Phase Dependencies

- **Setup (Phase 1)**: No dependencies - starts immediately (`T001`).
- **Foundational (Phase 2)**: Depends on Setup (`T001`) - BLOCKS all user stories (`T002` through `T009`).
- **User Story 1 (Phase 3, P1 - MVP)**: Depends on Foundational completion (`T009`) - delivers SSE stream + live TanStack Query updates (`T010` through `T014`).
- **User Story 2 (Phase 4, P2)**: Depends on US1 (`T014`) because fallback polling and header badge extend `useLiveQueue` and `EventQueuePage` (`T015` through `T017`).
- **User Story 3 (Phase 5, P2)**: Depends on US2 (`T016`) because hidden-tab suspension coordinates both `EventSource` and fallback `refetchIntervalMs` in `useLiveQueue` (`T018` through `T020`).
- **Polish (Phase 6)**: Depends on all three user stories (`T020`) (`T021` through `T023`).

### User Story Dependencies

- **US1 (P1)**: Independent after Foundational (Phase 2). Delivers full live-updating viewer MVP.
- **US2 (P2)**: Extends US1's `useLiveQueue` and `EventQueuePage` with fallback polling, bounded reconnect, and header badge.
- **US3 (P2)**: Extends `useLiveQueue` with hidden-tab suspension and verifies flag-off / unmount teardown across both live and polling paths.

### Within Each Phase

- Tests MUST be written and confirmed FAILING before implementation (Constitution Principle II).
- Event bus (`lib/queue-events.ts`) before queue writers (`lib/queue.ts`) and route wiring (`app/api/queue/route.ts`, `app/api/notifications/bulk/route.ts`).
- Server SSE route (`app/api/queue/stream/route.ts`) before client hook (`lib/queries.ts`) before page UI (`app/event-queue/page.tsx`).

### Parallel Opportunities

- **Foundational tests**: `T002`, `T003`, and `T004` run in parallel (three separate test files).
- **Foundational wiring**: `T006` runs in parallel with `T007` after `T005`; `T008` and `T009` run in parallel after `T007` (different route files).
- **User Story 1 tests**: `T010` and `T011` run in parallel (integration vs component test files).
- **Polish**: `T021` (new E2E spec) can be authored in parallel with `T022` (fast merge gates).

---

## Parallel Example: Foundational and User Story 1

```bash
# Foundational TDD tests in parallel (three separate files):
Task: "T002 [P] Unit tests for QueueEventBus in tests/unit/queue-events.test.ts"
Task: "T003 [P] Unit tests for readQueueSnapshot, clearQueuedWritebacksSync, and queue writers in tests/unit/queue.test.ts"
Task: "T004 [P] Integration tests for bulk enqueue and unread queue notifications in tests/integration/bulk-route.test.ts"

# Foundational route delegations in parallel after T007:
Task: "T008 [P] Delegate GET /api/queue to readQueueSnapshot in app/api/queue/route.ts"
Task: "T009 [P] Wire clearQueuedWritebacksSync and post-commit notifyQueueChanged in app/api/notifications/bulk/route.ts"

# User Story 1 TDD tests in parallel:
Task: "T010 [P] [US1] Integration tests for GET /api/queue/stream in tests/integration/queue-stream-route.test.ts"
Task: "T011 [P] [US1] Component tests for live EventSource updates in tests/component/event-queue-page.test.tsx"
```

---

## Implementation Strategy

### MVP First (User Story 1 Only)

1. Complete Phase 1: Setup (`T001`).
2. Complete Phase 2: Foundational (`T002`-`T009`).
3. Complete Phase 3: User Story 1 (`T010`-`T014`).
4. **STOP and VALIDATE**: Confirm live updates work end to end on `/event-queue` with `tests/integration/queue-stream-route.test.ts` and `tests/component/event-queue-page.test.tsx`.

### Incremental Delivery

1. Setup + Foundational (`T001`-`T009`) -> canonical snapshot reader + coalesced post-commit notifications.
2. User Story 1 (`T010`-`T014`) -> live SSE streaming viewer (MVP).
3. User Story 2 (`T015`-`T017`) -> resilient short-polling fallback, bounded SSE reconnect, and `Live`/`Polling` header badge.
4. User Story 3 (`T018`-`T020`) -> hidden-tab suspension and verified zero-traffic dormancy when disabled or navigated away.
5. Polish (`T021`-`T023`) -> optional Playwright E2E, full 5-gate verification, coverage ratchet, and manual quickstart check.

---

## Notes

- `[P]` tasks touch distinct files with no unmet dependencies.
- `[US#]` labels map every story task to its user story in `specs/010-event-queue-live-updates/spec.md`.
- Keep commits small and conventional per Constitution Principle V; verify tests fail before writing production code per Principle II.
- Check the coverage ratchet (`bun run coverage:check`) after adding `lib/queue-events.ts` and `app/api/queue/stream/route.ts` so every branch stays covered.
