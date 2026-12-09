# Implementation Plan: Live Updates for the Event Queue Viewer

**Branch**: `t3/evaluate-recalled-issue` | **Date**: 2026-12-08 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `/specs/010-event-queue-live-updates/spec.md`

## Summary

Make the feature-flagged `/event-queue` viewer update live while open without manual refreshes. Extract a shared `readQueueSnapshot` helper in `lib/queue.ts`, add a `globalThis`-anchored in-process `QueueEventBus` (`lib/queue-events.ts`) with leading-plus-trailing coalescing notified post-commit by every `writeback_queue` mutation (including unread withdrawals), expose a read-only SSE route at `GET /api/queue/stream` using Web `ReadableStream` with idle comment heartbeats and abort teardown, and add `useLiveQueue` in `lib/queries.ts` to write incoming snapshots into TanStack Query (`queryKeys.queue()`) while automatically falling back to adaptive short polling (`2s` active / `15s` idle) with bounded reconnect backoff whenever SSE is unavailable or drops. Approach follows `research.md` Decisions 1 through 6.

## Technical Context

**Language/Version**: TypeScript 5.7 on Bun (prod/dev) and Node 22 (Vitest), Next.js 15.1.6, React 19

**Primary Dependencies**: `@tanstack/react-query` 5.104, Drizzle ORM 0.45 (`bun:sqlite` prod, `sqlite-proxy` over `node:sqlite` in tests), Next.js App Router Web Streams (`ReadableStream`), standard browser `EventSource`, existing Tailwind 4 + `Badge` UI component

**Storage**: Existing local SQLite `writeback_queue` table (`db/schema.ts` + `db/ensure-schema.ts`); no schema or migration changes

**Testing**: Vitest 5 (`unit`, `integration`, `component` projects with `happy-dom` and `@testing-library/react`, v8 coverage ratchet); Playwright E2E out of the fast gate against built app + offline GitHub stand-in

**Target Platform**: Single-process local Next.js server (`bun --bun next start` / `next dev`) and Docker on port `21120`; modern desktop browsers

**Project Type**: Local-first full-stack Next.js web application (single project)

**Performance Goals**: Live updates appear within 1 second of committed queue changes (SC-001); 500-row burst drains coalesce to at most ~5 snapshots/sec and settle within 1 second of completion (SC-002); zero snapshot pushes or idle redraws over 60 idle seconds (SC-004); fallback polling within 5 seconds of drop and SSE recovery within 10 seconds of connectivity return (SC-003)

**Constraints**: Single process with no external message broker; strictly gated behind the `eventQueue` feature flag and open visible `/event-queue` page; zero schema changes; zero new npm packages; no live GitHub calls in tests; Web-standard APIs only so Vitest on Node and Bun runtime execute identical route code

**Scale/Scope**: Single-user local inbox; bursts up to 1,000 to 2,000 queued rows with existing 500-row table display cap; scoped to `/event-queue` only (leaves `EventQueueProgressbar` and sync drain batching untouched)

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

### Pre-research check

- **I. Local-First, No Secret Files**: PASS. Local SQLite and an in-process event bus only; no credentials, tokens, bindings, or external services added.
- **II. Test-First With Offline Suite (NON-NEGOTIABLE)**: PASS. Every new module and behavior maps to offline TDD seams: unit tests for `QueueEventBus` coalescing and queue writers, integration tests for `GET /api/queue/stream` and `POST /api/notifications/bulk` unread notifications, component tests for `useLiveQueue` and `app/event-queue/page.tsx`, plus optional E2E against the offline stand-in.
- **III. Simplicity Over Abstraction**: EXCEPTION JUSTIFIED (recorded in Complexity Tracking below). Adds one new backend route (`app/api/queue/stream/route.ts`) and one small in-process notifier (`lib/queue-events.ts`) instead of pure client polling. Server state remains in TanStack Query (no Zustand, no schema change, no new dependencies).
- **IV. Gates Before Merge**: PASS. Plan targets all five required gates (`typecheck`, `lint`, `test:unit`, `test:integration`, `test:component`) plus the merge-base coverage ratchet (`coverage:check`), with explicit test files covering every new source file.
- **V. Small Reviewable Changes**: PASS. Scoped to one feature (live updates on `/event-queue`), leaves `EventQueueProgressbar` and sync transaction batching untouched, and splits cleanly into 3 linear vertical slices for one reviewable PR.

### Post-design re-check

