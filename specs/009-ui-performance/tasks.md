---

description: "Actionable, dependency-ordered task list for UI Responsiveness and End-to-End Performance"
---

# Tasks: UI Responsiveness and End-to-End Performance

**Input**: Design documents from `/specs/009-ui-performance/`

**Prerequisites**: `plan.md` (required), `spec.md` (required), `research.md`, `data-model.md`, `contracts/` (`notifications-api.md`, `bulk-triage-api.md`, `thread-and-launcher.md`), `quickstart.md`, `.specify/memory/constitution.md`

**Tests**: Mandatory under Constitution Principle II (Test-First With Offline Suite). Write every listed unit, integration, component, and E2E test first, verify it fails before implementing, and keep all tests strictly offline against the local GitHub stand-in (`tests/support/github-stand-in.ts`) and in-memory or `os.tmpdir()` synthetic databases.

**Organization**: Tasks are grouped by user story (`US1` through `US6`) in spec priority order to enable independent implementation and verification of each story. Because `plan.md` delivers this feature across four reviewable PRs, the Implementation Strategy section includes an exact PR 1-4 cross-reference mapping every task ID.

## Format: `[ID] [P?] [Story] Description`

- **[P]**: Can run in parallel (different files, no dependencies on incomplete tasks)
- **[Story]**: Which user story this task belongs to (`US1`, `US2`, `US3`, `US4`, `US5`, `US6`)
- Exact file paths and verbatim data-model / contract constraints are included in every task description

## Path Conventions

Single-project Next.js 15 App Router + Bun + SQLite layout at repository root: `app/`, `components/`, `db/`, `lib/`, `scripts/`, `tests/`.

---

## Phase 1: Setup (Shared Infrastructure)

**Purpose**: Install virtualization dependency and check in the reproducible offline performance verification harness so every story and PR is measured consistently against synthetic datasets without touching live GitHub or real user databases.

- [X] T001 [P] Add `@tanstack/react-virtual` to dependencies in `package.json` and `bun.lock`, and register `perf:db` (`bun run scripts/perf/bench-sqlite.ts`) and `perf:ui` (`node scripts/perf/profile-ui.mjs`) scripts in `package.json` (PR 1 part done: `perf:db` and `perf:ui` scripts; `@tanstack/react-virtual` lands with PR 2)
- [X] T002 [P] Create synthetic offline database generator supporting `medium` (400 notifications / 340 main-flow / 60 repos), `large` (2,000 / 1,700 / 200), and `xlarge` (10,000 / 200) scales under `os.tmpdir()` with deterministic timestamps and mixed rhythms/snoozes/types in `scripts/perf/seed-synthetic.ts`
- [X] T003 [P] Create Bun SQLite and API micro-benchmark measuring `upsertThreads`, `GET /api/notifications` CPU and JSON payload bytes, `drainQueue`, duplicate `muted_subjects` prevention, and concurrent `busy_timeout` contention at 500, 2,500, and 10,000 rows in `scripts/perf/bench-sqlite.ts` (depends on T002)
- [X] T004 [P] Create Playwright + Chrome DevTools Protocol UI responsiveness harness launching the built production server against `os.tmpdir()` synthetic DBs and `tests/support/github-stand-in.ts` to measure SC-001 through SC-009 budgets (DOM count, `TooltipProvider` count, 5.2 s idle Long Tasks and TaskDuration, `j`/`k`/`x`/`d` latencies, filter latency and `<LoadingInbox />` flash count, route transitions, drawer step-through, 200-action heap trace) in `scripts/perf/profile-ui.mjs` (depends on T002)

---

## Phase 2: Foundational (Blocking Prerequisites)

**Purpose**: Eliminate per-tooltip Radix provider proliferation across the entire app and cache module-level `Intl.DateTimeFormat` instances shared across inbox, sidebar, `/repos`, and API formatting.

**⚠️ CRITICAL**: No user story work should begin until this phase is complete.

### Tests for Foundational Phase ⚠️

> **NOTE: Write these tests FIRST, ensure they FAIL before implementation**

- [X] T005 [P] Write component test verifying `Providers` mounts exactly 1 `TooltipProvider` across multiple tooltips and bare `render(<HintTooltip ... />)` without `<Providers>` falls back cleanly without throwing in `tests/component/tooltip-provider.test.tsx`
- [X] T006 [P] Extend unit tests verifying cached `Intl.DateTimeFormat` output parity across `snoozePresets`, `formatSnoozeUntil`, and `formatDueDate` in `tests/unit/snooze.test.ts` and `tests/unit/digest-due-date.test.ts`

### Implementation for Foundational Phase

- [X] T007 Mount one root `<TooltipProvider delayDuration={0}>` in `app/providers.tsx` and wrap `renderWithQuery` with `<TooltipProvider delayDuration={0}>` in `tests/component/support/render-with-query.tsx`
- [X] T008 Remove the per-`<Tooltip>` `<TooltipProvider>` wrapper and add a minimal `TooltipProviderPresentContext` fallback (default `false`, set `true` inside `TooltipProvider`) so bare-rendered tests still mount a fallback provider while the live app uses the single root provider in `components/ui/tooltip.tsx` (depends on T007)
- [X] T009 [P] Replace per-call `toLocaleTimeString` and `toLocaleDateString` allocations with cached module-level `Intl.DateTimeFormat` instances in `lib/snooze.ts`
- [X] T010 [P] Replace per-call `toLocaleDateString` allocation with a cached module-level `Intl.DateTimeFormat` instance in `lib/digest.ts`

**Checkpoint**: Foundation ready - single root `TooltipProvider` and cached `Intl` formatters are verified; user story implementation can proceed.

---

## Phase 3: User Story 1 - Smooth Idle State and Responsive Keyboard Triage (Priority: P1) 🎯 MVP

**Goal**: Eliminate the 1 Hz idle re-render storm, stabilize memo/ref/effect boundaries, hoist `ItemMenu` and the sole `menuRequest` store subscription to `NotificationList`, and virtualize `NotificationList` with `useWindowVirtualizer` so idle Long Tasks drop to 0 (`SC-001`), inbox DOM nodes stay under 4,000 (`SC-006`), and `j`/`k`/`x` stay under 32 ms p95 (`SC-002`).

**Independent Test**: Load the inbox with 2,000 notifications across 200 repositories, leave it idle for 5+ seconds (confirm 0 Long Tasks >50 ms and <50 ms total idle TaskDuration while poll-window countdown still ticks), step 20 rows with `j`/`k`, toggle selections with `x`, open row actions with `m`/right-click/`Shift+F10`, and sit idle with the preview drawer open showing markdown.

### Tests for User Story 1 ⚠️

> **NOTE: Write these tests FIRST, ensure they FAIL before implementation**

- [X] T011 [P] [US1] Write component tests with fake timers proving `InboxView` has zero 1 Hz idle re-renders over 5 s while `SyncStatusControls` ticks at 1 Hz only during `inPollWindow` (dropping to 30 s outside poll window) and isolates `shiftHeld` state in `tests/component/sync-status-controls.test.tsx`
- [X] T012 [P] [US1] Extend markdown render test proving `React.memo(Markdown)` skips re-parsing `ReactMarkdown` / `parse5` when parent re-renders with identical `text` and `repositoryUrl` in `tests/unit/markdown-render.test.tsx`
- [X] T013 [P] [US1] Write component tests verifying single shared `ItemMenu` portal (click, right-click, `Shift+F10`, `m` via one `menuRequest` subscriber, arrow/`j`/`k` nav, Escape focus restoration) and virtualized `NotificationList` `j`/`k`/`x`/`a` stepping across 500+ items in `tests/component/notification-list-virtual.test.tsx`

### Implementation for User Story 1

