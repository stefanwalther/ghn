# Phase 0 Research: UI Responsiveness and End-to-End Performance

**Feature**: [spec.md](spec.md) | **Date**: 2026-12-06

This document resolves all architectural, library, contract, and testing trade-offs behind the four-phase performance plan for `ghn`. Every decision is grounded in direct inspection of the codebase and reproducible baseline measurements taken against synthetic local datasets on `origin/main` (`v0.16.0`).

---

## Verified Baseline Summary

Measured in Chromium at 1440x900 against synthetic isolated SQLite datasets and a local GitHub stand-in (Large = 2,000 notifications / 1,700 visible main-flow items / 200 repositories; Medium = 400 / 340 / 60; SQLite bench at 500 / 2,500 / 10,000 rows):

| Metric | Baseline (Large Prod) | Baseline (Large Dev) | Target Budget (Large Standard) |
| --- | ---: | ---: | ---: |
| DOM elements on `/` | 41,091 | 41,091 | < 4,000 |
| Separate Radix `TooltipProvider` instances | 3,780 | 3,780 | 1 |
| Cold `/` load ready | 545.7 ms (2.09 MB) | 6,252.2 ms (22.6 MB) | < 500 ms |
| Warm `/` load ready | 405.8 ms | 3,037.8 ms (1,621 ms TBT) | < 250 ms |
| Idle 5.2 s on `/` | 845.3 ms / 6 Long Tasks | 2,429.2 ms / 1,852 ms TBT | < 50 ms / 0 Long Tasks |
| `j` navigation (20x paced) | 133.7 ms med / 204.5 ms p95 | 870.2 ms med | < 32 ms p95 |
| `x` checkbox toggle | 140.7 ms med | 890.6 ms med | < 32 ms p95 |
| `d` mark done (local stand-in) | 326.8 ms opt / 686.0 ms settled | 1,865.9 ms / 2,541.5 ms | < 50 ms UI / < 100 ms settled |
| Sidebar "Show all repositories" | 331.8 ms (2 Long Tasks) | 1,201.9 ms | < 100 ms (0 skeleton flash) |
| Route `/settings` -> `/` | 720.5 ms (88.8 ms forced layout) | 2,533.9 ms | < 150 ms |
| Route `/rate-limits` -> `/settings` | 79.7 ms (`GET /api/settings/github` 241.7 ms cold) | 4,577.7 ms | < 150 ms |
| Heap peak / per-render alloc | 444.6 MB / ~28.8 MB per render | 788.5 MB (505 ms Major GC @ 340 rows) | Bounded, 0 GC freezes |
| SQLite `upsertThreads` (2,500 / 10,000 rows) | 241 ms / 1,111 ms | N/A | < 20 ms / < 100 ms |
| SQLite concurrent write lock wait (`busy_timeout = 0`) | 0.38 ms instant `SQLITE_BUSY` | N/A | 0 lock errors (`5000 ms` timeout) |
| `GET /api/notifications` @ 10,000 rows | 13-15 ms CPU / 1.26-3.94 MB | N/A | < 5 ms CPU / < 150 KB (~55 KB page 1) |

---

## Decision 1: Single Root `TooltipProvider` and Lightweight Heatmap Tooltips

- **Decision**: Mount one `<TooltipProvider delayDuration={0}>` at the application root in `app/providers.tsx`. Remove the per-`<Tooltip>` `<TooltipProvider>` wrapper inside `components/ui/tooltip.tsx`, adding a minimal React context flag (`TooltipProviderPresentContext`, default `false`) set to `true` by `TooltipProvider` so isolated unit/component tests calling bare `render(<HintTooltip />)` without `<Providers>` still fall back safely without throwing. Wrap `tests/component/support/render-with-query.tsx` with `<TooltipProvider>` as well. In `components/contributions-chip.tsx`, replace the 180 per-day `<Tooltip>` subtrees with a single shared hovered-day tooltip element driven by delegated mouse/focus events on the heatmap grid.
- **Rationale**: `components/ui/tooltip.tsx:21-29` currently mounts a separate `<TooltipPrimitive.Provider>` (contexts, timers, DOM listeners) for every `<HintTooltip>`. At 1,700 visible rows (2-3 tooltips each) plus 200 repo rows, this produces 3,780 providers and ~12,725 V8 event-listener wrappers per render. `ContributionsChip` adds 180 more on hover. Several existing component tests (`version-indicator.test.tsx`, `repo-list-filter.test.tsx`, `components.test.tsx`) render components bare without `<Providers>`; the 5-line context fallback keeps 100% of existing isolated tests green while ensuring exactly 1 provider exists across the live app.
- **Alternatives considered**:
  - *Remove `<TooltipProvider>` from `Tooltip` and update every bare `render()` across all test files*: Works, but touches dozens of test calls and makes future isolated component tests fragile when they happen to render a child using `HintTooltip`.
  - *Replace Radix tooltips globally with CSS `data-tooltip` / native `title`*: Loses styled shortcut chips (`<Kbd>`), viewport collision handling, and accessible hover timing already covered by component tests.