- **I. Local-First, No Secret Files**: PASS (unchanged). `GET /api/queue/stream` reads only local SQLite via the existing `db/client.ts` handle.
- **II. Test-First With Offline Suite (NON-NEGOTIABLE)**: PASS. Phase 1 contracts specify deterministic seams: injectable `coalesceMs` on `QueueEventBus`, `resetQueueEventBus()` wired into `tests/support/reset-server-caches.ts`, `request.signal` abort testing in Node integration tests, and backward compatibility when `EventSource` is undefined in `happy-dom` component tests.
- **III. Simplicity Over Abstraction**: PASS WITH RECORDED EXCEPTION. Complexity Tracking documents why SSE + in-process notifier was chosen over client-only polling and WebSockets, while keeping TanStack Query as the single client cache and avoiding any schema, broker, or Zustand additions.
- **IV. Gates Before Merge**: PASS. `quickstart.md` covers all targeted suites, full fast gates, coverage ratchet, and optional Playwright E2E check.
- **V. Small Reviewable Changes**: PASS. Total footprint is 2 new source files (`lib/queue-events.ts`, `app/api/queue/stream/route.ts`), focused edits to 5 existing source files (`lib/queue.ts`, `app/api/queue/route.ts`, `app/api/notifications/bulk/route.ts`, `lib/queries.ts`, `app/event-queue/page.tsx`), plus test and test-support coverage.

## Project Structure

### Documentation (this feature)

```text
specs/010-event-queue-live-updates/
├── spec.md                           # Feature specification (complete)
├── checklists/
│   └── requirements.md               # Spec quality checklist (16/16 pass)
├── plan.md                           # This file (/speckit-plan output)
├── research.md                       # Phase 0 design decisions
├── data-model.md                     # Phase 1 entities, bus & client state machines
├── quickstart.md                     # Phase 1 validation & gate runbook
├── contracts/
│   └── queue-stream-api.md           # Phase 1 SSE endpoint & fallback contract
└── tasks.md                          # Phase 2 output (/speckit-tasks - not created here)
```

### Source Code (repository root)

```text
app/
├── api/
│   ├── notifications/
│   │   └── bulk/
│   │       └── route.ts              # Call clearQueuedWritebacksSync + post-commit notifyQueueChanged
│   └── queue/
│       ├── route.ts                  # Delegate snapshot query to readQueueSnapshot
│       └── stream/
│           └── route.ts              # NEW: GET /api/queue/stream SSE Route Handler
└── event-queue/
    └── page.tsx                      # Switch to useLiveQueue + subtle Live/Polling header badge

lib/
├── queue-events.ts                   # NEW: globalThis QueueEventBus with leading+trailing coalescing
├── queue.ts                          # Add readQueueSnapshot, clearQueuedWritebacksSync, post-commit notify hooks
└── queries.ts                        # Extend useQueue(refetchIntervalMs) + add useLiveQueue hook

tests/
├── support/
│   └── reset-server-caches.ts        # Call resetQueueEventBus() in beforeEach
├── unit/
│   ├── queue-events.test.ts          # NEW: coalescing, subscribe/unsubscribe, reset, globalThis singleton
│   └── queue.test.ts                 # Extend: readQueueSnapshot, clearQueuedWritebacksSync, notify triggers
├── integration/
│   ├── queue-stream-route.test.ts    # NEW: SSE headers, initial snapshot, live push, coalescing, abort cleanup
│   ├── queue-route.test.ts           # Verify unchanged GET /api/queue snapshot contract
│   └── bulk-route.test.ts            # Verify bulk enqueue & unread clear trigger queue change notifications
├── component/
│   └── event-queue-page.test.tsx     # Extend: live SSE updates, drop->polling fallback, reconnect, visibility, flag-off
└── e2e/
    └── event-queue-live.spec.ts      # NEW (optional out-of-fast-gate): real browser SSE live update + fallback check
```

**Structure Decision**: Single Next.js App Router project following the repository's existing `app/api/queue/*` + `lib/queue*` + `tests/{unit,integration,component,e2e}` layout. All queue query/mutation logic remains colocated in `lib/queue.ts`, the new in-process bus stays isolated in `lib/queue-events.ts`, SSE transport stays thin in `app/api/queue/stream/route.ts`, and client cache integration stays in `lib/queries.ts` alongside `useQueue` and `useQueueHealth`.

## Complexity Tracking

| Violation | Why Needed | Simpler Alternative Rejected Because |
|---|---|---|
| Principle III: New backend endpoint (`app/api/queue/stream/route.ts`) and in-process notifier (`lib/queue-events.ts`) | Watching `/event-queue` during a 4-worker background drain requires sub-second updates while active and zero redundant reads while idle, matching the user's explicit Recall 9602 choice for SSE with short-polling fallback. | Client-only short polling on `GET /api/queue` either repeatedly queries and serializes up to 500 rows while the viewer sits idle or lags visibly behind rapid drains. WebSockets were also rejected because the viewer is read-only and Next.js App Router requires a custom server for WebSocket upgrades. |
