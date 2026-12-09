# Contract: Event Queue Live Stream API and Client Fallback

**Feature**: `specs/010-event-queue-live-updates/spec.md`
**Date**: 2026-12-08

Defines the Server-Sent Events endpoint `GET /api/queue/stream`, its compatibility with existing `GET /api/queue`, and the client live/fallback lifecycle on `/event-queue`.

## 1. Existing Snapshot Endpoint (Unchanged Contract)

`GET /api/queue` (`app/api/queue/route.ts`) keeps its exact URL, status code, `Cache-Control: no-store` header, and JSON payload:

```json
{
  "items": [
    {
      "id": 1,
      "threadId": "thread-a",
      "action": "read",
      "attempts": 0,
      "lastError": null,
      "createdAt": 1768478280000
    }
  ],
  "health": {
    "depth": 1,
    "oldestAgeMs": 120000,
    "reasonBreakdown": { "unknown": 1 }
  },
  "fetchedAt": 1768478400000
}
```

Internally, `app/api/queue/route.ts` delegates to `readQueueSnapshot(db, now)` in `lib/queue.ts` so `GET /api/queue` and `GET /api/queue/stream` never drift in ordering, limit (`500`), or health calculation.

## 2. New Live Stream Endpoint: `GET /api/queue/stream`

- **File**: `app/api/queue/stream/route.ts`
- **Route config**: `export const dynamic = "force-dynamic";`
- **Method**: `GET` (read-only; no request body, no query parameters required)

### Response headers

| Header | Value | Purpose |
|---|---|---|
| `Content-Type` | `text/event-stream; charset=utf-8` | Standard SSE MIME type |
| `Cache-Control` | `no-cache, no-transform` | Prevents caching and compression buffering |
| `Connection` | `keep-alive` | Keeps HTTP/1.1 stream open |
| `X-Accel-Buffering` | `no` | Disables reverse-proxy response buffering |

### SSE wire format

1. **Stream open preamble**:
   ```text
   retry: 3000

   ```
2. **Initial and change-triggered snapshot frames**:
   ```text
   id: 1
   event: snapshot
   data: {"items":[...],"health":{"depth":0,"oldestAgeMs":0,"reasonBreakdown":{}},"fetchedAt":1768478400000}

   ```
   - `id` is a monotonic per-stream integer starting at `1`.
   - `event` is always `snapshot`.
   - `data` is a single-line JSON string matching `QueueResponse` (`GET /api/queue`) verbatim.
   - An initial `snapshot` frame is sent immediately upon opening the stream so a newly connected or reconnected viewer always converges to current state.
   - Subsequent `snapshot` frames are emitted only when `QueueEventBus` signals a committed `writeback_queue` mutation, serialized per stream so DB reads never overlap and never arrive out of order.
3. **Idle keepalive comment**:
   ```text
   : keepalive

   ```
   - Emitted every `25_000 ms` (`QUEUE_STREAM_HEARTBEAT_MS`).
   - Uses SSE comment syntax (`:` prefix) so browser `EventSource` does not fire `snapshot` or `message` events while the queue is idle.

### Teardown contract

- Stream subscribes to `request.signal` (`abort` event) and implements `ReadableStream` `cancel()`.
- If `request.signal.aborted` is already true at start, cleanup runs immediately without leaving a listener or timer behind.
- Any abort, cancel, or `controller.enqueue` error executes an idempotent `close()` that:
  1. Unsubscribes the stream listener from `QueueEventBus`.
  2. Clears the heartbeat interval timer.
  3. Safely closes the stream controller.
- After disconnect, `getQueueListenerCount()` returns to its prior count (0 when no other viewer is connected).

## 3. Client Subscription and Fallback Contract (`useLiveQueue`)

- **Consumer**: `app/event-queue/page.tsx` only (strictly gated by `mounted && enabled` from `useEventQueueEnabled()`).
- **Cache target**: TanStack Query key `queryKeys.queue()` (`["queue"]`).
- **Constants**:
  - `QUEUE_FALLBACK_ACTIVE_POLL_MS = 2_000` (polling cadence while `depth > 0`)
  - `QUEUE_FALLBACK_IDLE_POLL_MS = 15_000` (polling cadence while `depth === 0`)
  - `QUEUE_SSE_RECONNECT_DELAYS_MS = [2_000, 4_000, 5_000]` (bounded reconnect backoff on SSE error; capped at `5_000 ms`)
- **Snapshot ingestion**:
  - Parses `event.data` as JSON inside `try/catch` (malformed frames ignored safely without crashing the viewer).
  - Validates minimal shape (`Array.isArray(parsed.items)` and `parsed.health && typeof parsed.health.depth === "number"`).
  - Cancels any in-flight `queryKeys.queue()` fetch (`void client.cancelQueries({ queryKey: queryKeys.queue() })`) and writes `client.setQueryData<QueueResponse>(queryKeys.queue(), parsed)`.
- **Fallback and recovery**:
  - On `EventSource` `onerror`: closes the errored `EventSource`, transitions mode to `"polling"`, turns on adaptive `refetchInterval`, and schedules a reconnect attempt per `QUEUE_SSE_RECONNECT_DELAYS_MS`.
  - When a reconnect opens and delivers a `snapshot`: transitions mode to `"live"`, resets backoff index to `0`, and sets `refetchInterval` to `false`.
  - When `typeof EventSource !== "function"`: operates in `"polling"` mode directly without throwing.
- **Visibility and teardown**:
  - Listens to `document` `visibilitychange`. When `document.visibilityState === "hidden"`, closes `EventSource`, clears reconnect timer, and sets `refetchInterval` to `false`.
  - When `document.visibilityState === "visible"` while enabled, immediately reconnects `EventSource` (or calls `refetch()` if `EventSource` is unavailable).
  - On unmount or `enabled === false`, closes `EventSource`, clears reconnect timer, and removes the `visibilitychange` listener.

## 4. UI Header Contract (`app/event-queue/page.tsx`)

- Displays a subtle `<Badge variant="muted">` next to the existing `Refresh` button whenever the flag is enabled and the viewer is not in initial loading skeleton state:
  - `mode === "live"` -> text `"Live"`, `aria-label="Live updates connected"`
  - `mode === "polling"` -> text `"Polling"`, `aria-label="Fallback polling active"`
  - `mode === "connecting"` -> text `"Connecting"`, `aria-label="Connecting to live updates"`
- Existing manual `Refresh` button (`aria-label="Refresh event queue"`) stays enabled whenever not currently fetching and calls `queueQuery.refetch()`.
- Existing states (`!mounted` skeleton, `!enabled` experimental notice, `isError` with Retry button, empty-queue message) remain unchanged.