---

## Decision 2: Isolate 1 Hz Clock Tick, `shiftHeld`, and Memoization Boundaries

- **Decision**:
  1. Remove `nowMs` state and its unconditional 1 Hz `setInterval` from `useSyncFlow` (`lib/queries.ts:493-498`). Move the relative-time display and poll-window countdown into a dedicated leaf component (e.g., `SyncStatusBar` / `SyncControls`) that owns its own timer and `shiftHeld` state: tick at 1 Hz *only* while `inPollWindow` is active, and drop to a 30-second cadence (or visibility refresh) once out of the poll window.
  2. Hoist `Markdown` plugin arrays (`remarkPlugins`, `rehypePlugins`) and `components` map to module-level constants (caching `[remarkGfm, remarkEmoji, [remarkPrAutolinks, { repositoryUrl }]]` via `useMemo` keyed on `repositoryUrl`), and wrap `Markdown`, `ItemDrawer`, `NotificationRow`, and `RepoFilterRow` in `React.memo` with stable callbacks (`useCallback` / ref-backed dispatchers in `InboxView` and `FilterSidebar`).
  3. Compute `snoozePresets(Date.now())` lazily in `RepoSnoozeMenu` (when the menu opens, instead of `useState(() => inboxPresets(Date.now()))` on mount for 200 closed rows) and share a single parent-computed or focus-computed preset array in `app/repos/page.tsx` / `RepoRow` instead of 200 per-row `useMemo` calls. Cache `Intl.DateTimeFormat` instances at module scope in `lib/snooze.ts`, `lib/digest.ts`, and `components/contributions-chip.tsx`.
  4. Stabilize `Checkbox` ref merging with `useCallback` (avoiding inline callback ref detach/re-attach on every render at `components/ui/checkbox.tsx:23-26`).
  5. Stabilize `BrandMark`'s 30 s interval effect (`components/brand-mark.tsx:65-78`) by depending on `connectionQuery.refetch` (stable TanStack function) rather than the whole `connectionQuery` result object.
  6. Replace the three full-DOM `document.querySelector` scans on every `keydown` in `app/page.tsx:1290-1317` with cheap O(1) checks (`useUIStore.getState().helpOpen`, plus lightweight open-menu/open-popover flags or refs) before any DOM fallback.
- **Rationale**: The 1 Hz `setNowMs` tick at the root of `InboxView` is the direct cause of the 6 idle Long Tasks (93-114 ms each) and 845 ms idle CPU in 5.2 s, and forces `Markdown` to re-run `parse5`/`rehype-sanitize` once per second whenever the preview drawer is open. Eager `snoozePresets` across 200 rows triggers 1,600 uncached `Intl` calls (~28 ms pure V8 self-time on mount). Stabilizing refs, effects, and memo boundaries eliminates wasted work before virtualization even lands.
- **Alternatives considered**:
  - *Keep `nowMs` in `InboxView` at 60 s intervals*: Still breaks the 1-second poll-window countdown (`· 42s`) when `inPollWindow` is true, and still re-renders the whole inbox on every tick. Isolating the clock in a leaf component preserves exact countdown UX with zero inbox re-renders.

---

## Decision 3: Production-Default Local Launcher with Explicit `--dev` Opt-In

- **Decision**: Change `MODE="prod"` as the default in `scripts/ensure-web.sh` (keeping `--prod` as an accepted no-op alias for backwards compatibility) and add `--dev` for opt-in hot-reload development mode. Update `Makefile` (`web-open` delegates to `ensure-web.sh` in prod mode; `start` remains an alias; `dev` stays foreground `next dev`) and `scripts/open-ghn-web.sh` (Raycast launcher inherits prod default cleanly). Enhance `stale_reason()` in `scripts/ensure-web.sh` so that in prod mode a newer tracked source file (or changed git tree hash / `git status` fingerprint) or missing `.next/BUILD_ID` triggers a clean rebuild rather than serving an outdated build. Keep `scripts/dev.sh` as foreground `next dev` (evaluating `--turbopack` only if verified clean with Tailwind 4 + Bun; default remains standard `next dev` unless explicitly opted in to avoid Turbopack regressions on Next.js 15.1.6).
- **Rationale**: Everyday usage via `make web-open` or the Raycast launcher currently boots unoptimized Webpack `next dev`, causing 6.25 s cold loads, 22.6 MB transfers, and 1.6-4.6 s route switches. `make start` already uses `ensure-web.sh --prod` and matches Constitution workflow guidance ("Local entry points are `make start` for production serve plus open and `make dev` for hot reload"). Making `ensure-web.sh` default to `prod` aligns every everyday launcher (`make start`, `make web-open`, Raycast) on fast production performance while keeping `--dev` and `make dev` intact for active development.
- **Alternatives considered**:
  - *Switch default dev server to `next dev --turbopack` while keeping `MODE="dev"` default*: Still runs React dev mode (unminified, double-invoked effects, 1,852 ms idle TBT, 870 ms `j` latency), which fails every performance budget.