- [X] T014 [P] [US1] Hoist `rehypePlugins` (`[rehypeRaw, [rehypeSanitize, defaultSchema]]`) and the `components` map to module-level constants, memoize `remarkPlugins` keyed on `repositoryUrl`, and wrap `Markdown` in `React.memo` in `components/inbox/markdown.tsx`
- [X] T015 [P] [US1] Stabilize merged callback ref with `React.useCallback` to prevent detach/re-attach churn on every render in `components/ui/checkbox.tsx`
- [X] T016 [P] [US1] Stabilize the 30 s interval effect in `BrandMark` to depend on `connectionQuery.refetch` instead of the entire `connectionQuery` result object in `components/brand-mark.tsx`
- [X] T017 [P] [US1] Wrap `ItemDrawer` in `React.memo` so unrelated parent state updates do not re-render open drawer markdown in `components/inbox/item-drawer.tsx`
- [X] T018 [P] [US1] Remove `nowMs` state and its unconditional 1 Hz `setInterval` from `useSyncFlow` in `lib/queries.ts`
- [X] T019 [P] [US1] Create leaf `SyncStatusControls` component owning the relative sync timestamp, 1 Hz countdown strictly while `inPollWindow` is active (30 s cadence outside poll window), and `shiftHeld` modifier tracking in `components/inbox/sync-status-controls.tsx`
- [X] T020 [US1] Wire `SyncStatusControls`, memoized/ref-backed row action handlers, and O(1) guard checks (`useUIStore.getState().helpOpen` plus open-menu/popover state flags before any `document.querySelector` fallback) into the keydown handler in `app/page.tsx` (depends on T018, T019)
- [X] T021 [P] [US1] Extend `ItemMenu` to support controlled single-instance shared portal mode (`{ item: InboxItem; anchor: { x: number; y: number } | null; triggerEl: HTMLButtonElement | null } | null`) preserving `role="menu"`, `role="menuitem"`, keyboard nav, cursor anchoring, and focus restoration in `components/inbox/item-menu.tsx`
- [X] T022 [US1] Wrap `NotificationRow` in `React.memo`, render a lightweight trigger button per row, hoist one shared `ItemMenu` portal and the sole `useUIStore(s => s.menuRequest)` subscription to `NotificationList`, and virtualize `NotificationList` via `useWindowVirtualizer` (`estimateSize: 68`, dynamic `measureElement`, `overscan: 8`, deterministic happy-dom zero-height fallback) in `components/inbox/notification-list.tsx` (depends on T021)
- [X] T023 [US1] Coordinate keyboard `j`/`k`, `stepDrawer`, and `loadLastOpened` restoration through `virtualizer.scrollToIndex(next, { align: "auto" })` followed by post-render row focus in `app/page.tsx` and `components/inbox/notification-list.tsx` (depends on T020, T022)

**Checkpoint**: User Story 1 is independently functional and testable - idle 5 s produces 0 Long Tasks, DOM node count stays bounded, and keyboard triage runs near 60 fps.

---

## Phase 4: User Story 2 - Fast Local Launch and Instant Route Transitions (Priority: P1)

**Goal**: Make the default local launcher start production mode (`MODE="prod"`) with explicit `--dev` opt-in and dirty-tree build freshness detection, dynamically split heavy optional dialogs (`UpdatePopover`, `ItemDrawer`, `CommandPalette` dialog body, `ShortcutsHelp`), optimize `/repos` (shared `snoozePresets` + conditional virtualization >50 rows), and add short-TTL in-memory CLI token, worktree slug, and connection probe caches plus parallel rate-limit probes so cold load is <500 ms and route transitions are <150 ms (`SC-005`).

**Independent Test**: Start `ghn` via `scripts/ensure-web.sh --no-open --port 21195` (confirming `MODE=prod`, `--dev` mode switch, and dirty-tree rebuild), verify dynamic chunks in `.next/`, navigate across `/`, `/repos`, `/rate-limits`, `/settings`, and back to `/` (<150 ms per transition), and verify `/api/settings/github` spawns `gh auth token` at most once.

### Tests for User Story 2 ⚠️

> **NOTE: Write these tests FIRST, ensure they FAIL before implementation**

- [X] T024 [P] [US2] Write unit tests for `scripts/ensure-web.sh` CLI contract (`MODE="prod"` default, `--prod` alias, `--dev` opt-in, `--help` usage line, unknown option exit 1, dirty working-tree and missing/stale `.next/BUILD_ID` staleness detection) in `tests/unit/ensure-web-launcher.test.ts`
- [X] T025 [P] [US2] Write unit tests for `TokenCacheEntry` (60 s TTL `now + 60_000`, `inflight` dedupe across concurrent callers, env vars `GHN_TOKEN`/`GH_TOKEN`/`GITHUB_TOKEN` evaluated fresh first and never cached, empty `GHN_TOKEN=""` immediate `null` bypass, 401/403 invalidation, `clearTokenCache()`) and `ConnectionProbeCache` (non-reversible hash key of `(apiBase, token)`, `expiresAt = now + 60_000` for connected, short 5 s or uncached on failure, bypass flag, 401 invalidation, `clearConnectionCache()`) in `tests/unit/github-token-cache.test.ts`
- [X] T026 [P] [US2] Extend unit tests for `WorktreeSlugCache` memoization keyed by `${cwd}\0${env.GIT_DIR ?? ""}\0${env.GIT_WORK_TREE ?? ""}` and `clearWorktreeSlugCache()` reset in `tests/unit/config.test.ts`
- [X] T027 [P] [US2] Extend unit tests verifying `fetchRateLimits` runs `core`, `graphql`, and `search` probes concurrently via `Promise.all` with `PROBE_TIMEOUT_MS = 10_000` and short-circuits on HTTP `401` in `tests/unit/rate-limits.test.ts`
- [X] T028 [P] [US2] Extend integration tests verifying `GET /api/settings/github` resolves `getStoredToken()` once and reuses the token in `probeConnection(token)` (at most one `gh auth token` spawn) in `tests/integration/settings-route.test.ts`
- [X] T029 [P] [US2] Extend integration tests verifying `GET /api/connection` serves cached `ConnectionProbeCache` results within 60 s, bypasses on `?fresh=1`, and invalidates on HTTP `401` / `POST /api/sync` auth failure in `tests/integration/status-routes.test.ts`
- [X] T030 [P] [US2] Write component tests verifying dynamically split `UpdatePopover`, `CommandPaletteDialog` (`Cmd+K` / `/`), and `ShortcutsHelp` (`?`) mount lazily only on open, and `/repos` shares `snoozePresets` across rows and virtualizes >50 rows in `tests/component/dynamic-overlays-and-repos.test.tsx` (PR 1: shared presets; PR 2: lazy overlays and virtualization)

### Implementation for User Story 2

