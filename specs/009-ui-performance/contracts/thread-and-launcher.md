# Contract: Thread Preview Optimization, Network Timeouts, and Local Launcher

**Feature**: [../spec.md](../spec.md) | **Phases**: PR 1 (Launcher) & PR 3 (Thread Preview & Timeouts)

---

## 1. Thread Preview Endpoint (`GET /api/thread` & `POST /api/thread/sync`)

### Request / Response Compatibility

- `GET /api/thread?id=<notificationId>` preserves exact existing status codes (`400`, `404`, `422`, `502`, `503`, `200`) and JSON response shapes across all subject kinds (`PullRequest`, `Issue`, `Release`, `CheckSuite`, `DependabotAlert`).

### Parallelization Guarantees

1. **Pull Requests & Issues**:
   - `fetchSubjectContent(token, apiUrl)` and `fetchThreadComments(token, commentsUrl)` execute concurrently via `Promise.all` (stage 1).
   - If `content` is `null`, returns `502` (`{ "error": "fetch_failed" }`) regardless of comments result.
   - For Pull Requests with `content.headSha`, `fetchCheckSummary` runs in stage 2 (internally parallelizing `/status` and `/check-runs`). Total serial stages <= 2 (down from 3).
2. **Releases**:
   - When `row.sourceUrl` produces a valid `releaseApiUrlFromHtml`, `fetchThread(token, row.id)` and `fetchRelease(token, tagApiUrl)` execute concurrently.
   - If the live thread returns a different valid release API URL (`isReleaseApiUrl`), fetch that live URL so the **live thread URL wins** contract (`tests/integration/thread-route.test.ts`) stays intact; otherwise reuse the already-fetched tag release immediately in 1 round-trip.

### Caching & Prefetching Guarantees

1. **Server In-Memory LRU Cache**:
   - Capacity: 100 entries; TTL: 60 seconds; keyed by `${apiBase}\0${id}`.
   - Caches `200 OK` payloads only (never `4xx`/`5xx`).
   - `POST /api/thread/sync` immediately deletes `${apiBase}\0${id}` from the cache so explicit single-item sync always reflects fresh remote state.
   - Exports `clearThreadCache()` for integration test isolation.
2. **Client Prefetch (`ItemDrawer` / `InboxView`)**:
   - While the drawer is open at index `drawerIdx`, schedules `queryClient.prefetchQuery` for `items[drawerIdx + 1]` (and `items[drawerIdx - 1]` if present) after a 100 ms debounce using the shared `queryKeys.thread(id)` key (`staleTime: 30_000`).
   - Cancels pending prefetch timer on drawer close or rapid stepping so holding `j` does not flood GitHub API rate limits.

---

## 2. Bounded Network Timeouts (`lib/github.ts`, `lib/contributions.ts`, `lib/rate-limits.ts`)

- Every outbound GitHub `fetch()` helper MUST attach `signal: AbortSignal.timeout(READ_TIMEOUT_MS)` (`READ_TIMEOUT_MS = 10_000` ms, matching `WRITE_TIMEOUT_MS` and `GRAPHQL_TIMEOUT_MS`):
  - `lib/github.ts`: `probeConnection`, `listNotifications`, `checkRepoExists`, `fetchDependabotAlert`, `fetchRelease`, `fetchSubjectContent`, `fetchThreadComments`, `fetchWorkflowRuns`, `fetchCheckSummary` (both status and check-runs requests), `resolveSubject`.
  - `lib/contributions.ts`: `fetchViewerLogin`, `fetchRangeCounts`.
- On timeout/abort:
  - Helpers returning `GhResult<T>` return `{ ok: false, reason: "network" }`.
  - Nullable preview helpers return `null` (or `[]` for comments/runs), causing `GET /api/thread` to return `502` and `ItemDrawer` to show the standard unavailable fallback.
- `lib/rate-limits.ts`: The 3 independent bucket probes (`core`, `graphql`, `search`) run concurrently via `Promise.all` while keeping per-probe `PROBE_TIMEOUT_MS = 10_000` and short-circuiting on HTTP `401`.

---

## 3. Local Launcher CLI Contract (`scripts/ensure-web.sh`, `scripts/open-ghn-web.sh`, `Makefile`)

### Options & Default Mode

```text
Usage: scripts/ensure-web.sh [--prod] [--dev] [--port N] [--no-open] [--no-restart] [--help]
```

| Option | Behavior |
| --- | --- |
| *(default, no mode flag)* | Starts in **production mode** (`MODE="prod"`): installs deps when stale, builds `.next/` when missing or stale, runs `bun --bun next start -p "$PORT"`, waits for readiness, opens browser. |
| `--prod` | Accepted backwards-compatible alias for default production mode. |
| `--dev` | Explicit opt-in to development mode (`MODE="dev"`): clears stale `.next/` on version change and runs `bun --bun next dev -p "$PORT"`. |
| `--port N` | Explicit port override (takes precedence over `PORT`, `WEB_PORT`, and `resolve-dev-runtime.sh`). |
| `--no-open` | Ensures the server is running and fresh without opening the browser. |
| `--no-restart` | Opens an already-running server as-is without restarting on staleness. |

### Staleness Detection in Production Mode

A running production server is considered stale (triggering a clean stop, rebuild, and restart unless `--no-restart` is set) when ANY of these hold:
1. State file records a different `APP_DIR`, `SHA` (`git rev-parse HEAD`), or `MODE` (`dev` vs `prod`).
2. `deps_stale`: `node_modules` missing or older than `package.json` / `bun.lock`.
3. Detected listening process mode (`running_mode()`) disagrees with requested `MODE`.
4. `.next/BUILD_ID` is missing, older than `package.json`, or older than modified source files / working-tree status when running from a dirty checkout (recorded via a lightweight working-tree fingerprint in `$STATE_FILE`).

### Entrypoint Alignment

| Entrypoint | Resulting Mode |
| --- | --- |
| `make start` | Production (background + browser open) |
| `make web-open` | Production (background + browser open) |
| `scripts/open-ghn-web.sh` (Raycast) | Production (passes `"$@"` through, so `--dev` works if passed) |
| `make web-serve` | Production (foreground build + serve) |
| `make dev` / `bun run dev` | Development (foreground `next dev` with hot reload) |
| `scripts/ensure-web.sh --dev` | Development (background + browser open) |