---

## Decision 4: Instant Filter URL Updates Without RSC Round-Trips or Skeleton Flashes

- **Decision**:
  1. Replace `router.replace(\`/${serialized}\`, { scroll: false })` for in-inbox filter mutations (`setFilters` and bare-entry filter restore in `app/page.tsx`) with `window.history.replaceState(null, "", \`/${serialized}\`)`. Next.js 15 App Router patches `window.history.replaceState` to synchronously notify `useSearchParams()` with zero RSC network round-trip. Keep `router.push(...)` for cross-route navigation (e.g., from `/settings` to `/` in `CommandPalette`), and when `CommandPalette` modifies inbox filters while already on `/`, route through the same client URL update helper (or `history.pushState` if a history entry is desired).
  2. Remove `notifQuery.isPlaceholderData` from the `"loading"` condition at `app/page.tsx:237` (keep `"loading"` strictly for initial empty `notifQuery.isPending && !notifQuery.data`). Update the `viewSnapshot` adoption logic (`app/page.tsx:263-282`) so that while `notifQuery.isPlaceholderData` is true, the list keeps rendering the previous view's items (with the subtle header refresh spinner and optional dim opacity) instead of tearing down `NotificationList` to `<LoadingInbox />` or returning `[]`. Once the new filter's data arrives (`!isPlaceholderData`), `viewSnapshot` swaps atomically to the new view's rows.
  3. Update `tests/component/inbox-page.test.tsx`'s navigation mock to reflect the small URL-sync helper (e.g., `replaceInboxUrl(url)` wrapping `window.history.replaceState`, with `popstate` / test spy hook) so existing component tests remain deterministic and fast.
- **Rationale**: Every filter click currently triggers a Next.js App Router RSC navigation fetch AND sets `status = "loading"` via `isPlaceholderData`, unmounting the entire notification list to `<LoadingInbox />` and remounting all rows on completion (~331.8 ms + 2 Long Tasks + jarring white flash). `window.history.replaceState` is Next.js 15's documented zero-RSC mechanism for shallow query-param updates while keeping URLs canonical, shareable, and synced with `useSearchParams()` and `localStorage["ghn:inbox-filters"]`.
- **Alternatives considered**:
  - *Keep `router.replace` and only fix `isPlaceholderData`*: Still pays an RSC HTTP request + App Router reconciliation on every single repository/type/age click, violating the <100 ms filter budget under load.
  - *Move filters out of the URL into React state / Zustand*: Violates Constitution III ("filters live in the URL") and breaks shareable links and reload persistence.

---

## Decision 5: Single Shared Menu Portals and Dropping Per-Row Store Subscriptions

- **Decision**:
  1. Hoist `ItemMenu` out of `NotificationRow` so `NotificationList` renders **one** shared `ItemMenu` portal controlled by `{ item, anchor, triggerEl } | null`. Each `NotificationRow` renders only a plain lightweight `<button>` trigger (calling `onOpenMenu(item, triggerEl, anchor)`) and no per-row menu state or effects. Move the single `useUIStore(s => s.menuRequest)` subscription from `NotificationRow` (currently 1,700 subscriptions!) up to `NotificationList` (1 subscription total).
  2. Hoist `RepoSnoozeMenu` and `RepoBulkMenu` portals similarly inside `FilterSidebar` (and `DigestSection`), rendering one active menu portal at a time instead of 200+ mounted `RepoSnoozeMenu` / `RepoBulkMenu` components with per-row `useState` / `useEffect` / `useRef` / `useId` instances.
  3. Replace per-row `useRowVisibility()` React state (`hovered`, `focused`) in `RepoFilterRow` with pure CSS `group-hover/row` and `group-focus-within/row` (plus a single `menuOpenForId === r.id` boolean) so moving the pointer across 200 repository rows triggers **zero** React state updates unless a modifier key is held for range preview.
