# Contract: Universal Local-First Bulk Triage API (`POST /api/notifications/bulk`)

**Feature**: [../spec.md](../spec.md) | **Phase**: PR 3 | **Supersedes**: <=25 synchronous remote wait in `specs/006-bulk-triage-local-first/spec.md`

## Endpoint

`POST /api/notifications/bulk`

## Request Bodies

Three mutually exclusive target modes are supported:

1. **ID-list triage** *(existing)*:
   ```json
   { "ids": ["thread_1", "thread_2"], "action": "done" | "read" | "unread" | "unsubscribe" }
   ```
   - Deduplicates `ids`; rejects empty/non-array `ids` or unknown `action` with `400`.
   - Rejects unknown notification IDs with `422` (`{ "error": "unknown notification id" }`) without mutating state.

2. **Single-repository triage** *(existing, preserved for backwards compatibility)*:
   ```json
   { "repositoryId": "org--repo-0", "action": "done" | "read", "states"?: [...], "types"?: [...], "ages"?: [...] }
   ```
   - Rejects empty `repositoryId` or actions other than `"done" | "read"` with `400`.

3. **Multi-repository batched triage** *(new in PR 3)*:
   ```json
   { "repositoryIds": ["org--repo-0", "org--repo-1"], "action": "done" | "read", "states"?: [...], "types"?: [...], "ages"?: [...] }
   ```
   - Deduplicates non-empty string IDs; rejects empty array or actions other than `"done" | "read"` with `400`.
   - Resolves all actionable notification IDs across every listed repository in a single SQL query (`is_done = 0` for `"done"`, `is_read = 0` for `"read"`), including quiet and unloaded rows.

Both repository forms take the same optional scope as `GET /api/notifications`: `states` (`unread`, `done`), `types` and `ages`. The scope narrows the actionable rows of every listed repository, so a sidebar menu count and its action always agree. A malformed scope field answers `400`; an omitted field, `"all"`, or both states leave that dimension unscoped. The client sends the inbox filters at the moment the user asked, and a confirmation dialog keeps the scope it showed.

## Response Semantics

### Local-Only Action (`action: "unread"`)

- Updates `notifications` (`is_done = 0, is_read = 0, local_unread = 1`) and deletes any matching rows from `writeback_queue` in one atomic SQLite transaction (chunked by `QUEUE_CHUNK_SIZE = 200`).
- Makes zero GitHub API calls.
- Returns `200 OK`: `{ "updated": N, "action": "unread" }`.

### Remote-Backed Actions (`action: "done" | "read" | "unsubscribe"`) - All Batch Sizes

- When `0` actionable rows exist (for `repositoryId` / `repositoryIds`), returns immediately:
  - Single repo: `{ "updated": 0, "action": "...", "repositoryId": "..." }`
  - Multi repo: `{ "updated": 0, "action": "...", "repositoryIds": [...] }`
- When `N >= 1` actionable rows exist (including `N = 1..25` as well as `N > 25`):
  1. Executes **one atomic SQLite transaction**:
     - Updates `notifications` in chunks of `200` (`done`: `isDone=1, localUnread=0`; `read`: `isRead=1, localUnread=0`; `unsubscribe`: `isDone=1`).
     - For `unsubscribe`, inserts `(repository_id, subject)` into `muted_subjects` with `.onConflictDoNothing()`.
     - Calls `enqueueWritebacksSync` to replace any superseded queue entries and insert `N` pending `writeback_queue` rows (`lastError: null`, `attempts: 0`).
  2. Schedules `drainInBackground(cleanIds, action)` via `next/server`'s `after()` (with detached async fallback outside a Next.js request scope).
  3. Responds immediately (`200 OK`) without awaiting GitHub network round-trips:
     ```json
     {
       "updated": 1,
       "action": "done",
       "remote": "background",
       "queued": 1
     }
     ```
     (Includes `repositoryId` for single-repo requests or `repositoryIds` for multi-repo requests.)

## Background Drain & Withdrawal Invariants

1. **Withdrawn intent safety**: Before every GitHub API call, `drainWritebacks` re-reads the row in `writeback_queue`. If the user marked the thread unread in the meantime (deleting its queue row), the remote `DELETE`/`PATCH`/`PUT` is skipped.
2. **Serialized draining**: `withDrainLock` serializes concurrent background drains and `/api/sync` drains so the same queue row is never dispatched twice simultaneously.
3. **Failure resilience**: Missing token, 401/403, 429, 5xx, or timeout leaves the row in `writeback_queue` with `attempts` incremented and `lastError` set. Terminal `404`/`410` deletes the queue row. Failed rows retry automatically on the next `/api/sync`.
4. **Never throws past response**: Any exception inside `drainInBackground` is caught silently; local DB durability + sync retry is the safety net.

## UI Confirmation, Locking & Notice Rules

1. **Destructive confirmations unchanged**: `BULK_CONFIRM_THRESHOLD = 25` continues gating the confirmation dialog for bulk Done (>25 items) and repo-wide Done (>25 total pending items), and Unsubscribe always prompts before executing.
2. **Non-blocking mutation settlement**: `useBulkAction`, `useMarkRepoDone`, and `useMarkRepoRead` call `client.invalidateQueries(...)` in `onSettled` without returning the refetch Promise, unlocking `BulkBar` and keyboard triage as soon as the local-first POST commits (<50 ms).
3. **Quiet routine dispatch vs large/hidden notices**:
   - Routine 1-to-25 ID-list actions (`done`, `read`, `unsubscribe`) and 1-to-25 repo actions with zero hidden quiet items do **not** emit a toast banner on normal `remote: "background"` dispatch, keeping rapid keyboard triage (`d`, `r`, `u`) uncluttered.
   - Actions exceeding 25 items (`> BULK_CONFIRM_THRESHOLD`) emit the muted info summary (`"{N} marked done, syncing to GitHub in background."`, with visible/quiet split for repo-wide Done).
   - Repo-wide Done clearing hidden quiet items (even `<= 25` total) emits the muted summary noting the visible + quiet split.
   - If background delivery fails or runs offline, `queueDepth > 0` surfaces through the existing persistent `queuedBannerText(queueDepth)` banner with the "Retry now" button.
