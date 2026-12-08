# Contract: Paginated Notifications Read API (`GET /api/notifications`)

**Feature**: [../spec.md](../spec.md) | **Phase**: PR 4

## Endpoint

`GET /api/notifications`

## Query Parameters

| Parameter | Type | Default | Rules |
| --- | --- | --- | --- |
| `repo` | repeatable / comma-separated string | `[]` (all) | Filter main flow and type facets to matching `repository_id`s. Repo facets ignore this filter. |
| `state` | repeatable / comma-separated `"unread" \| "done" \| "all"` | `["unread"]` | `"unread"` -> `is_done = 0`; `"done"` -> `is_done = 1`; both / `"all"` -> all rows. |
| `type` | repeatable / comma-separated string | `[]` (all) | OR-filter across `pull_request`, `merged`, `closed`, or exact `reason`. Type facets ignore this filter. |
| `age` | repeatable / comma-separated `AgeFilter` | `[]` (all time) | OR-filter across `24h`, `48h`, `7d`, `14d`, `30d`, `year`, `older`. Narrows main flow and all facets. |
| `limit` | integer `1..400` | `200` | Maximum items returned in `mainFlow` for this page. Preserves `CommandPalette`'s `limit=400`. |
| `cursor` | opaque `base64url` string | omitted (first page) | Keyset cursor returned as `nextCursor` by the previous page. Malformed cursor returns HTTP `400` (`{ "error": "invalid cursor" }`). |

## Response Shape (`200 OK`)

All existing fields are preserved; pagination fields (`totalCount`, `nextCursor`, `hasMore`) are additive.

```json
{
  "now": 1736942400000,
  "lastSyncAt": 1736942300000,
  "stale": false,
  "queueDepth": 0,
  "totalCount": 1700,
  "hasMore": true,
  "nextCursor": "eyJjIjoxNzM2OTAwMDAwMDAwLCJpIjoibGl2ZV8yMDAifQ",
  "mainFlow": [
    {
      "id": "live_1",
      "repositoryId": "org--repo-0",
      "repositoryName": "org/repo-0",
      "subject": "Fix flaky redirect",
      "subjectType": "PullRequest",
      "subjectState": "open",
      "reason": "review_requested",
      "prMerged": false,
      "createdAt": 1736942000000,
      "isRead": 0,
      "isDone": 0,
      "localUnread": false,
      "sourceUrl": "https://github.com/org/repo-0/pull/1",
      "due": true,
      "dueLabel": null
    }
  ],
  "collapsedSection": [
    {
      "repositoryId": "vendor--slow-dep",
      "repositoryName": "vendor/slow-dep",
      "rhythm": "weekly",
      "nextDueAt": 1737374400000,
      "nextDueLabel": "Jan 20",
      "pendingCount": 25,
      "unreadCount": 16,
      "items": [],
      "isSnoozed": false,
      "snoozeLabel": "Not snoozed"
    }
  ],
  "facets": {
    "types": [{ "value": "all", "label": "All", "count": 1700 }],
    "repos": [
      {
        "id": "org--repo-0",
        "fullName": "org/repo-0",
        "main": 12,
        "quiet": 0,
        "pending": 12,
        "unread": 8,
        "isSnoozed": false,
        "rhythm": "immediate"
      }
    ]
  }
}
```

## Invariants

1. **Full-Backlog Facets on Every Page**: `facets.types`, `facets.repos`, `collapsedSection`, and `totalCount` reflect the complete database matching the filters, never just the current 200-item page. A repository's `pending` and `unread` counts follow the state, type and age filters (not the repository filter), matching what the repo done and read actions change.
2. **Deterministic Ordering**: `mainFlow` is ordered strictly by `created_at DESC, id DESC`. Passing `nextCursor` returns strictly subsequent items with zero duplicates and zero gaps even when earlier rows are marked done.
3. **Exact Placement Parity**: SQL placement (`main` vs `quiet`) matches `isDue()` (`lib/digest.ts`) and `isSnoozed()` (`lib/snooze.ts`) identically:
   - Done rows (`is_done = 1`) always belong to `main` (never `collapsedSection`).
   - Snoozed repos (`snoozed_until > now`) always belong to `quiet` when `is_done = 0`.
   - Non-snoozed repos belong to `main` iff `rhythm = 'immediate' OR next_due_at IS NULL OR next_due_at <= now`.
4. **Backwards Compatibility**: Callers with `<= 200` matching rows (including all existing integration/e2e seeded tests) receive every row in `mainFlow` on page 1 with `hasMore: false` and `nextCursor: null`.
5. **Payload Budget**: At 10,000 stored notifications across 200 repositories, page 1 (`limit=200`) stays under 150 KB (~55 KB typical) and executes in SQL without loading all 10,000 rows into JavaScript memory.
6. **Client Progressive Selection Contract**: When `hasMore === true`, `ListToolbar` displays `totalCount` alongside loaded count (`Showing 200 of 1,700 items`), and `a` / Quick select operate only on loaded items. Scrolling or stepping with `j` within 30 rows of the loaded tail automatically loads the next page.
