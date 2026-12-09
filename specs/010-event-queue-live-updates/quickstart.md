# Quickstart: Event Queue Live Updates Validation

Validates live Server-Sent Events updates, burst coalescing, short-polling fallback, and flag/visibility gating against the local SQLite database and offline GitHub stand-in. No live GitHub contact is needed.

## Prerequisites

- Dependencies installed (`bun install`).
- Offline tests use `GHN_TOKEN=""` and the local stand-in (`tests/support/http-stub.ts`).
- Reference contracts: [queue-stream-api.md](contracts/queue-stream-api.md) and [data-model.md](data-model.md).

## Automated test suites

Run targeted tests as each slice lands:

```bash
# Slice 1: event bus coalescing, shared snapshot reader, post-commit mutation notifications
bun run test:unit -- tests/unit/queue-events.test.ts tests/unit/queue.test.ts tests/unit/writeback.test.ts

# Slice 2: SSE stream endpoint headers, initial snapshot, live pushes, abort teardown
bun run test:integration -- tests/integration/queue-stream-route.test.ts tests/integration/queue-route.test.ts tests/integration/bulk-route.test.ts

# Slice 3: Event queue page live updates, drop-to-polling fallback, reconnect, visibility & flag gating
bun run test:component -- tests/component/event-queue-page.test.tsx tests/component/event-queue-flag.test.tsx
```

Expected: all targeted tests pass with zero leaked timers or open listeners.

## Manual end-to-end validation scenarios

Start the offline GitHub stand-in and seed an isolated temporary SQLite database before launching the app so manual triage actions never touch real GitHub notifications or your live database (matching `playwright.config.ts`):

```bash
# Terminal 1: start the offline GitHub stand-in
STANDIN_PORT=21221 STANDIN_TOKEN=e2e-stand-in-token GHN_NOW=2026-01-15T12:00:00Z \
  bun run tests/support/stand-in-server.ts

# Terminal 2: seed an isolated temp database and launch the app against the stand-in
GHN_DB_PATH=/tmp/ghn-manual-e2e/e2e.db GHN_NOW=2026-01-15T12:00:00Z \
  bun run scripts/e2e-reset.ts

GHN_DB_PATH=/tmp/ghn-manual-e2e/e2e.db \
GHN_TOKEN=e2e-stand-in-token \
GHN_API_BASE=http://127.0.0.1:21221 \
GHN_DISABLE_UPDATE_CHECK=1 \
GHN_NOW=2026-01-15T12:00:00Z \
  make dev
```

Or build first (`make build`) and run `bun run start` with the same `GHN_DB_PATH`, `GHN_TOKEN`, `GHN_API_BASE`, `GHN_DISABLE_UPDATE_CHECK=1`, and `GHN_NOW` variables, then open the browser:

1. **Dormant when disabled (US3 / SC-005)**:
   - Open DevTools Network tab on `/` and `/event-queue` while `Event queue` is off in `/settings`.
   - Expected: zero requests to `/api/queue/stream` and zero requests to `/api/queue`.
2. **Live updates while watching (US1 / SC-001, SC-002)**:
   - Enable `Event queue` in `/settings`. Open `/event-queue` in one window and `/` (Inbox) side by side in a second window.
   - Confirm the `/event-queue` header shows the `Live` badge and DevTools shows one open `GET /api/queue/stream` request with zero polling requests to `/api/queue`.
   - Triage items in the Inbox window (single done, bulk done, and mark unread).
   - Expected: rows appear, update retry/error state or drain smoothly within 1 second without clicking Refresh, and settle cleanly to `Queue is empty.` when the drain finishes.
3. **Calm idle state (US1 / SC-004)**:
   - Leave `/event-queue` open with no triage or sync activity for 60 seconds.
   - Expected: only `: keepalive` comment frames appear on `/api/queue/stream` (no extra `snapshot` events, no `/api/queue` fetches, no header/table flicker).
4. **Drop-to-polling fallback and recovery (US2 / SC-003)**:
   - While sitting on `/event-queue`, block `/api/queue/stream` in DevTools (or restart the local server briefly).
   - Expected: the header badge switches from `Live` to `Polling`, periodic `GET /api/queue` requests begin automatically, and clicking `Refresh` still refetches immediately.
   - Unblock `/api/queue/stream` (or let the server finish restarting).
   - Expected: within 10 seconds, `/api/queue/stream` reconnects, the badge returns to `Live`, and `/api/queue` polling stops automatically.
5. **Tab visibility and navigation cleanup (US3 / SC-005)**:
   - Switch away from the `/event-queue` tab, wait a moment, then switch back.
   - Expected: the stream closes while hidden and reconnects immediately with fresh data on return.
   - Navigate from `/event-queue` to `/`.
   - Expected: `/api/queue/stream` closes immediately and stays closed.

## Full merge gates

Run all required gates before opening a PR (see `docs/development.md` and `.specify/memory/constitution.md`):

```bash
bun run typecheck
bun run lint
bun run test:unit
bun run test:integration
bun run test:component
bun run coverage:check
```

Optional browser E2E verification after `make build`:

```bash
bun run test:e2e -- tests/e2e/event-queue-live.spec.ts
```
