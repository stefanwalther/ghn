# Data Model: Live Updates for the Event Queue Viewer

**Feature**: `specs/010-event-queue-live-updates/spec.md`
**Date**: 2026-12-08

No SQLite schema changes and no new tables. This feature reuses the existing `writeback_queue` table (`db/schema.ts:84-97`) and introduces three runtime entities: the canonical Queue Snapshot projection, the in-process Queue Event Bus, and the client Live Connection Status state machine.

## Entity 1: Queue Snapshot (derived read projection, not stored)

Returned identically by `GET /api/queue` and by each `event: snapshot` frame from `GET /api/queue/stream`, produced by `readQueueSnapshot(db, now)` in `lib/queue.ts`.

| Field | Type | Rule |
|---|---|---|
| `items` | `QueueItem[]` | Pending `writeback_queue` rows ordered `created_at ASC, id ASC`, capped at `QUEUE_LIST_LIMIT = 500` |
| `health` | `QueueHealth` | Aggregate metrics computed across all rows (including rows beyond the 500-item table cap) |
| `fetchedAt` | `number` | Epoch timestamp in milliseconds (`nowMs()`) when the snapshot was read |

### Nested entity: Pending Writeback Entry (`QueueItem`)

| Field | Type | Rule |
|---|---|---|
| `id` | `number` | Existing autoincrement row key in `writeback_queue` |
| `threadId` | `string` | Target GitHub notification thread identifier |
| `action` | `string` | One of `"done"`, `"read"`, `"unsubscribe"` |
| `attempts` | `number` | Non-negative failed drain count (`>= 10` rows remain visible for diagnosis) |
| `lastError` | `string \| null` | Latest failure reason, or `null` before any failure |
| `createdAt` | `number` | Epoch timestamp in milliseconds when queued |

### Nested entity: Queue Health (`QueueHealth`)

| Field | Type | Rule |
|---|---|---|
| `depth` | `number` | Non-negative `COUNT(*)` across all stored rows |
| `oldestAgeMs` | `number` | `Math.max(0, fetchedAt - MIN(created_at))`, `0` when `depth === 0` |
| `reasonBreakdown` | `Record<string, number>` | Counts per `last_error` (`null` grouped under `"unknown"`), `{}` when `depth === 0`; values sum to `depth` |

## Entity 2: Queue Event Bus (in-process runtime singleton, not persisted)

Owned by `lib/queue-events.ts` and anchored on `globalThis.__ghnQueueEvents`.

| Field / Member | Type | Rule |
|---|---|---|
| `listeners` | `Set<() => void>` | Active SSE stream callbacks; empty when no Event queue viewer is connected |
| `coalesceMs` | `number` | Coalescing window in milliseconds (default `200`) |
| `lastEmitAt` | `number` | Timestamp of the last fan-out used for leading-plus-trailing throttling |
| `pending` | `boolean` | True when at least one mutation occurred during the active cooldown window |
| `timer` | `ReturnType<typeof setTimeout> \| null` | Single trailing flush timer (`.unref?.()` called so it never blocks shutdown); `null` when idle |

### Event bus transitions

- `idle` + `notify()` -> emit immediately to all listeners, record `lastEmitAt`, stay in cooldown (`pending = false`).
- `cooldown` + `notify()` -> set `pending = true`, schedule single trailing timer for remaining cooldown (`timer !== null`).
- `cooldown` + trailing timer fires with `pending === true` -> clear `pending`, emit once to all listeners, start fresh cooldown window.
- `cooldown` + trailing timer fires with `pending === false` -> clear `timer`, return to `idle`.
- `reset()` (tests only) -> clear `timer`, clear `listeners`, reset `lastEmitAt = 0` and `pending = false`.

### Mutation producers that call `notifyQueueChanged()` post-commit

| Producer | Location | Condition |
|---|---|---|
| Single enqueue | `lib/queue.ts` (`enqueueWriteback`) | Always after insert |
| Async bulk enqueue | `lib/queue.ts` (`enqueueWritebacks`) | When `ids.length > 0` after insert |
| Sync bulk enqueue | `app/api/notifications/bulk/route.ts` | After `writeTransaction` commits `enqueueWritebacksSync` |
| Unread withdrawal | `app/api/notifications/bulk/route.ts` | After `writeTransaction` commits `clearQueuedWritebacksSync` with `cleared > 0` |
| Auth/failure mark | `lib/queue.ts` (`markWritebacksFailed`) | When `ids.length > 0` after update |
| Background drain | `lib/queue.ts` (`drainWritebacks`) | After each row delete (success or 404/410) or failure update; never on `skipped` |
| Sync drain | `lib/queue.ts` (`drainQueue`) | After `writeTransaction` commits when `processed > 0` |

## Entity 3: Live Connection Status (client viewer state, page-local)

Owned by `useLiveQueue` in `lib/queries.ts` (page-local React state; queue data itself lives exclusively in TanStack Query under `queryKeys.queue()`).

| State | Meaning | Active transport | Header badge |
|---|---|---|---|
| `idle` | Feature flag off, unmounted, or tab hidden | None (`EventSource` closed, `refetchInterval: false`) | Not shown |
| `connecting` | Enabled and visible, initial `EventSource` opening | `EventSource` opening + initial `useQueue` fetch | `Connecting` |
| `live` | `EventSource` connected and receiving `snapshot` frames | `EventSource` open, `refetchInterval: false` | `Live` |
| `polling` | `EventSource` unavailable or errored; retrying SSE on bounded backoff | `useQueue` `refetchInterval` (`2_000 ms` active, `15_000 ms` empty) + reconnect timer (`2 s -> 4 s -> 5 s` cap) | `Polling` |

### Client state transitions

- `idle` -> `connecting`: `enabled` becomes `true` and tab is visible and `typeof EventSource === "function"`.
- `idle` -> `polling`: `enabled` becomes `true` and tab is visible and `typeof EventSource !== "function"`.
- `connecting` -> `live`: `EventSource` receives `snapshot` event (or `open` after initial data).
- `connecting` / `live` -> `polling`: `EventSource` fires `onerror`; client closes failed `EventSource`, enables adaptive `refetchInterval`, and schedules bounded reconnect timer.
- `polling` -> `live`: scheduled reconnect opens `EventSource` and receives a valid `snapshot` frame; client resets backoff, clears reconnect timer, and sets `refetchInterval: false`.
- Any active state -> `idle`: `enabled` turns `false`, component unmounts, or `document.visibilityState` becomes `"hidden"`; client closes `EventSource`, clears reconnect timer, and stops polling.
- `idle` (hidden) -> `connecting` / `polling`: `document.visibilityState` becomes `"visible"` while `enabled` is `true`; immediately opens a fresh `EventSource` (or refetches in polling-only environments).