- **Rationale**: At 1,700 inbox rows and 200 repo rows, per-row menus instantiate ~1,900 stateful menu components, ~1,700 Zustand subscriptions (every `m` keypress broadcasts to all 1,700 rows!), and ~200 hover-state hooks. Hoisting to one shared portal preserves identical DOM roles (`role="menu"`, `role="menuitem"`), keyboard navigation (`j`/`k`/Arrows/Escape), cursor anchoring, and focus restoration while cutting per-row fiber count by >60%.
- **Alternatives considered**:
  - *Keep per-row `ItemMenu` wrapped in `React.memo`*: Still mounts 1,700 `ItemMenu` component fibers, 1,700 `useMemo(menuSections)` arrays, 1,700 trigger tooltip wrappers, and 1,700 Zustand listeners on initial load and route transitions.

---

## Decision 6: List Virtualization (`@tanstack/react-virtual`) and Dynamic Code Splitting

- **Decision**:
  1. Add `@tanstack/react-virtual` (small, zero-dependency, TanStack ecosystem companion to `@tanstack/react-query`) and virtualize `NotificationList` using `useWindowVirtualizer` with `estimateSize` (~68 px per row), dynamic row measurement (`measureElement`) for wrapped badges/long subjects, and `overscan: 8`.
  2. Integrate keyboard navigation (`j`/`k`, `stepDrawer`, `loadLastOpened` scroll restore) directly with the virtualizer via `virtualizer.scrollToIndex(next, { align: "auto" })` followed by focusing the mounted row element once rendered (replacing blind `document.getElementById` calls that fail when the target row is off-screen!).
  3. Virtualize `FilterSidebar`'s repository list (inside the scrollable sidebar container via `useVirtualizer`) and `/repos` (`ReposPage` via `useWindowVirtualizer`) when the list exceeds a threshold (e.g., > 50 rows), while keeping small lists (<= 50 rows, including unit/component tests with 2-10 rows) rendered directly so existing DOM-query component tests work seamlessly with zero measurement stubbing! Provide a deterministic fallback / measurement helper when `ResizeObserver` or viewport height is 0 in happy-dom component tests.
  4. Code-split heavy optional UI with `next/dynamic(..., { ssr: false })`:
     - `UpdatePopover` inside `components/version-indicator.tsx` (dynamically loaded only when `open === true`): removes `react-markdown`, `rehype-raw`, `rehype-sanitize`, `parse5`, `remark-gfm`, `remark-emoji`, and `node-emoji` from the shared root layout chunk loaded on every route!
     - `ItemDrawer` inside `app/page.tsx` (loaded only when `drawerItem !== null`, optionally preloaded on first row hover/focus).
     - `CommandPalette` dialog body inside `components/search/command-palette.tsx`: keep a tiny ~20-line keyboard listener (`Cmd+K` / `/`) eagerly mounted in `AppShell`, and dynamically import the full `CommandPaletteDialog` only when `paletteOpen === true`.
     - `ShortcutsHelp` inside `components/app-shell.tsx` (loaded only when `helpOpen === true`).
- **Rationale**: Even with memoization and shared menus, rendering 1,700-10,000 rows in the DOM creates tens of thousands of nodes, triggering 88.8 ms forced layouts in Next.js `ScrollAndFocusHandler` on `/settings -> /` and linear-in-N mount/reconcile costs. Virtualization caps mounted inbox rows to ~25-35 regardless of whether the backlog has 400 or 10,000 items. Dynamic splitting cuts root layout JS weight across every route.
- **Alternatives considered**:
  - *CSS `content-visibility: auto` without virtualization*: Browser skips paint/layout for off-screen nodes, but React still allocates and reconciles 10,000+ fibers and DOM nodes on mount, route switch, and selection changes, keeping memory and GC pressure high.
  - *Custom hand-rolled virtual scroll math*: Error-prone with variable row heights, sticky toolbars, `scrollIntoView`, and window scroll offsets; `@tanstack/react-virtual` handles `scrollMargin`, `measureElement`, and `scrollToIndex` cleanly in ~4 KB gzipped.

---

## Decision 7: Universal Local-First Bulk Triage and Batched Multi-Repo Actions