- [X] T031 [P] [US2] Default `MODE="prod"` with `--dev` opt-in, keep `--prod` alias, update `Usage: scripts/ensure-web.sh [--prod] [--dev] [--port N] [--no-open] [--no-restart] [--help]`, and record a lightweight working-tree fingerprint in `$STATE_FILE` so dirty checkouts and missing/stale `.next/BUILD_ID` trigger clean rebuilds in `scripts/ensure-web.sh`
- [X] T032 [US2] Update launcher header comments, target descriptions, and documentation for the prod-default launcher and `--dev` opt-in in `scripts/open-ghn-web.sh`, `Makefile`, and `docs/development.md` (depends on T031)
- [X] T033 [P] [US2] Dynamically load `UpdatePopover` via `next/dynamic(..., { ssr: false })` only when `open === true` so `react-markdown`, `rehype-raw`, `rehype-sanitize`, `parse5`, `remark-gfm`, `remark-emoji`, and `node-emoji` leave the root layout chunk in `components/version-indicator.tsx`
- [X] T034 [P] [US2] Split the lightweight `Cmd+K` / `/` keyboard shortcut listener from the full `CommandPaletteDialog` loaded via `next/dynamic(..., { ssr: false })` only when `paletteOpen === true` in `components/search/command-palette.tsx`
- [X] T035 [P] [US2] Dynamically load `ShortcutsHelp` via `next/dynamic(..., { ssr: false })` only when `helpOpen === true` in `components/app-shell.tsx`
- [X] T036 [P] [US2] Dynamically load `ItemDrawer` via `next/dynamic(..., { ssr: false })` only when `drawerItem !== null` in `app/page.tsx`
- [X] T037 [P] [US2] Accept a shared `snoozePresets` prop and wrap `RepoRow` in `React.memo` in `components/repos/repo-row.tsx`, and compute shared presets once per render plus conditionally virtualize via `useWindowVirtualizer` when > 50 rows in `app/repos/page.tsx` (PR 1: shared presets and memo; PR 2: virtualization past 50 rows, with focus following a pinned or unpinned repo out of the window)
- [X] T038 [P] [US2] Implement in-memory `TokenCacheEntry` (`token: string | null`, `expiresAt: now + 60_000`, `inflight` dedupe; env vars `GHN_TOKEN`/`GH_TOKEN`/`GITHUB_TOKEN` always evaluated fresh first and never cached; empty `GHN_TOKEN=""` returns `null` immediately; cleared on 401/403; export `clearTokenCache()`) and `ConnectionProbeCache` (non-reversible hash key of `(apiBase, token)`, `expiresAt: now + 60_000` for connected and 5 s or uncached on failure, bypass flag, 401 invalidation, export `clearConnectionCache()`) in `lib/github.ts` (Done: the probe key is a SHA-256 hex of `apiBase` and token. Network failures are kept 5 s; auth rejections are never kept and also drop the token cache.)
- [X] T039 [P] [US2] Memoize `getWorktreeSlug(cwd, env)` with process-lifetime `WorktreeSlugCache` (`Map<string, string | null>` keyed by `${cwd}\0${env.GIT_DIR ?? ""}\0${env.GIT_WORK_TREE ?? ""}`) and export `clearWorktreeSlugCache()` in `lib/config.ts` (Done: the key also includes `GIT_CEILING_DIRECTORIES`, which changes what git resolves too.)
- [X] T040 [P] [US2] Run `core`, `graphql`, and `search` rate-limit probes concurrently via `Promise.all` preserving `PROBE_TIMEOUT_MS = 10_000` and HTTP `401` short-circuit in `lib/rate-limits.ts`
- [X] T041 [US2] Resolve `token = await getStoredToken()` once in `getGithubStatus()` and pass it into `probeConnection(token)` in `lib/settings-status.ts` (depends on T038)
- [X] T042 [US2] Support `?fresh=1` cache bypass in `app/api/connection/route.ts` and bypass `ConnectionProbeCache` plus invalidate `TokenCacheEntry` on auth rejection in `app/api/sync/route.ts` (depends on T038) (Done: `?fresh=1` also drops the token cache, and a sync whose listing GitHub rejects clears both caches.)

**Checkpoint**: User Story 2 is independently functional and testable - default launch runs prod mode in <500 ms, route transitions stay <150 ms, root bundle drops markdown/dialog weight, and `/api/settings/github` spawns `gh` at most once.

---

## Phase 5: User Story 3 - Visually Stable, Instant Filtering and Modifier Previews (Priority: P1)

**Goal**: Make sidebar/bar filter changes update URLs without App Router RSC round-trips, eliminate `<LoadingInbox />` skeleton flashes during `isPlaceholderData`, defer closed-menu `snoozePresets`, hoist `RepoSnoozeMenu` and `RepoBulkMenu` to single shared portals, replace per-row hover state with CSS `group-hover/row` / `group-focus-within/row`, conditionally virtualize `FilterSidebar` (>50 repos), and replace 180 heatmap `<Tooltip>`s with 1 shared tooltip + coalesced `focus`/`visibilitychange` refreshes (`SC-003`, `FR-003`, `FR-004`, `FR-018`).

**Independent Test**: Load 2,000 notifications across 200 repositories, click repository/type/age filters and "Show all repositories" (<100 ms, 0 `<LoadingInbox />` skeleton mounts), check canonical URL + reload + Back/Forward persistence, sweep pointer across 200 repo rows holding `Shift`/`Cmd`, open row/repo menus, and hover `ContributionsChip`.

### Tests for User Story 3 ⚠️

> **NOTE: Write these tests FIRST, ensure they FAIL before implementation**

- [X] T043 [P] [US3] Write unit tests for `replaceInboxUrl` verifying `window.history.replaceState(null, "", url)` invocation and spy/override hook behavior in `tests/unit/url-sync.test.ts`
- [X] T044 [P] [US3] Update and extend component tests verifying zero `<LoadingInbox />` skeleton renders while `notifQuery.isPlaceholderData` is true, atomic `viewSnapshot` swap for both matching and zero-match filters, and canonical URL updates via `replaceInboxUrl` in `tests/component/inbox-page.test.tsx`
- [X] T045 [P] [US3] Write component tests verifying lazy `snoozePresets` (deferred until menu open), single shared `RepoSnoozeMenu` / `RepoBulkMenu` portals, CSS `group-hover/row` & `group-focus-within/row` trigger visibility without per-row hover React state churn, responsive `Shift`/`Cmd` range preview, and conditional `FilterSidebar` virtualization when >50 repos in `tests/component/filter-sidebar-perf.test.tsx` (PR 1: lazy presets; PR 2: each closed row mounts only its trigger; the menu panel mounts while open, one at a time, with its state beside its trigger instead of a list-level portal controller; CSS reveal via `group-hover/row` and `group-has-[:focus-visible]/row`, since `focus-within` would also reveal on mouse focus)
- [X] T046 [P] [US3] Extend component tests verifying `ContributionsChip` renders 1 shared hovered-day tooltip (zero per-day `<Tooltip>` wrappers) and coalesces simultaneous `focus` + `visibilitychange` events within a 2,000 ms guard window in `tests/component/contributions-heatmap.test.tsx` (PR 1: one shared hovered-day tooltip. PR 3: focus and visibility coalescing.)
- [X] T047 [P] [US3] Extend Playwright E2E persistence suite asserting zero `<LoadingInbox />` skeleton flash on repository/type/"Show all repositories" clicks plus browser Back/Forward and reload accuracy in `tests/e2e/inbox-filter-persistence.spec.ts`

### Implementation for User Story 3

- [X] T048 [P] [US3] Create thin `replaceInboxUrl` helper wrapping `window.history.replaceState(null, "", url)` (with a clean test spy hook) in `lib/url-sync.ts`
- [X] T049 [US3] Switch `InboxView` `setFilters` and bare-entry filter restore from `router.replace` to `replaceInboxUrl`, remove `notifQuery.isPlaceholderData` from `"loading"` status (keeping `"loading"` strictly for initial empty `isPending && !data`), and keep the previous `viewSnapshot` mounted until `!isPlaceholderData` swaps atomically in `app/page.tsx` (depends on T048)
- [X] T050 [P] [US3] Route in-inbox filter updates from `CommandPalette` through `lib/url-sync.ts` while preserving `router.push` for cross-route navigation to `/` in `components/search/command-palette.tsx` (depends on T048)
- [X] T051 [P] [US3] Compute `snoozePresets(Date.now())` lazily only when the menu opens and support controlled single-instance shared portal mode (`{ kind: "single"; repo: RepoFacet; anchor: { x: number; y: number } | null; triggerEl: HTMLButtonElement | null } | { kind: "bulk"; anchorId: string; anchor: { x: number; y: number } | null; triggerEl: HTMLButtonElement | null } | null`) in `components/inbox/repo-snooze-menu.tsx` (PR 1: lazy presets; PR 2: each closed row mounts only its trigger; the menu panel mounts while open, one at a time, with its state beside its trigger instead of a list-level portal controller)
- [X] T052 [US3] Wrap `RepoFilterRow` in `React.memo`, hoist one shared `RepoSnoozeMenu` / `RepoBulkMenu` portal to `FilterSidebar`, replace per-row `useRowVisibility` React state with pure CSS `group-hover/row` and `group-focus-within/row` plus a single `menuOpenForId` boolean, and conditionally virtualize the repository list via `useVirtualizer` when > 50 rows in `components/inbox/filter-sidebar.tsx` (depends on T051) (PR 2: each closed row mounts only its trigger; the menu panel mounts while open, one at a time, with its state beside its trigger instead of a list-level portal controller; the list virtualizes against the sidebar panel, falling back to the window, and arrow keys walk list order so rows outside the window are reachable)
- [X] T053 [P] [US3] Hoist one shared `RepoSnoozeMenu` portal to `DigestSection` instead of mounting per-row menu components in `components/inbox/digest-section.tsx` (depends on T051) (PR 2: each closed row mounts only its trigger; the menu panel mounts while open, one at a time, with its state beside its trigger instead of a list-level portal controller)
- [X] T054 [P] [US3] Replace 180 per-day `<Tooltip>` subtrees with 1 shared hovered-day tooltip driven by delegated grid hover/focus events and cached `Intl.DateTimeFormat`, and coalesce `focus` + `visibilitychange` refreshes within a 2,000 ms guard window in `components/contributions-chip.tsx` (PR 1: one shared hovered-day tooltip with cached `Intl.DateTimeFormat`. PR 3: refresh coalescing.)

