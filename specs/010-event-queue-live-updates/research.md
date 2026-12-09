# Research: Live Updates for the Event Queue Viewer

**Feature**: `specs/010-event-queue-live-updates/spec.md`
**Date**: 2026-12-08

## Decision 1: Server-Sent Events via App Router Route Handler over client-only polling or WebSockets

- **Decision**: Add `GET /api/queue/stream` returning a `text/event-stream` `Response` backed by a Web `ReadableStream` and `export const dynamic = "force-dynamic"`. Keep `GET /api/queue` unchanged as the JSON snapshot endpoint for initial fetch, manual refresh, and short-polling fallback.
- **Rationale**: The Event queue page is strictly read-only and optimized for sitting on the page watching writebacks drain. Polling `GET /api/queue` (up to 500 rows plus three aggregate queries) fast enough to watch a 4-worker background drain creates constant unnecessary SQLite reads while idle or lags behind fast drains. Next.js 15 App Router supports Web `ReadableStream` SSE natively under both `bun --bun next start` and `next dev` with zero extra dependencies or custom servers, while sending zero snapshot payloads during idle periods.
- **Alternatives considered**:
  - Client-only adaptive polling on `GET /api/queue` (rejected: contradicts Recall 9602's agreed transport, either polls a 500-row endpoint on a tight interval or feels choppy while watching a live drain; still retained as the automatic fallback path when SSE is unavailable).
  - WebSockets (rejected: viewer never sends data back to the server, and Next.js App Router Route Handlers do not host WebSocket upgrades without replacing `next start` with a custom server).

## Decision 2: `globalThis`-anchored in-process notifier with leading-plus-trailing coalescing

- **Decision**: Create `lib/queue-events.ts` exporting a lightweight `QueueEventBus` anchored on `globalThis.__ghnQueueEvents` (mirroring `globalThis.__ghnDb` in `db/client.ts:19-32`). Use leading-plus-trailing coalescing with a default 200 ms window (`QUEUE_NOTIFY_COALESCE_MS = 200`), and register a `resetQueueEventBus()` helper in `tests/support/reset-server-caches.ts`.
- **Rationale**: `ghn` runs as a single local server process (`specs/007-queue-hardening/plan.md:21-27`), so cross-process pub/sub is unnecessary. Anchoring the bus on `globalThis` ensures that route handlers compiled into separate Next.js dev/prod chunks (`/api/notifications/bulk`, `/api/sync`, `/api/queue/stream`) always observe the exact same listener set across HMR reloads. Leading-plus-trailing coalescing delivers the first mutation immediately (latency under 10 ms, well inside SC-001's 1 s target), caps burst snapshot pushes to at most 5 per second during a 500-row drain (SC-002), and guarantees a final trailing push once activity settles.
- **Alternatives considered**:
  - Module-scoped `Set` without `globalThis` (rejected: breaks in Next.js dev mode or chunked route bundles when writers and stream handlers evaluate distinct module instances).
  - External broker or SQLite polling loop on the server (rejected: an external broker violates Local-First; server-side DB polling every 250 ms wastes SQLite reads even when idle).
  - Unthrottled per-row emits (rejected: a 500-row background drain would run 500 full 500-row snapshot queries and 500 React table updates within seconds).

## Decision 3: Shared snapshot helper and post-commit mutation coverage

- **Decision**: Extract `readQueueSnapshot(db, now)` (returning `{ items, health, fetchedAt }` with the existing 500-row oldest-first cap) into `lib/queue.ts` so `GET /api/queue` and `GET /api/queue/stream` share one canonical query. Route the raw `writebackQueue` delete in `app/api/notifications/bulk/route.ts:214` (the `unread` action) through a new `clearQueuedWritebacksSync(tx, ids)` helper in `lib/queue.ts` that returns the deleted row count, and call `notifyQueueChanged()` after every committed queue mutation:
  - `enqueueWriteback` and `enqueueWritebacks` (after insert)
  - `app/api/notifications/bulk/route.ts` after `writeTransaction` commits `enqueueWritebacksSync` or `clearQueuedWritebacksSync` (only when `cleared > 0` for `unread`)
  - `markWritebacksFailed` (after update when `ids.length > 0`)
  - `drainWritebacks` (after each row delete on success/terminal or update on retryable error; never on `skipped`)
  - `drainQueue` (after `writeTransaction` commits when `processed > 0`)
- **Rationale**: Notifying inside an uncommitted SQLite transaction would race with listeners reading the database or contend on the single SQLite writer lock. Filtering out no-op mutations (such as marking a clean notification unread with no queued row, or skipping an already-withdrawn row during drain) preserves SC-004's zero-redundant-update guarantee.
- **Alternatives considered**:
  - SQLite update hooks / triggers (rejected: `bun:sqlite` and `node:sqlite` test proxy differ on native callback hooks, and TypeScript-level post-commit hooks cover every single writer in one place).
  - Refactoring `drainQueue` to commit row by row during sync (rejected: changes the sync transaction boundary established in `007-queue-hardening` and is out of scope per spec Assumptions).

## Decision 4: Serialized per-stream snapshot pump, comment heartbeats, and idempotent abort cleanup

- **Decision**: Inside `GET /api/queue/stream`, each connected stream:
  - Sends `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, and `X-Accel-Buffering: no`.
  - Emits `retry: 3000\n\n` followed immediately by an initial `event: snapshot` frame carrying the JSON `QueueResponse` and a monotonic `id`.
  - Uses an `inFlight` / `dirty` pump loop so concurrent change notifications never overlap DB reads or deliver out-of-order snapshots to a client.
  - Sends SSE comment heartbeats (`: keepalive\n\n`) every 25 seconds (`QUEUE_STREAM_HEARTBEAT_MS = 25_000`) with `.unref?.()` on the interval timer so tests never hang.
  - Registers one idempotent `close()` cleanup hooked to `request.signal` (`abort`), `ReadableStream` `cancel()`, and `controller.enqueue` errors to remove the bus listener and clear the heartbeat timer.
- **Rationale**: Comment frames keep intermediary proxies from closing idle connections without triggering browser `EventSource` message callbacks or client re-renders (FR-005, SC-004). Idempotent triple-hook cleanup prevents leaked listeners and timers under both Bun (`next start`) and Node (Vitest integration tests).
- **Alternatives considered**:
  - JSON `heartbeat` events (rejected: triggers client event handlers on every idle tick and risks needless UI updates).
  - Relying solely on `ReadableStream.cancel()` without `request.signal` (rejected: Next.js App Router on Node and Bun signals client disconnect via `request.signal` before or instead of `cancel()` in several paths).

## Decision 5: TanStack Query cache as single source of truth with explicit bounded reconnect and adaptive polling fallback

- **Decision**: Keep `useQueue` in `lib/queries.ts` as the TanStack Query reader (`queryKeys.queue()`), extended with an optional `refetchIntervalMs` (default `false`), and add a companion `useLiveQueue({ enabled })` hook in `lib/queries.ts` used only by `app/event-queue/page.tsx`:
  - Returns `{ query, mode }` where `mode` is `"live" | "polling" | "connecting" | "idle"`.
  - When `enabled` is false or `document.visibilityState === "hidden"`: closes any `EventSource`, clears reconnect timers, and sets `refetchIntervalMs` to `false` (zero connections, zero polling).
  - When `enabled` is true and visible:
    - If `typeof EventSource !== "function"` (restricted environments and existing `fetch`-only component tests): runs immediately in `"polling"` mode with adaptive cadence (`2_000 ms` while `(query.data?.health.depth ?? 0) > 0`, `15_000 ms` while empty), preserving 100% backward compatibility with existing `tests/component/event-queue-page.test.tsx`.
    - Otherwise opens `new EventSource("/api/queue/stream")`. On `snapshot` event, parses the `QueueResponse`, cancels any stale in-flight `queryKeys.queue()` fetch (`void client.cancelQueries(...)`), calls `client.setQueryData(queryKeys.queue(), snapshot)`, sets `mode` to `"live"`, resets backoff, and disables polling.
    - On `onerror`, closes the failed `EventSource`, switches `mode` to `"polling"` (activating adaptive `refetchIntervalMs` on `useQueue`), and schedules a fresh `EventSource` attempt with bounded backoff (`2_000 ms`, `4_000 ms`, capped at `5_000 ms`) so recovery after a server restart or 500/502 completes well within SC-003's 10-second target.
  - On `visibilitychange` returning to `"visible"`: immediately opens a fresh `EventSource` (which pushes an initial snapshot on connect) or triggers `query.refetch()` when in polling-only mode.
  - On unmount or `enabled` flipping to false: immediately closes `EventSource` and clears timers.
- **Rationale**: Keeps TanStack Query as the sole server-state store (Constitution Principle III), preserves loading, error-with-Retry, and manual Refresh behavior on `app/event-queue/page.tsx`, prevents stale polls from overwriting newer SSE snapshots via `cancelQueries`, and avoids the browser quirk where native `EventSource` enters permanent `CLOSED` state after a 500/502 restart response.
- **Alternatives considered**:
  - Relying solely on browser-native `EventSource` auto-reconnect (rejected: browsers stop reconnecting permanently when a server restart briefly returns HTTP 500/502/503, violating FR-007 and SC-003).
  - Storing queue snapshots in local React state or Zustand separate from TanStack Query (rejected: violates Constitution Principle III and splits manual Refresh / error states from live updates).
  - Sharing the SSE stream globally with `EventQueueProgressbar` (rejected: out of scope per spec and would hold a persistent connection open on the Inbox and every other route).

## Decision 6: Subtle connection-mode badge in the Event queue header

- **Decision**: Render a quiet `<Badge variant="muted">` beside the manual `Refresh` button in `app/event-queue/page.tsx` using existing `components/ui/badge.tsx` styling:
  - `"live"`: small static emerald indicator dot + `"Live"` (`title="Live updates connected"`)
  - `"polling"`: small static amber indicator dot + `"Polling"` (`title="Live connection unavailable; polling for updates"`)
  - `"connecting"`: small static muted dot + `"Connecting"` (`title="Connecting to live updates"`)
  - Hidden during initial `!mounted`, `!enabled`, and initial `isPending` states. Keep `aria-label="Refresh event queue"` on the Refresh button unchanged.
- **Rationale**: Satisfies FR-008 without adding noisy banners, toast spam, or pulsing CSS animations that clash with the calm idle UI principle from `#173`.
- **Alternatives considered**:
  - Full-width alert banner when polling (rejected: too intrusive during brief server restarts or proxy hiccups).
  - No indicator at all (rejected: fails FR-008; users could not tell whether updates are streaming live or running on fallback polling).