- **Decision**:
  1. Unify `POST /api/notifications/bulk` so **all** remote-backed actions (`done`, `read`, `unsubscribe`) - whether 1 item, 10 items, or 1,000 items - use the single atomic local-first transaction (`updateNotificationsChunkedSync` + `mutedSubjects` insert for unsubscribe + `enqueueWritebacksSync`) and return immediately with `{ updated, action, remote: "background", queued, ... }`, scheduling `drainInBackground` via `next/server`'s `after()` (or detached fallback).
  2. Retain `BULK_CONFIRM_THRESHOLD = 25` strictly as the **UI destructive confirmation threshold** (confirm dialog for >25 Done items and always for Unsubscribe). Adjust `describeBulkResult()` / `app/page.tsx` notice handling so routine small local-first actions (1 to 25 items, non-quiet) stay quiet on dispatch instead of spamming `"1 marked done, syncing to GitHub in background."` on every `d` keystroke; large actions (>25 items) and repo-wide Done actions covering hidden quiet items keep their muted summary notice. Any failed or offline write-back stays in `writeback_queue` and surfaces via the existing persistent `queuedBannerText(queueDepth)` banner + manual "Retry now" button + next sync retry.
  3. Extend `POST /api/notifications/bulk` to accept `{ repositoryIds: string[], action: "done" | "read" }` (in addition to single `repositoryId` for backwards compatibility), resolving all actionable notification IDs across the requested repositories in one query, committing locally + enqueueing in one atomic SQLite transaction, and scheduling one background drain. For multi-repo Snooze and Rhythm (`bulkSnooze` / `bulkRhythm`), run the per-repo `PATCH /api/repositories/[id]` requests concurrently via `Promise.allSettled` (local SQLite <2 ms each) with **one** cache invalidation at completion instead of N sequential refetches.
  4. Make `onSettled` in `useBulkAction`, `useMarkRepoDone`, and `useMarkRepoRead` fire `client.invalidateQueries(...)` **without returning the refetch Promise**, so `mutation.isPending` (and `BulkBar` `busy` lock) releases immediately when the fast local-first POST completes (~5 ms) rather than locking until a full `/api/notifications` refetch finishes.
  5. Explicitly update `specs/006-bulk-triage-local-first` cross-references, `tests/integration/bulk-route.test.ts`, `tests/e2e/triage.spec.ts`, and `tests/component/inbox-page.test.tsx` to verify the unified local-first + background-drain contract (checking immediate local commit + queued row + background drain landing on the stand-in, and failure staying queued for retry).
- **Rationale**: Currently, 1-to-25-item actions block the HTTP request on live GitHub round-trips (`REMOTE_CONCURRENCY = 8`) AND `onSettled` returns the refetch Promise, holding `BulkBar` disabled for 686 ms even against localhost (and 1.5-5 s against live GitHub). Multi-repo actions serialize N full refetches. Unifying on the proven transactional local-first + `drainWritebacks` pipeline (which already re-checks withdrawn rows before every GitHub call!) both simplifies `app/api/notifications/bulk/route.ts` and makes every triage action instant.
- **Alternatives considered**:
  - *Keep synchronous remote wait for <=25 items and only fix `onSettled`*: Still blocks single-item and 10-item triage on live GitHub network latency (300-2,000 ms) and contradicts FR-005 / SC-004.
  - *Add a new `PATCH /api/repositories/bulk` endpoint for multi-repo snooze/rhythm*: Adds extra route surface when concurrent `PATCH /api/repositories/[id]` calls with single invalidation already preserve per-repo 409 conflict handling and finish in <10 ms total against local SQLite (Constitution III).

---

## Decision 8: Bounded In-Memory Caching, Parallel Preview Fetching, and Explicit Timeouts