**Checkpoint**: User Story 3 is independently functional and testable - filter transitions take <100 ms with 0 skeleton flashes, URLs stay canonical/shareable, sidebar hover/modifier previews stay smooth across 200 repos, and `ContributionsChip` uses 1 tooltip and deduplicates window refreshes.

---

## Phase 6: User Story 4 - Immediate Local-First Triage Actions (Priority: P1)

**Goal**: Unify `POST /api/notifications/bulk` onto one local-first atomic SQLite transaction + asynchronous background `drainWritebacks` path for all batch sizes (1-to-25 and >25), add `repositoryIds: string[]` multi-repo batching, keep routine 1-to-25 notices quiet while preserving >25 Done and Unsubscribe confirmations and hidden-quiet summaries, stop blocking `onSettled` on refetches, and run multi-repo snooze/rhythm concurrently with single invalidation (`SC-004`, `FR-005` through `FR-009`).

**Independent Test**: With 300-500 ms simulated stand-in latency and injected failures, execute single-item `d`/`r`/`u`, 10-item selection Done, 30-item Done (verifying confirmation dialog), multi-repo Done/Read/Snooze/Rhythm, and Done-then-Unread withdrawal. Confirm <50 ms UI feedback, <100 ms local settle, unlocked `BulkBar` / keyboard triage, background stand-in delivery, persistent `queuedBannerText` on failure, and skipped remote call on withdrawn intent.

### Tests for User Story 4 ⚠️

> **NOTE: Write these tests FIRST, ensure they FAIL before implementation**

- [X] T055 [P] [US4] Write unit tests for `validateBulkReposInput` (dedupes non-empty string IDs; rejects empty array or actions other than `"done" | "read"` with `400`) and updated `describeBulkResult` / `describeRepoDoneResult` rules (returns `null` for routine 1-to-25 non-quiet `remote: "background"` dispatches; emits muted summary when `updated > BULK_CONFIRM_THRESHOLD` or `hiddenPending > 0`) in `tests/unit/bulk.test.ts` and `tests/unit/bulk-result.test.ts`
- [X] T056 [P] [US4] Update integration tests for universal local-first `POST /api/notifications/bulk` verifying `<= 25` and `> 25` return `200` `{ updated, action, remote: "background", queued }` immediately without awaiting GitHub, `repositoryIds: string[]` batches multiple repositories in one SQL query + atomic transaction (including quiet rows), invalid `repositoryIds` returns `400`, unknown notification IDs return `422` `{ "error": "unknown notification id" }`, background drain delivers to stand-in, failed remote stays in `writeback_queue` with `attempts` and `lastError`, and unread withdrawal skips remote dispatch in `tests/integration/bulk-route.test.ts` (Done, except atomic rollback: the integration tests run on the async `node:sqlite` proxy, which cannot express a synchronous transaction rollback. The route awaits the transaction so a failed commit fails the request on both drivers; `T079` adds the cross-driver helper. Since `T079` the rollback is covered in `tests/integration/bulk-route.test.ts` as well.)
- [X] T057 [P] [US4] Extend component tests verifying `BulkBar` unlocks immediately after local-first POST without waiting on `/api/notifications` refetch, routine 1-to-25 actions stay quiet, >25 Done and Unsubscribe confirmation dialogs still gate mutation, multi-repo Done/Read sends one batched `repositoryIds[]` call, and multi-repo Snooze/Rhythm runs concurrently via `Promise.allSettled` with single invalidation in `tests/component/inbox-page.test.tsx`
- [X] T058 [P] [US4] Update Playwright E2E triage journey for unified local-first responses, persistent `queuedBannerText` + manual retry on offline/failed write-back, and Done-then-Unread withdrawal before drain in `tests/e2e/triage.spec.ts` (Done: the E2E suite scripts the stand-in through new `/__control/*` routes to refuse a write and to read which requests it served.)

### Implementation for User Story 4

- [X] T059 [P] [US4] Add `validateBulkReposInput(repositoryIds, action)` and update `describeBulkResult` / `describeRepoDoneResult` to stay quiet on routine 1-to-25 non-quiet `remote: "background"` dispatches while preserving >25 (`BULK_CONFIRM_THRESHOLD = 25`) and `hiddenPending > 0` summary notices in `lib/bulk.ts`
- [X] T060 [US4] Unify `POST /api/notifications/bulk` onto one atomic SQLite transaction (`updateNotificationsChunkedSync` + `mutedSubjects` `.onConflictDoNothing()` + `enqueueWritebacksSync`, chunked by `QUEUE_CHUNK_SIZE = 200`) + `scheduleBackground` (`after()` / detached fallback, `BACKGROUND_CONCURRENCY = 4`) for all remote-backed batch sizes, wrap `action: "unread"` update + queue delete in one transaction, and add `{ repositoryIds: string[], action: "done" | "read" }` multi-repo batching in `app/api/notifications/bulk/route.ts` (depends on T059) (Done: the drain lives in `lib/background-drain.ts`, since Next.js route files may export only handlers. The pending-push banner counts only failed write-backs (`failedWritebackDepth`), so routine background pushes do not flash it; a drain with no credential marks its rows failed so offline work still shows.)
- [X] T061 [US4] Stop returning refetch Promises from `onSettled` in `useBulkAction`, `useMarkRepoDone`, and `useMarkRepoRead`, and extend `useMarkRepoDone` / `useMarkRepoRead` to support batched `repositoryIds: string[]` in `lib/queries.ts` (depends on T060)
- [X] T062 [US4] Wire multi-repo `markAllDone` and `markAllRead` to batched `repositoryIds[]` and run multi-repo `bulkSnooze` and `bulkRhythm` via `Promise.allSettled` with one cache invalidation and partial-failure rollback reporting in `app/page.tsx` (depends on T059, T061) (Done: multi-repo Done and Read go in one request and are all-or-nothing, so a failure restores every repo. Intents are released only after the confirming refetch lands, so the snapshot taken before the commit cannot flash rows back.)

**Checkpoint**: User Story 4 is independently functional and testable - every triage action settles locally in <100 ms regardless of GitHub latency, follow-up triage is never blocked, confirmations remain intact, and failures stay durably queued for retry.

---

## Phase 7: User Story 5 - Responsive Preview Drawer with Bounded Network Waits (Priority: P2)

**Goal**: Run independent preview lookups concurrently (`<= 2` serial stages for PRs; parallel live thread + tag fetch for Releases preserving "live thread URL wins"), cache `200` preview payloads in a bounded 100-entry / 60 s server LRU invalidated by `POST /api/thread/sync`, prefetch `N+1` / `N-1` items with a 100 ms debounce while browsing in the drawer, and enforce `AbortSignal.timeout(10_000)` on every unguarded outbound GitHub read helper (`SC-007`, `FR-010`).

**Independent Test**: Open the preview drawer on an uncached PR and Release with simulated remote latency, step forward and backward across 5 items with `j`/`k`, revisit a viewed item (<50 ms cache/prefetch hit), trigger `POST /api/thread/sync` (confirming cache invalidation), and stall an upstream endpoint (confirming clean timeout and fallback UI with external GitHub link).

### Tests for User Story 5 ⚠️

> **NOTE: Write these tests FIRST, ensure they FAIL before implementation**

- [X] T063 [P] [US5] Write unit tests verifying `AbortSignal.timeout(READ_TIMEOUT_MS)` (`10_000` ms) abort handling across all unguarded read helpers in `lib/github.ts` (`{ ok: false, reason: "network" }` for `GhResult<T>`, `null` / `[]` for preview helpers) and `lib/contributions.ts` in `tests/unit/github-timeouts.test.ts` and `tests/unit/contributions-network.test.ts`
- [X] T064 [P] [US5] Extend integration tests verifying concurrent `fetchSubjectContent` + `fetchThreadComments` execution (`<= 2` serial stages for PRs, returning `502` `{ "error": "fetch_failed" }` if `content` is `null`), parallel Release `fetchThread` + `fetchRelease` preserving "live thread URL wins", bounded 100-entry / 60 s `ThreadPreviewCache` LRU (`200` only, never caching `4xx`/`5xx`), `POST /api/thread/sync` cache invalidation, and timeout `502` fallback in `tests/integration/thread-route.test.ts` (Done: the LRU bound and TTL are unit-tested in `tests/unit/thread-preview-cache.test.ts`.)
- [X] T065 [P] [US5] Write component test verifying 100 ms debounced `queryClient.prefetchQuery` for `items[drawerIdx + 1]` and `items[drawerIdx - 1]` using `queryKeys.thread(id)` (`staleTime: 30_000`) and timer cancellation on drawer close or rapid `j` stepping in `tests/component/item-drawer-prefetch.test.tsx`

### Implementation for User Story 5