- **Decision**:
  1. **Token cache (`lib/github.ts`)**: Cache the result of `gh auth token` in process memory for a short TTL (60 s) with in-flight promise deduplication so concurrent requests (`/api/connection`, `/api/contributions`, `/api/settings/github`, `/api/thread`) spawn at most one `gh auth token` subprocess. Always check `GHN_TOKEN` (including empty string disable), `GH_TOKEN`, and `GITHUB_TOKEN` *first* before consulting the cache (never caching env tokens across changes). Invalidate the cache immediately on any HTTP 401/403 auth response and on explicit `POST /api/sync` refresh, and export `clearTokenCache()` for unit/integration test isolation. Never write tokens to disk or logs.
  2. **Settings GitHub probe (`lib/settings-status.ts`)**: Resolve `token = await getStoredToken()` once in `getGithubStatus()` and pass it into `probeConnection(token)` (instead of calling both in parallel and spawning `gh auth token` twice).
  3. **Worktree slug memoization (`lib/config.ts`)**: Memoize `getWorktreeSlug(cwd, env)` keyed by `(cwd, env.GIT_DIR, env.GIT_WORK_TREE)` with an exported `clearWorktreeSlugCache()` helper for tests, avoiding repeated `execFileSync("git", ["rev-parse", "--show-toplevel"])` spawns on `/api/settings/database` and config checks.
  4. **Connection cache (`app/api/connection/route.ts` & `lib/github.ts`)**: Cache successful `probeConnection` result in memory for 60 s (keyed by token fingerprint / API base, never storing raw token; bypassed on `POST /api/sync` or `?fresh=1`, invalidated on 401/403) so inbox mounts, route switches, and post-sync invalidations do not fire redundant live `GET /user` calls to GitHub.
  5. **Preview drawer parallelization, caching & prefetching (`app/api/thread/route.ts`, `lib/queries.ts`, `app/page.tsx`)**:
     - For Issue/PR previews: launch `fetchSubjectContent(token, apiUrl)` and `fetchThreadComments(token, commentsUrl)` concurrently via `Promise.all`; once `content.headSha` arrives for a PR, run `fetchCheckSummary` (reducing 3 serial stages to 2).
     - For Release previews: if `row.sourceUrl` already yields `releaseApiUrlFromHtml`, fetch live thread URL and tag-based release in parallel (preferring live thread's release URL if different, otherwise reusing the already-fetched tag release immediately - preserving the exact "live thread URL wins" contract in `tests/integration/thread-route.test.ts:417` without paying two serial round-trips in the common case!).
     - Add a bounded server-side in-memory LRU cache (max 100 entries, 60 s TTL, keyed by `${id}:${apiBase}`) in `GET /api/thread`, explicitly invalidated by `POST /api/thread/sync` for that `id` and cleared on test reset.
     - On the client (`ItemDrawer` / `InboxView`), while the drawer is open at index `drawerIdx`, prefetch `items[drawerIdx + 1]` (and `items[drawerIdx - 1]` if present) via `queryClient.prefetchQuery` using a short debounce (100 ms) so rapid `j` stepping doesn't flood GitHub while deliberate reading gives instant next-item previews.
  6. **Universal read timeouts (`lib/github.ts`, `lib/contributions.ts`, `lib/rate-limits.ts`)**: Add `AbortSignal.timeout(READ_TIMEOUT_MS)` (`10_000` ms) to all 10 unguarded `fetch()` calls in `lib/github.ts` (`probeConnection`, `listNotifications`, `checkRepoExists`, `fetchDependabotAlert`, `fetchRelease`, `fetchSubjectContent`, `fetchThreadComments`, `fetchWorkflowRuns`, `fetchCheckSummary` status & check-runs, `resolveSubject`) and both `fetch()` calls in `lib/contributions.ts` (`fetchViewerLogin`, `fetchRangeCounts`). Also run the 3 independent rate-limit bucket probes in `lib/rate-limits.ts` concurrently via `Promise.all` instead of serially.
  7. **Deduplicated focus/visibility refresh (`components/contributions-chip.tsx`)**: Coalesce back-to-back `focus` and `visibilitychange` events within a short guard window (e.g., 2,000 ms) so focusing a browser window triggers at most one `/api/contributions` check instead of two simultaneous requests.
- **Rationale**: Eliminates redundant OS subprocess spawns, serial HTTP waterfalls, unbounded socket hangs, and duplicate window-event requests while preserving Constitution I (local-first, no secret files, `GHN_TOKEN=""` respected).
- **Alternatives considered**:
  - *Persist preview drawer payloads in SQLite*: Adds schema complexity, staleness invalidation rules, and DB bloat for volatile PR comments/check runs; an in-memory 60 s LRU + TanStack Query client cache achieves instant step-through and revisits with zero schema change (Constitution III).

---

## Decision 9: SQLite WAL Concurrency, Transactional Writes, Indexes & `muted_subjects` Uniqueness

- **Decision**:
  1. **Busy timeout and WAL tuning (`db/ensure-schema.ts`, `db/client.ts`, `tests/support/db-client.node.ts`)**: Execute `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;` on database open so concurrent readers/writers wait up to 5 s instead of throwing `SQLITE_BUSY` after 0.38 ms.
  2. **Composite & unique indexes (`db/schema.ts`, `db/ensure-schema.ts`)**:
     - `notifications_done_created_idx` on `notifications(is_done, created_at DESC, id DESC)` (covers default unread/done inbox sorted pagination).
     - `notifications_repo_done_created_idx` on `notifications(repository_id, is_done, created_at DESC, id DESC)` (covers repo-filtered inbox views and repo-wide Done lookup).
     - `notifications_repo_read_idx` on `notifications(repository_id, is_read)` (covers repo-wide Read lookup and `readable` facet aggregation).
     - `muted_subjects_repo_subject_uniq` (`UNIQUE INDEX`) on `muted_subjects(repository_id, subject)`. Before `CREATE UNIQUE INDEX IF NOT EXISTS`, `ensureSchema` executes a safe idempotent deduplication statement:
       ```sql
       DELETE FROM muted_subjects
       WHERE rowid NOT IN (
         SELECT MIN(rowid) FROM muted_subjects GROUP BY repository_id, subject
       );
       ```
       so existing user databases that already accumulated duplicate rows upgrade cleanly without failing index creation.
  3. **Atomic transactions across sync, queue drain, subject refresh, and contributions**:
     - Introduce a tiny cross-driver batch-transaction helper in `db/` (handling `bun:sqlite` sync `db.transaction((tx) => { ... .run() })` cleanly and remaining compatible with `tests/support/db-client.node.ts`'s `drizzle-orm/sqlite-proxy` test adapter).
     - Refactor `upsertThreads` (`lib/sync.ts`):
       - Replace `SELECT * FROM notifications` with chunked `WHERE id IN (...)` lookups (`chunkIds` of 200) for only the incoming `uniqueThreads` IDs.
       - Run all async `resolve(thread)` network calls *before* opening the DB transaction.
       - Commit all new repositories, notification inserts/updates, and subject-retry bookkeeping inside one SQLite transaction (cutting 10,000-row commit time from 1,111 ms to ~16 ms).
     - Refactor `drainQueue` (`lib/queue.ts`) post-network DB deletes/attempt updates, `applyActiveSubjectUpdates` (`lib/subject-states.ts`) DB updates, and `app/api/contributions/route.ts` 180-day `contributionDays` upserts to batch DB writes inside a single transaction.
- **Rationale**: In SQLite WAL mode without an explicit transaction, every `INSERT`/`UPDATE` runs an autocommit fsync cycle. Wrapping 10,000 rows in one transaction delivers a ~70x speedup (1,111 ms -> ~16 ms) and eliminates event-loop starvation. Setting `busy_timeout = 5000` eliminates instant lock failures under concurrent sync + interactive triage. Adding the missing `UNIQUE INDEX` fixes a latent bug where `.onConflictDoNothing()` on `muted_subjects` silently inserted duplicates.
- **Alternatives considered**:
  - *Chunked transactions of 500 rows with `setImmediate` yields*: Unnecessary when a full 10,000-row transaction commits in ~16 ms (well under 1 frame), and a single transaction guarantees atomic sync snapshots; if a future 50,000+ row case arises, chunked transactions can be added cleanly.

---

## Decision 10: SQL-Backed Filtering, Facets, and Keyset Cursor Pagination for `GET /api/notifications`

- **Decision**:
  1. Refactor `GET /api/notifications` (`app/api/notifications/route.ts`) to push filtering, ordering, pagination, and facet aggregation into SQLite via a dedicated query module (`lib/notifications-query.ts`) while preserving 100% behavioral parity with `lib/filters.ts`, `lib/digest.ts`, and `lib/snooze.ts`:
     - **Step 1**: Load all `repositories` (~60-300 rows, <0.2 ms), `readSyncStatus(db, now)`, and `writebackDepth(db)`.
     - **Step 2 (SQL main-flow placement expression)**: Express `placement === "main"` in SQL via `LEFT JOIN repositories r ON r.id = n.repository_id`:
       `n.is_done = 1 OR r.id IS NULL OR ((r.snoozed_until IS NULL OR r.snoozed_until <= :now) AND (r.rhythm = 'immediate' OR r.next_due_at IS NULL OR r.next_due_at <= :now))`
       which matches `isSnoozed()` (`lib/snooze.ts:78-80`) and `isDue()` (`lib/digest.ts:23-27`) bit-for-bit.
     - **Step 3 (SQL `GROUP BY` facets & collapsedSection)**:
       - Repo-wide `readable` and `pendingAll`: `SELECT repository_id, SUM(is_read = 0), SUM(is_done = 0) FROM notifications GROUP BY repository_id`.
       - Filtered repo facets (`main`, `quiet`, `pending`, `unread`) + `collapsedSection` counts: `SELECT repository_id, is_done, COUNT(*), SUM(is_done = 0), SUM(is_read = 0) FROM notifications WHERE <state & type & age> GROUP BY repository_id, is_done`, folded in JS with `reposById` so `isDue`/`isSnoozed` stay single-sourced.
       - Filtered type facets (main-flow only, ignoring type filter): `SELECT n.reason, n.subject_type, n.pr_merged, n.subject_state, COUNT(*) FROM notifications n LEFT JOIN repositories r ... WHERE <state & repo & age & main-placement> GROUP BY n.reason, n.subject_type, n.pr_merged, n.subject_state`, folded in JS through `TYPE_FILTERS` / `isMergedItem` / `isClosedItem` (~40 groups max).
     - **Step 4 (Paginated `mainFlow` + `totalCount`)**:
       - Keyset cursor encoding `{ createdAt: number, id: string }` as base64url (opaque string query param `cursor`), ordering `ORDER BY n.created_at DESC, n.id DESC`.
       - Default page size `DEFAULT_PAGE_SIZE = 200` (clamped `1..400` when `limit` is provided, preserving `CommandPalette`'s `limit=400` and keeping all existing tests with <=200 seeded rows returning full results on page 1!).
       - Fetch `pageSize + 1` rows to derive `hasMore` and `nextCursor`; compute `totalCount` via a single `COUNT(*)` over the filtered main-flow `WHERE` clause (or reuse `totalMain` from type facets when `types.length === 0`).
       - Return additive response fields: `{ now, lastSyncAt, stale, queueDepth, mainFlow, collapsedSection, facets, totalCount, nextCursor, hasMore }`.
  2. **Client progressive loading (`lib/queries.ts`, `app/page.tsx`, `components/inbox/notification-list.tsx`)**:
     - Switch inbox `useNotifications` to `useInfiniteQuery` (or add `useInfiniteNotifications` while keeping `useNotifications` with `limit` for `CommandPalette`), flattening pages into the virtualized `items` list while taking `facets`, `collapsedSection`, `totalCount`, `lastSyncAt`, `stale`, and `queueDepth` from page 0 (latest server truth).
     - Automatically trigger `fetchNextPage()` when the virtualizer's last visible index approaches within 30 rows of `items.length` (or when keyboard `j` / `stepDrawer` nears the loaded tail) and `hasNextPage && !isFetchingNextPage`.
     - Update `ListToolbar` to display `"{totalCount} items"` (or `"Showing {items.length} of {totalCount} items"` when `hasMore`), keeping `a` (Select all) and Quick select scoped transparently to the currently loaded items.
- **Rationale**: Eliminates scanning all 10,000 rows in JS on every inbox load/filter change and slashes payload size at 10,000 rows from 1.26-3.94 MB to ~55 KB while keeping every sidebar count accurate across the entire backlog and maintaining backwards compatibility with every existing integration/component/e2e test.
- **Alternatives considered**:
  - *Offset pagination (`OFFSET N LIMIT 200`)*: Shifts or duplicates rows when triage removes items from page 1 while scrolling down; keyset cursor `(created_at, id)` stays stable under live triage mutations.
  - *Keep returning all rows unpaginated and rely solely on client virtualization*: Still ships 3.94 MB JSON over HTTP and parses 10,000 objects in JS on every filter change at 10k rows, failing SC-009.

---

## Decision 11: Reproducible Offline Performance Verification Harness

- **Decision**: Check a clean, self-contained offline performance harness into the repository under `scripts/perf/` (with `package.json` scripts `perf:db` and `perf:ui`) that:
  - Uses `os.tmpdir()` at runtime for ephemeral synthetic SQLite databases (Medium 400/60, Large 2,000/200, XLarge 10,000/200) and starts the repo's existing local GitHub stand-in (`tests/support/github-stand-in.ts`), guaranteeing zero real GitHub traffic and zero contact with the user's real DB (Constitution II).
  - Runs `perf:db` (Bun SQLite benchmark measuring `upsertThreads`, `GET /api/notifications` SQL queries & payload bytes, `drainQueue`, and concurrent `busy_timeout` reads/writes at 500 / 2,500 / 10,000 rows).
  - Runs `perf:ui` (Playwright + CDP benchmark against the production build measuring DOM node count, idle 5 s Long Tasks & TaskDuration, `j`/`k`/`x`/`d` latencies, filter click latency & skeleton flash count, route transitions, drawer step-through, and JS heap growth).
  - Stays outside `make check` (just like `test:e2e`, since `perf:ui` requires `make build` + Chromium), and runs cleanly on demand per PR to produce verifiable before/after tables.
- **Rationale**: Keeps every SC-001 through SC-009 budget auditable and repeatable in any clean clone without depending on ad-hoc untracked files outside the repo.
- **Alternatives considered**:
  - *Rely on untracked ad-hoc scripts outside the repo*: Breaks reproducibility across contributors and future PRs; cannot catch regressions later.
  - *Put browser perf benchmarks inside `make check`*: Violates Constitution IV ("End-to-end stays out of the fast gate because it needs a build plus a browser").