- [X] T066 [P] [US5] Attach `signal: AbortSignal.timeout(READ_TIMEOUT_MS)` (`READ_TIMEOUT_MS = 10_000`) to all 10 unguarded outbound read helpers (`probeConnection`, `listNotifications`, `checkRepoExists`, `fetchDependabotAlert`, `fetchRelease`, `fetchSubjectContent`, `fetchThreadComments`, `fetchWorkflowRuns`, `fetchCheckSummary` status and check-runs fetches, `resolveSubject`) in `lib/github.ts`
- [X] T067 [P] [US5] Attach `signal: AbortSignal.timeout(READ_TIMEOUT_MS)` (`10_000` ms) to `fetchViewerLogin` and `fetchRangeCounts` in `lib/contributions.ts`
- [X] T068 [US5] Parallelize PR/Issue `fetchSubjectContent` + `fetchThreadComments` via `Promise.all` (returning `502` if `content` is `null`, running `fetchCheckSummary` in stage 2 when `content.headSha` is present) and Release `fetchThread` + `fetchRelease` (reusing tag release unless live thread returns a different `isReleaseApiUrl`), and add bounded `100`-entry / `60_000` ms `ThreadPreviewCache` LRU keyed by `${apiBase}\0${id}` (`200` payloads only) exporting `invalidateThreadCache(id)` and `clearThreadCache()` in `app/api/thread/route.ts` (depends on T066) (Done: the cache lives in `lib/thread-preview-cache.ts` for the same route-export reason. `fetchReleaseWithUrl` returns the release's own API url, so a live thread naming the same release reuses the tag read instead of reading it again.)
- [X] T069 [US5] Call `invalidateThreadCache(id)` in `POST /api/thread/sync` on both `200` refresh and `404` gone responses so explicit sync reflects fresh remote state in `app/api/thread/sync/route.ts` (depends on T068) (Done: a full `POST /api/sync` also invalidates every synced thread, and the client drops its cached preview after a per-thread sync.)
- [X] T070 [P] [US5] Add 100 ms debounced `queryClient.prefetchQuery` for `items[drawerIdx + 1]` and `items[drawerIdx - 1]` using `queryKeys.thread(id)` (`staleTime: 30_000`), cancelling any pending prefetch timer on drawer close or rapid stepping, in `components/inbox/item-drawer.tsx` and `app/page.tsx` (Done: `usePrefetchThreads` in `lib/queries.ts`, fed by `prevId` / `nextId` props on `ItemDrawer`. The drawer and the prefetch share one query options object.)

**Checkpoint**: User Story 5 is independently functional and testable - PR previews finish in <=2 serial stages, cached/prefetched items appear in <50 ms, `POST /api/thread/sync` refreshes cleanly, and stalled endpoints fail fast within 10 s.

---

## Phase 8: User Story 6 - Non-Blocking Background Sync and Large-Backlog Scaling (Priority: P2)

**Goal**: Eliminate sync blocking freezes and `SQLITE_BUSY` errors at 10,000 rows via `PRAGMA busy_timeout = 5000`, `PRAGMA synchronous = NORMAL`, composite indexes, pre-deduped `UNIQUE INDEX` on `muted_subjects`, cross-driver atomic transactions (`upsertThreads` with chunked `WHERE id IN (...)`, `drainQueue`, `applyActiveSubjectUpdates`, `contributionDays`), and SQL-backed keyset-paginated `GET /api/notifications` paired with client `useInfiniteNotifications` (`SC-008`, `SC-009`, `FR-014` through `FR-017`).

**Independent Test**: Seed 10,000 notifications across 200 repositories, load `/` (verify page 1 JSON <150 KB, <5 ms DB CPU, exact full-backlog sidebar counts, toolbar `"Showing 200 of N items"`, and loaded-only `a` / quick-select), scroll and step with `j` past row 200 (seamless page 2 append without losing focus/selection), run a concurrent 10,000-row `upsertThreads` sync while issuing interactive reads and bulk writes (<100 ms blocking commit, 0 `SQLITE_BUSY` errors), and verify duplicate `muted_subjects` collapse automatically on upgrade and insert.

### Tests for User Story 6 ⚠️

> **NOTE: Write these tests FIRST, ensure they FAIL before implementation**

- [X] T071 [P] [US6] Write unit tests for `NotificationCursor` `base64url` encode/decode (`{"c":<createdAt>,"i":"<id>"}`, finite safe integer `createdAt` and non-empty `id`), malformed cursor rejection, and SQL filter + placement predicate parity against pure `lib/filters.ts`, `lib/digest.ts`, and `lib/snooze.ts` across all state/repo/type/age/snooze/digest combinations in `tests/unit/notifications-query.test.ts` (Done: the parity check compares the whole SQL inbox (rows, order, facets, digest groups and total) with a reference copy of the old in-memory inbox across about 250 filter combinations, read 7 rows a page. The age buckets now share `ageBounds` in `lib/filters.ts`, so `matchAge` and the SQL use one definition.)
- [X] T072 [P] [US6] Write integration tests verifying `PRAGMA busy_timeout = 5000` and `PRAGMA synchronous = NORMAL`, idempotent deduplication of pre-existing duplicate `muted_subjects` rows before creating `muted_subjects_repo_subject_uniq`, duplicate mute `.onConflictDoNothing()` suppression, and concurrent sync + read + bulk write lock freedom (`0` `SQLITE_BUSY` errors) in `tests/integration/sqlite-concurrency.test.ts` (Done: a second process holds the write lock; reads answer at once and a write waits instead of failing with `SQLITE_BUSY`.)
- [X] T073 [P] [US6] Extend integration tests verifying transactional `upsertThreads` with chunked `WHERE id IN (...)` lookup (zero full-table scan, <100 ms commit on large batch) plus transactional `drainQueue`, `applyActiveSubjectUpdates`, and 180-day `contributionDays` upserts in `tests/integration/sync-performance.test.ts` and `tests/integration/contributions-route.test.ts` (Done.)
- [X] T074 [P] [US6] Extend integration tests for paginated `GET /api/notifications` covering multi-page keyset cursor traversal (`ORDER BY created_at DESC, id DESC`, zero gaps/dupes under concurrent Done mutations), full-backlog `facets`/`collapsedSection`/`totalCount` accuracy across pages, `limit` clamping (`1..400`, default `200`), HTTP `400` `{ "error": "invalid cursor" }` on malformed `cursor`, and `EXPLAIN QUERY PLAN` index usage in `tests/integration/notifications-route.test.ts` (Done.)
- [X] T075 [P] [US6] Write component tests for `useInfiniteNotifications` progressive pagination (auto-load within 30 rows of tail and on keyboard `j` near tail), optimistic updates across infinite cache pages and flat `CommandPalette` entries, `ListToolbar` `"Showing N of M items"` when `hasMore`, and loaded-row-only `a` / quick-select scoping in `tests/component/inbox-pagination.test.tsx` (Done.)
- [X] T076 [P] [US6] Add Playwright E2E multi-page pagination test verifying progressive scroll and keyboard `j` loading past page 1 without losing focus, selection, or scroll position plus toolbar loaded-vs-total count display in `tests/e2e/inbox-pagination.spec.ts` (Done: `scripts/e2e-reset.ts` adds 250 older rows when `GHN_E2E_EXTRA_ROWS` is set, so the real server pages the list.)

### Implementation for User Story 6

- [X] T077 [P] [US6] Add composite indexes `notifications_done_created_idx` on `(is_done, created_at DESC, id DESC)`, `notifications_repo_done_created_idx` on `(repository_id, is_done, created_at DESC, id DESC)`, `notifications_repo_read_idx` on `(repository_id, is_read)`, and `uniqueIndex("muted_subjects_repo_subject_uniq")` on `(repository_id, subject)` to `db/schema.ts` (Done: the single-column `notifications_repo_idx` and `notifications_done_idx` are dropped, since the composite indexes start with the same columns. `notifications_repo_read_idx` is dropped too, because the `readable` count it served is gone; `notifications_created_idx` serves the every-state view and the palette, and the covering `notifications_facets_idx` lets the facets count the backlog in one pass without the table rows.)
- [X] T078 [P] [US6] Execute `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;` on open, run idempotent deduplication `DELETE FROM muted_subjects WHERE rowid NOT IN (SELECT MIN(rowid) FROM muted_subjects GROUP BY repository_id, subject);` before `CREATE UNIQUE INDEX IF NOT EXISTS muted_subjects_repo_subject_uniq ON muted_subjects (repository_id, subject)`, and create all three new `notifications` composite indexes in `db/ensure-schema.ts`, `db/client.ts`, and `tests/support/db-client.node.ts` (Done: `configureConnection` in `db/ensure-schema.ts` sets the pragmas on every connection. The dedupe and the unique index run in one transaction, and only while the index is missing.)
- [X] T079 [P] [US6] Create cross-driver sync-safe batch transaction helper supporting `bun:sqlite` synchronous `db.transaction((tx) => { ... .run() })` and the `node:sqlite` `drizzle-orm/sqlite-proxy` test adapter in `db/tx.ts` (Done, with a different test driver: the tests now run Drizzle's synchronous better-sqlite3 session over `node:sqlite` instead of the async `sqlite-proxy`, so `writeTransaction` is one synchronous code path on both drivers and rollback is testable. It uses `BEGIN IMMEDIATE` and refuses async callbacks.)
- [X] T080 [P] [US6] Refactor `upsertThreads` to query existing rows via chunked `WHERE id IN (...)` (chunks of `200`, replacing `SELECT * FROM notifications`), run all async `resolve(thread)` network calls before opening the transaction, and commit new repositories, notification inserts/updates, and subject-retry bookkeeping inside one transaction via `db/tx.ts` in `lib/sync.ts` (depends on T079) (Done: unchanged rows are skipped, the subject-retry bookkeeping runs inside the transaction instead of a compare-and-swap loop, and `chunkIds` / `mapWithLimit` moved to `lib/batch.ts`. New rows go in through one prepared insert per table, run per row: Drizzle rebuilt the SQL of every 100-row batch, which held the write lock for 186 ms on a first sync of 10,000 threads, against 40 ms now.)
- [X] T081 [P] [US6] Wrap post-network `drainQueue` DB deletes and attempt/error updates inside one transaction via `db/tx.ts` in `lib/queue.ts` (depends on T079) (Done: the delete and the retry update are prepared once and run per row, so draining 10,000 rows takes 38 ms instead of 165 ms.)
- [X] T082 [P] [US6] Wrap `applyActiveSubjectUpdates` DB updates inside one transaction via `db/tx.ts` in `lib/subject-states.ts` (depends on T079) (Done: the due-check order now breaks ties on id, because the new index changed the implicit row order.)
- [X] T083 [P] [US6] Wrap the 180-day `contributionDays` upsert loop inside one transaction via `db/tx.ts` in `app/api/contributions/route.ts` (depends on T079) (Done: the range is stored with one multi-row upsert.)
- [X] T084 [P] [US6] Implement SQL filter predicates, `NotificationCursor` `base64url` codec (`{"c":<createdAt>,"i":"<id>"}`, finite safe integer `createdAt` + non-empty `id`), SQL placement expression (`n.is_done = 1 OR r.id IS NULL OR ((r.snoozed_until IS NULL OR r.snoozed_until <= :now) AND (r.rhythm = 'immediate' OR r.next_due_at IS NULL OR r.next_due_at <= :now))`), SQL `GROUP BY` facet aggregations (`readable`, `pendingAll`, filtered repo facets, `collapsedSection`, type facets), and keyset-paginated `mainFlow` query (`DEFAULT_PAGE_SIZE = 200`, `limit` integer `1..400`, predicate `(n.created_at < :createdAt) OR (n.created_at = :createdAt AND n.id < :id)` with `ORDER BY n.created_at DESC, n.id DESC`) in `lib/notifications-query.ts` (depends on T077, T078) (Done: the cursor predicate is the row value `(created_at, id) < (?, ?)`. It means the same as the OR form, but SQLite only seeks the index on the row value when the values are bound parameters (checked with `EXPLAIN QUERY PLAN`). The facets come from one pass grouped by repository and one grouped by reason, and `totalCount` sums the per-repository main counts. The repo-wide `readable` and `pendingAll` counts are gone: main scoped the repo done and read actions to the active filters while this work was in flight, so the filtered `pending` and `unread` counts drive the menus.)
- [X] T085 [US6] Refactor `GET /api/notifications` to delegate to `lib/notifications-query.ts`, returning additive `totalCount`, `nextCursor`, and `hasMore` fields and HTTP `400` `{ "error": "invalid cursor" }` on malformed `cursor` in `app/api/notifications/route.ts` (depends on T084) (Done: a `limit` that is not a number falls back to 200. The unused `parsePaletteLimit` is removed.)
- [X] T086 [US6] Add `useInfiniteNotifications` (`InfiniteData<NotificationsResponse, string | null>`) and update optimistic cache helpers (`applyOptimisticList` / `applyRepoAction`) to map across every loaded page in infinite entries while continuing to support flat `NotificationsResponse` entries (`CommandPalette` `limit=400`) and keeping `totalCount` / `facets` consistent in `lib/queries.ts` (depends on T085) (Done: the inbox keeps `queryKeys.notifications(filters)` (no limit) as its paged entry, and `select` flattens the pages with the facts of the page fetched last. Optimistic changes apply to every cached notifications entry with that entry's own filters, so the palette's all-states page updates too (`lib/notifications-cache.ts`). A repo-wide done drops the total by the repositories' main counts, which is exact; the type facets drop by the loaded rows until the refetch.)
- [X] T087 [US6] Wire `useInfiniteNotifications` into `InboxView`, trigger `fetchNextPage()` when the virtualizer's last visible index or keyboard `j` / `stepDrawer` approaches within 30 rows of `items.length` (`hasNextPage && !isFetchingNextPage`), and update `ListToolbar` to display `"{totalCount} items"` (or `"Showing {items.length} of {totalCount} items"` when `hasMore`) while scoping `a` and quick-select transparently to loaded items in `app/page.tsx` and `components/inbox/notification-list.tsx` (depends on T086) (Done: the drawer's position label counts against the total as well. The load trigger compares against the loaded server rows, so a list frozen by pending triage intents cannot pull in page after page.)

**Checkpoint**: User Story 6 is independently functional and testable - 10,000-row `upsertThreads` commits in <100 ms with 0 `SQLITE_BUSY` errors, duplicate `muted_subjects` are eliminated, and 10,000-row `GET /api/notifications` delivers <150 KB page 1 payloads with exact full-backlog facets and seamless progressive loading.

---

## Phase 9: Polish & Cross-Cutting Concerns

**Purpose**: Cross-spec documentation hygiene, full merge-gate and coverage verification, E2E regression validation, and end-to-end offline performance certification against `SC-001` through `SC-010`.

- [X] T088 [P] Add a superseding cross-reference note documenting that `009-ui-performance` unifies `<= 25` bulk triage onto the local-first background path in `specs/006-bulk-triage-local-first/spec.md`, and audit tracked files for public-repo hygiene (zero local machine paths, hostnames, private repo names, or credentials) (Done: `docs/item-lifecycle.md` and the auth note in `docs/development.md` were updated too. The audit found no local paths, hostnames, private repo names or credentials in tracked files.)
- [X] T089 Run all five mandatory merge gates and the merge-base coverage ratchet (`make check && make coverage-check` via `Makefile` and `scripts/coverage-ratchet.sh`) and resolve any typecheck, lint, test, or coverage regression (Done for PR 4: `make check` passes 1,639 tests with only the existing `Settings2` lint warning, and the coverage ratchet passes at 92.34% lines against 90.72% at the merge base.)
- [X] T090 Build the production bundle and run the full Playwright E2E regression suite (`make build && make test-e2e` across `tests/e2e/`) confirming `SC-010` zero regression (Done for PR 4: the production build passes and all 65 Playwright checks pass, including the two new pagination checks, on three runs.)
- [X] T091 Run the checked-in offline performance benchmarks (`bun run perf:db`, `bun run perf:ui --scale medium`, `bun run perf:ui --scale large`, `bun run perf:ui --scale xlarge` via `scripts/perf/`) and complete the manual smoke verification checklist in `specs/009-ui-performance/quickstart.md` confirming every `SC-001` through `SC-009` budget (Done for PR 4. `perf:ui` misses 0 budgets at medium, large and xlarge, and the xlarge first page is 115.0 KB. `perf:db` holds the write lock for 51.7 ms on a first sync of 10,000 threads and 41.7 ms on a repeat sync, 15.1 ms and 12.6 ms at 2,500, with 0 of 20 contended writes failing. The covering facets index costs the sync about 10 ms at 10,000 rows, inside both budgets. The 10,000-row inbox read now takes 3.8 ms end to end, under the 5 ms target: the facets are one pass over a covering index with placement decided per repository, and the all-states page walks a created-at index. The five checks in `quickstart.md` section 6 ran in Chromium through Playwright rather than by hand, and each now has an automated check. Items 1 and 2 are `perf:ui` rows: 10 s idle with the drawer open on a PR shows 0 Long Tasks and 32 to 40 ms of task time, with no timer repeating in a trace, and the Shift sweep shows every row's preview at 24 to 25 ms p95. Items 3 to 5 are end-to-end checks in `row-menus.spec.ts`, `repo-multi-select.spec.ts` and `triage.spec.ts`. Two fixes came out of them: the Shift preview painted a frame behind the pointer until the hover update was flushed in the event, and the repository menu guessed its height and ran past the bottom edge until it measured itself.)

---

## Dependencies & Execution Order

### Phase Dependencies

- **Setup (Phase 1)**: No dependencies - starts immediately. T001 and T002 run in parallel; T003 and T004 run in parallel once T002 defines the synthetic seeder.
- **Foundational (Phase 2)**: Depends on Phase 1 completion (or can overlap with T003-T004) - BLOCKS all user stories.
- **User Stories (Phases 3-8)**: All depend on Foundational (Phase 2) completion.
  - **US1 (P1)**: Independent after Phase 2.
  - **US2 (P1)**: Independent after Phase 2. (Touches `app/page.tsx` for dynamic `ItemDrawer` and `lib/github.ts` for token/connection caches.)
  - **US3 (P1)**: Independent after Phase 2. (Touches `app/page.tsx` for `replaceInboxUrl` / no-flash `viewSnapshot` and `components/search/command-palette.tsx`.)
  - **US4 (P1)**: Independent after Phase 2. (Touches `app/page.tsx` and `lib/queries.ts`.)
  - **US5 (P2)**: Independent after Phase 2; sequence `lib/github.ts` after US2's T038 to avoid merge conflicts.
  - **US6 (P2)**: Independent backend after Phase 2; sequence `app/page.tsx`, `lib/queries.ts`, and `components/inbox/notification-list.tsx` after US1/US3/US4 so `useInfiniteNotifications` integrates cleanly with virtualization, no-flash snapshots, and non-blocking `onSettled`.
- **Polish (Phase 9)**: Depends on all desired user stories being complete (and gates T089-T091 run at the end of every PR slice when shipping across 4 PRs).

### Shared File Touch Order (Sequential Priority Execution)

- `app/page.tsx`: US1 (T020, T023) -> US2 (T036) -> US3 (T049) -> US4 (T062) -> US5 (T070) -> US6 (T087)
- `lib/queries.ts`: US1 (T018) -> US4 (T061) -> US6 (T086)
- `lib/github.ts`: US2 (T038) -> US5 (T066)
- `components/inbox/notification-list.tsx`: US1 (T022, T023) -> US6 (T087)
- `components/search/command-palette.tsx`: US2 (T034) -> US3 (T050)

### Within Each User Story

- Tests MUST be written and confirmed failing before implementing production code (Constitution Principle II).
- Pure helpers, schema/indexes, and leaf components before page/route integration.
- Verify story-specific tests pass at each checkpoint before moving to the next story.

---

## Parallel Examples

### Parallel Example: User Story 1

```bash
# Write all failing US1 tests in parallel:
Task: "T011 [P] [US1] Idle 5s and poll-window clock tests in tests/component/sync-status-controls.test.tsx"
Task: "T012 [P] [US1] Markdown memoization test in tests/unit/markdown-render.test.tsx"
Task: "T013 [P] [US1] Shared ItemMenu and virtualized NotificationList tests in tests/component/notification-list-virtual.test.tsx"

# Implement independent memo/ref/leaf modules in parallel:
Task: "T014 [P] [US1] Hoist Markdown constants and React.memo in components/inbox/markdown.tsx"
Task: "T015 [P] [US1] Stabilize merged callback ref in components/ui/checkbox.tsx"
Task: "T016 [P] [US1] Stabilize 30s effect deps in components/brand-mark.tsx"
Task: "T017 [P] [US1] Wrap ItemDrawer in React.memo in components/inbox/item-drawer.tsx"
Task: "T018 [P] [US1] Remove 1 Hz nowMs from useSyncFlow in lib/queries.ts"
Task: "T019 [P] [US1] Create SyncStatusControls in components/inbox/sync-status-controls.tsx"
Task: "T021 [P] [US1] Add shared portal mode to ItemMenu in components/inbox/item-menu.tsx"
```

### Parallel Example: User Story 2

```bash
# Write all failing US2 tests in parallel:
Task: "T024 [P] [US2] Launcher CLI/staleness unit tests in tests/unit/ensure-web-launcher.test.ts"
Task: "T025 [P] [US2] Token and connection probe cache unit tests in tests/unit/github-token-cache.test.ts"
Task: "T026 [P] [US2] WorktreeSlugCache unit tests in tests/unit/config.test.ts"
Task: "T027 [P] [US2] Parallel rate-limit probe tests in tests/unit/rate-limits.test.ts"
Task: "T028 [P] [US2] Settings single-token spawn integration tests in tests/integration/settings-route.test.ts"
Task: "T029 [P] [US2] Cached connection probe integration tests in tests/integration/status-routes.test.ts"
Task: "T030 [P] [US2] Dynamic overlays and /repos virtualization component tests in tests/component/dynamic-overlays-and-repos.test.tsx"

# Implement independent dynamic splits, launcher, and server caches in parallel:
Task: "T031 [P] [US2] Prod-default MODE and dirty-tree staleness in scripts/ensure-web.sh"
Task: "T033 [P] [US2] Dynamic UpdatePopover in components/version-indicator.tsx"
Task: "T034 [P] [US2] Split CommandPaletteDialog in components/search/command-palette.tsx"
Task: "T035 [P] [US2] Dynamic ShortcutsHelp in components/app-shell.tsx"
Task: "T036 [P] [US2] Dynamic ItemDrawer in app/page.tsx"
Task: "T037 [P] [US2] Shared snoozePresets and conditional virtualization in components/repos/repo-row.tsx and app/repos/page.tsx"
Task: "T038 [P] [US2] TokenCacheEntry and ConnectionProbeCache in lib/github.ts"
Task: "T039 [P] [US2] Memoized WorktreeSlugCache in lib/config.ts"
Task: "T040 [P] [US2] Parallel rate-limit probes in lib/rate-limits.ts"
```

### Parallel Example: User Story 3

```bash
# Write all failing US3 tests in parallel:
Task: "T043 [P] [US3] replaceInboxUrl unit tests in tests/unit/url-sync.test.ts"
Task: "T044 [P] [US3] Zero-skeleton filter stability tests in tests/component/inbox-page.test.tsx"
Task: "T045 [P] [US3] FilterSidebar shared menu, CSS hover, and virtualization tests in tests/component/filter-sidebar-perf.test.tsx"
Task: "T046 [P] [US3] ContributionsChip single tooltip and focus dedupe tests in tests/component/contributions-heatmap.test.tsx"
Task: "T047 [P] [US3] E2E filter-stability and history tests in tests/e2e/inbox-filter-persistence.spec.ts"

# Implement independent US3 modules in parallel:
Task: "T048 [P] [US3] Create replaceInboxUrl helper in lib/url-sync.ts"
Task: "T051 [P] [US3] Lazy snoozePresets and shared portal mode in components/inbox/repo-snooze-menu.tsx"
Task: "T054 [P] [US3] Single hovered-day heatmap tooltip and focus dedupe in components/contributions-chip.tsx"
```

### Parallel Example: User Story 4

```bash
# Write all failing US4 tests in parallel:
Task: "T055 [P] [US4] validateBulkReposInput and quiet 1-25 notice unit tests in tests/unit/bulk.test.ts and tests/unit/bulk-result.test.ts"
Task: "T056 [P] [US4] Universal local-first bulk route integration tests in tests/integration/bulk-route.test.ts"
Task: "T057 [P] [US4] Non-blocking BulkBar and batched multi-repo component tests in tests/component/inbox-page.test.tsx"
Task: "T058 [P] [US4] E2E unified local-first triage and withdrawal tests in tests/e2e/triage.spec.ts"
```

### Parallel Example: User Story 5

```bash
# Write all failing US5 tests in parallel:
Task: "T063 [P] [US5] Timeout abort unit tests in tests/unit/github-timeouts.test.ts and tests/unit/contributions-network.test.ts"
Task: "T064 [P] [US5] Parallel fetch, LRU cache, and sync invalidation integration tests in tests/integration/thread-route.test.ts"
Task: "T065 [P] [US5] Debounced N+1/N-1 prefetch component tests in tests/component/item-drawer-prefetch.test.tsx"

# Add outbound read timeouts in parallel:
Task: "T066 [P] [US5] AbortSignal.timeout(10_000) across 10 read helpers in lib/github.ts"
Task: "T067 [P] [US5] AbortSignal.timeout(10_000) across 2 read helpers in lib/contributions.ts"
```

### Parallel Example: User Story 6

```bash
# Implement schema, PRAGMAs, and transaction helper in parallel:
Task: "T077 [P] [US6] Composite and muted_subjects unique indexes in db/schema.ts"
Task: "T078 [P] [US6] busy_timeout, synchronous=NORMAL, dedupe, and index DDL in db/ensure-schema.ts, db/client.ts, tests/support/db-client.node.ts"
Task: "T079 [P] [US6] Cross-driver batch transaction helper in db/tx.ts"

# After T079, refactor all four transactional writers plus SQL query module in parallel:
Task: "T080 [P] [US6] Chunked lookup and transactional upsertThreads in lib/sync.ts"
Task: "T081 [P] [US6] Transactional drainQueue DB updates in lib/queue.ts"
Task: "T082 [P] [US6] Transactional applyActiveSubjectUpdates in lib/subject-states.ts"
Task: "T083 [P] [US6] Transactional 180-day contributionDays upserts in app/api/contributions/route.ts"
Task: "T084 [P] [US6] SQL filtering, cursor codec, and GROUP BY facets in lib/notifications-query.ts"
```

---

## Implementation Strategy

### MVP First (User Story 1)

1. Complete Phase 1: Setup (`T001`-`T004`) to lock in reproducible offline perf measurement.
2. Complete Phase 2: Foundational (`T005`-`T010`) to eliminate 3,779 redundant `TooltipProvider` instances and cache `Intl` formatters.
3. Complete Phase 3: User Story 1 (`T011`-`T023`) to eliminate the 1 Hz idle storm, stabilize render boundaries, hoist `ItemMenu`, and virtualize `NotificationList`.
4. **STOP and VALIDATE**: Run `make check && make coverage-check && make build && bun run perf:ui --scale large` to verify `SC-001` (0 idle Long Tasks) and `SC-002` (<32 ms p95 `j`/`k`/`x`).

### Incremental Delivery (4 Independent PRs from `plan.md`)

When shipping via the four reviewable PRs planned in `specs/009-ui-performance/plan.md`, execute these exact task slices (running `T089`-`T091` verification gates on each PR):

| PR | Scope | Task IDs |
| --- | --- | --- |
| **PR 1** | Render hygiene, zero idle stutter, prod-default launcher, offline perf harness | `T001` (perf scripts), `T002`-`T004`, `T005`-`T010`, `T011`-`T012`, `T014`-`T020`, `T024`, `T031`-`T032`, `T037` (`RepoRow` memo/presets), `T045`-`T046` (lazy presets + 1-tooltip), `T051` (lazy presets), `T054` (1-tooltip) |
| **PR 2** | Zero-RSC filters, no skeleton flash, shared menus, `@tanstack/react-virtual`, `next/dynamic` | `T001` (`@tanstack/react-virtual`), `T013`, `T021`-`T023`, `T030`, `T033`-`T037` (`/repos` virtualization), `T043`-`T045`, `T047`-`T053` |
| **PR 3** | Universal local-first bulk triage, batched multi-repo, non-blocking `onSettled`, short-TTL caches, parallel/cached/prefetched preview, read timeouts, focus/visibility dedupe | `T025`-`T029`, `T038`-`T042`, `T046` (focus dedupe), `T054` (focus dedupe), `T055`-`T062`, `T063`-`T070`, `T088` |
| **PR 4** | SQLite `busy_timeout`, composite + unique `muted_subjects` indexes, atomic transactions, SQL-backed paginated `GET /api/notifications` + `useInfiniteNotifications` | `T071`-`T087`, `T089`-`T091` |

### Parallel Team Strategy

With multiple contributors after Phase 2 completes:

1. **Track A (Inbox & Virtualization)**: US1 (`T011`-`T023`), then US3 (`T043`-`T054`).
2. **Track B (Launcher, Splitting & Server Caches)**: US2 (`T024`-`T042`), then US5 (`T063`-`T070`).
3. **Track C (Triage & SQLite Scaling)**: US4 (`T055`-`T062`), then US6 (`T071`-`T087`).
4. Coordinate merges on shared files (`app/page.tsx`, `lib/queries.ts`, `lib/github.ts`, `components/inbox/notification-list.tsx`) following the Shared File Touch Order above, then run Phase 9 (`T088`-`T091`).

---

## Notes

- `[P]` marks tasks touching disjoint files with no uncompleted prerequisite in the same phase.
- Every task includes exact file paths and quotes `data-model.md` / `contracts/` invariants verbatim so implementation requires zero guesswork.
- Constitution Principle II (TDD) is non-negotiable: run each new or updated test before implementing its production counterpart and verify it fails for the expected reason.
- Zero real GitHub requests or real user DB writes are permitted in any test or `scripts/perf/` run (`GHN_TOKEN` + `tests/support/github-stand-in.ts` + `:memory:` or `os.tmpdir()` only).
- Keep every PR merge-ready via `make check && make coverage-check`, followed by `make build && make test-e2e` and `bun run perf:db` / `bun run perf:ui`.
