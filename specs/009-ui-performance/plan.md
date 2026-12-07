# Implementation Plan: UI Responsiveness and End-to-End Performance

**Branch**: `t3/ui-performance-plan` | **Date**: 2026-12-06 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `specs/009-ui-performance/spec.md`

## Summary

Eliminate the six measured performance bottlenecks across `ghn` so everyday triage, keyboard navigation, filtering, previewing, route transitions, and background syncing remain near-instant at 400 to 2,000+ notifications across 60 to 200+ repositories and scale cleanly to 10,000 notifications. Delivery is structured as **four independent, reviewable PRs**: (PR 1) client render hygiene, idle zero-stutter, production-default launcher, and checked-in offline perf harness; (PR 2) zero-RSC filter updates, stable no-flash transitions, single shared menus, `@tanstack/react-virtual` list virtualization, and `next/dynamic` code splitting; (PR 3) universal local-first bulk triage with multi-repo batching, non-blocking `onSettled`, short-TTL in-memory token/worktree/connection/thread caches, parallel preview loading, and universal read timeouts; (PR 4) SQLite `busy_timeout`, atomic sync/queue/contribution transactions, composite + unique `muted_subjects` indexes, and SQL-backed paginated `GET /api/notifications` with `useInfiniteQuery`.

## Technical Context

**Language/Version**: TypeScript (strict mode) on Bun runtime; React 19 with Next.js 15 App Router

**Primary Dependencies**: Next.js 15, React 19, Tailwind CSS 4, TanStack Query v5 (`useQuery`, `useInfiniteQuery`, `useMutation`), `@tanstack/react-virtual` (added in PR 2), Zustand v5, `@radix-ui/react-tooltip`, Drizzle ORM over `bun:sqlite` (prod) / `node:sqlite` via `drizzle-orm/sqlite-proxy` (Vitest integration tests), `react-markdown` + `rehype-raw` + `rehype-sanitize` + `remark-gfm` + `remark-emoji` (dynamically split in PR 2)

**Storage**: Local SQLite database in WAL mode (`~/.local/share/ghn/ghn.db`, worktree-isolated under `worktrees/<slug>/ghn.db`, overridable via `GHN_DB_PATH` / `config.json`); `localStorage` for UI prefs (`ghn:inbox-filters`, `ghn:filter-width`, `ghn:drawer-width`, `ghn:filter-sections`, `ghn:sidebar`, `ghn:theme`); process-local in-memory caches for short-TTL token/connection/thread/worktree lookups (never persisted to disk)

**Testing**: Vitest 5 (`unit`, `integration`, `component` projects on Node + happy-dom), Playwright E2E against built production app + local GitHub stand-in (`tests/support/github-stand-in.ts`), plus checked-in offline perf scripts (`scripts/perf/bench-sqlite.ts`, `scripts/perf/profile-ui.mjs`) using `os.tmpdir()` synthetic DBs; local & CI gates `typecheck`, `lint`, `test:unit`, `test:integration`, `test:component`, `coverage-check`

**Target Platform**: Local-first desktop web application running on macOS and Linux (Chromium, WebKit, Firefox at 1440x900 desktop viewport, preserving responsive mobile sidebar)

**Project Type**: Single-project full-stack Next.js web application (`app/`, `components/`, `lib/`, `db/`, `scripts/`, `tests/`)

**Performance Goals**:
- Idle 5 s on `/` (2,000 notifications / 200 repos): 0 Long Tasks (>50 ms), < 50 ms total idle TaskDuration
- `j`/`k` navigation & `x` toggle: p95 < 32 ms (~60 fps)
- Sidebar filter click & "Show all": < 100 ms with 0 loading-skeleton flashes
- Triage actions (1-25, >25, multi-repo): < 50 ms UI feedback, < 100 ms local settle regardless of GitHub latency
- Default cold `/` load: < 500 ms; route transitions (`/settings`, `/repos`, `/rate-limits`, `/`): < 150 ms
- DOM nodes on `/` at 2,000 rows: < 4,000 elements, 1 `TooltipProvider`
- Preview drawer: <= 2 serial GitHub stages uncached, < 50 ms on cache/prefetch hit, 10 s timeout cap on every read
- SQLite `upsertThreads` @ 10,000 rows: < 100 ms blocking time, 0 `SQLITE_BUSY` errors
- `GET /api/notifications` @ 10,000 rows: < 150 KB page 1 payload (~55 KB typical), < 5 ms DB CPU

**Constraints**:
- Zero real GitHub contact or real-DB writes in any test or benchmark (Constitution II)
- Zero secret files; `GHN_TOKEN=""` disable switch strictly honored (Constitution I)
- URL remains canonical for filters; Zustand holds ephemeral global UI flags only, never server records (Constitution III)
- Public repository: zero local machine paths, hostnames, private repo names, or credentials in tracked artifacts
- Backwards-compatible DB upgrade for existing SQLite files (including deduplicating pre-existing `muted_subjects` duplicates before adding `UNIQUE INDEX`)

**Scale/Scope**: 400 to 10,000 stored notifications across 60 to 200+ repositories; 4 focused PRs spanning client components, API routes, SQLite schema/queries, launcher scripts, and offline perf tooling

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

### Pre-Research Gate Evaluation

- **I. Local-First, No Secret Files**: **PASS with explicit guardrail**. No secret files are introduced and local SQLite remains the sole persistent store. Potential tension: PR 3 caches the `gh auth token` CLI fallback in process memory (60 s TTL) instead of spawning a shell on every single request. Guardrail: env vars (`GHN_TOKEN` including empty-string test disable, `GH_TOKEN`, `GITHUB_TOKEN`) are always read fresh first and never cached; cached CLI token stays in process memory only (never written or logged), invalidates immediately on any 401/403 auth response and on explicit `/api/sync` failure, and exposes a test reset helper.
- **II. Test-First With Offline Suite (NON-NEGOTIABLE)**: **PASS with obligation**. Every PR writes failing unit, integration, and component tests first before production edits, running strictly against the local GitHub stand-in and in-memory / `os.tmpdir()` synthetic DBs. Notice PR 3 intentionally supersedes the `<= 25` synchronous remote wait from `specs/006-bulk-triage-local-first/spec.md`; existing integration (`bulk-route.test.ts`) and E2E (`triage.spec.ts`) tests asserting synchronous remote errors on `<= 25` batches MUST be updated alongside the new contract tests rather than weakened or skipped.
- **III. Simplicity Over Abstraction**: **PASS with tracked exceptions**. URL remains canonical for filters (`window.history.replaceState`), server state stays in TanStack Query, page-local menu/clock state stays local, and Zustand subscriptions actually *decrease* (from ~1,700 per-row `menuRequest` subscribers to 1). Two additions require explicit Complexity Tracking entries: (1) adding `@tanstack/react-virtual` in PR 2, and (2) adding SQLite composite/unique indexes + `PRAGMA busy_timeout` + SQL pagination in PR 4. Multi-repo snooze/rhythm avoids adding a new backend endpoint by batching concurrent client patches with single invalidation.
- **IV. Gates Before Merge**: **PASS with obligation**. Every PR runs all five fast gates (`typecheck`, `lint`, `test:unit`, `test:integration`, `test:component`) plus `make coverage-check` (no coverage drop). E2E and browser perf scripts (`perf:ui`) remain outside `make check` because they require a production build and Chromium, and are run explicitly per PR after `make build`.
- **V. Small Reviewable Changes**: **PASS**. Work is decomposed into four vertical, independently mergeable PRs with clear before/after metrics and zero cross-PR half-states.

### Post-Design Re-Check (2026-12-06)

- **Principle I**: Verified in [data-model.md](data-model.md) and [research.md](research.md) Decision 8. `TokenCacheEntry` never caches env vars, strictly preserves `GHN_TOKEN=""` disable, hashes tokens in `ConnectionProbeCache` keys, invalidates on 401/403, and never persists secrets.
- **Principle II**: Verified across all four PRs and [quickstart.md](quickstart.md). Offline perf harness (`scripts/perf/`) reuses `tests/support/github-stand-in.ts` and `os.tmpdir()`, never touching real GitHub or real user DBs.
- **Principle III**: Verified. Complexity Tracking records `@tanstack/react-virtual`, SQLite indexes/`busy_timeout`, and process-local in-memory caches with rejected simpler alternatives. Unifying `POST /api/notifications/bulk` on one local-first path *reduces* code branches compared to the previous split path.
- **Principle IV & V**: Verified. Each of PR 1-4 is scoped cleanly (~8-14 files), independently testable, maintains coverage ratchet parity, and ships tangible user-visible latency improvements on its own. No vacuous passes remain.

## Project Structure

### Documentation (this feature)

```text
specs/009-ui-performance/
├── spec.md                              # Technology-agnostic requirements & budgets
├── checklists/
│   └── requirements.md                  # Validated specification quality checklist
├── plan.md                              # This file (architecture & 4-PR delivery plan)
├── research.md                          # Phase 0 baseline measurements & 11 decisions
├── data-model.md                        # Indexes, PRAGMAs, cursor, caches, UI state
├── quickstart.md                        # Offline verification & perf benchmark guide
├── contracts/
│   ├── notifications-api.md             # Paginated GET /api/notifications contract
│   ├── bulk-triage-api.md               # Universal local-first POST /api/notifications/bulk
│   └── thread-and-launcher.md           # GET /api/thread parallel/cache/timeouts & launcher CLI
└── tasks.md                             # Phase 2 output (/speckit-tasks - created next)
```

### Source Code (repository root)

```text
app/
├── providers.tsx                        # PR 1: single root TooltipProvider
├── page.tsx                             # PR 1-4: isolated clock/shiftHeld, replaceState, no skeleton flash, dynamic ItemDrawer, infinite query, batched bulk
├── repos/page.tsx                       # PR 1-2: shared snooze presets, conditional virtualization
└── api/
    ├── connection/route.ts              # PR 3: short-TTL probe cache, bypass on ?fresh=1 / sync
    ├── contributions/route.ts           # PR 4: transactional 180-day contributionDays upsert
    ├── notifications/
    │   ├── route.ts                     # PR 4: SQL filtering, GROUP BY facets, keyset cursor pagination
    │   └── bulk/route.ts                # PR 3: universal local-first + repositoryIds[] batching
    ├── settings/github/route.ts         # PR 3: single token spawn via lib/settings-status.ts
    ├── sync/route.ts                    # PR 3-4: token cache invalidation/bypass, transactional writes
    └── thread/
        ├── route.ts                     # PR 3: parallel content+comments / release fetch, LRU cache
        └── sync/route.ts                # PR 3: invalidate thread LRU cache on explicit sync

components/
├── app-shell.tsx                        # PR 2: dynamic ShortcutsHelp & lazy CommandPalette dialog
├── brand-mark.tsx                       # PR 1: stabilize 30 s effect deps
├── contributions-chip.tsx               # PR 1, 3: single shared heatmap tooltip; deduplicated focus/visibility
├── version-indicator.tsx                # PR 2: next/dynamic UpdatePopover (removes markdown/parse5 from root layout)
├── inbox/
│   ├── sync-status-controls.tsx         # PR 1 (new): isolated leaf clock & shiftHeld for sync header
│   ├── notification-list.tsx            # PR 1, 2, 4: React.memo row, single shared ItemMenu & menuRequest, useWindowVirtualizer, infinite load trigger
│   ├── item-menu.tsx                    # PR 2: controlled single-instance menu portal
│   ├── filter-sidebar.tsx               # PR 1, 2: React.memo row, single shared RepoSnoozeMenu/RepoBulkMenu, CSS hover visibility, conditional virtualization
│   ├── repo-snooze-menu.tsx             # PR 1, 2: lazy snoozePresets, controlled shared portal mode
│   ├── digest-section.tsx               # PR 2: shared RepoSnoozeMenu portal
│   ├── item-drawer.tsx                  # PR 1, 3: React.memo, adjacent N+1/N-1 prefetch
│   └── markdown.tsx                     # PR 1: hoisted plugin/component constants + React.memo
├── repos/repo-row.tsx                   # PR 1: shared/lazy snooze presets + React.memo
├── search/command-palette.tsx           # PR 2: split tiny shortcut trigger from dynamically loaded dialog body
└── ui/
    ├── checkbox.tsx                     # PR 1: stable merged callback ref
    └── tooltip.tsx                      # PR 1: remove per-Tooltip Provider with isolated-test context fallback

db/
├── client.ts                            # PR 4: PRAGMA busy_timeout=5000, synchronous=NORMAL
├── ensure-schema.ts                     # PR 4: PRAGMAs, composite indexes, muted_subjects dedupe + UNIQUE index
├── schema.ts                            # PR 4: Drizzle composite indexes + mutedSubjects uniqueIndex
└── tx.ts                                # PR 4 (new): cross-driver sync-safe batch transaction helper (bun:sqlite + node:sqlite test adapter)

lib/
├── bulk.ts                              # PR 3: validateBulkReposInput, quiet <=25 background notice helper
├── config.ts                            # PR 3: memoized getWorktreeSlug + test cache reset
├── contributions.ts                     # PR 3: AbortSignal.timeout on read fetches
├── digest.ts                            # PR 1: cached Intl.DateTimeFormat for formatDueDate
├── github.ts                            # PR 3: 60 s CLI token cache + inflight dedupe, connection probe cache, AbortSignal.timeout on all read helpers
├── notifications-query.ts               # PR 4 (new): SQL filter predicates, cursor codec, GROUP BY facets & paginated mainFlow query
├── queries.ts                           # PR 1, 3, 4: drop 1 Hz nowMs from useSyncFlow, non-blocking onSettled, batched multi-repo hooks, useInfiniteNotifications
├── queue.ts                             # PR 4: transactional post-network drainQueue DB updates
├── rate-limits.ts                       # PR 3: parallel bucket probes
├── settings-status.ts                   # PR 3: reuse resolved token in probeConnection(token)
├── snooze.ts                            # PR 1: cached Intl.DateTimeFormat instances
├── subject-states.ts                    # PR 4: transactional applyActiveSubjectUpdates writes
├── sync.ts                              # PR 4: chunked WHERE id IN (...) lookup + transactional upsertThreads
└── url-sync.ts                          # PR 2 (new): thin window.history.replaceState helper for inbox filters

scripts/
├── ensure-web.sh                        # PR 1: MODE="prod" default, --dev opt-in, dirty/build freshness check
├── open-ghn-web.sh                      # PR 1: updated comments/usage inheriting prod default
└── perf/                                # PR 1 (new): checked-in offline perf verification harness
    ├── seed-synthetic.ts                # Synthetic Medium (400/60), Large (2,000/200), XLarge (10,000/200) DB builder in os.tmpdir()
    ├── bench-sqlite.ts                  # Bun SQLite & API route micro-benchmark (`bun run perf:db`)
    └── profile-ui.mjs                   # Playwright + CDP UI responsiveness harness (`bun run perf:ui`)

tests/
├── unit/                                # Per-PR unit tests (snooze/Intl, token/worktree cache, cursor/SQL builders, bulk notice rules)
├── integration/                         # Per-PR integration tests (updated bulk-route, thread parallel/cache/timeout, notifications pagination/SQL parity, sync transaction & busy_timeout)
├── component/                           # Per-PR component tests (isolated clock, stable no-flash filter, shared menus, virtualized keyboard nav, ContributionsChip dedupe)
└── e2e/                                 # Updated triage.spec.ts + pagination/filter-stability E2E coverage
```

**Structure Decision**: Preserve the single-project Next.js layout (`app/`, `components/`, `lib/`, `db/`, `scripts/`, `tests/`). Introduce only three small, cohesive new runtime modules (`components/inbox/sync-status-controls.tsx`, `lib/url-sync.ts`, `lib/notifications-query.ts` + `db/tx.ts`) plus `scripts/perf/` for offline verification.

---

## Phased Delivery Plan (4 Independent PRs)

Each PR is independently shippable, passes all five gates plus coverage ratchet and E2E, and records verifiable before/after metrics via `bun run perf:ui` and `bun run perf:db`.

### PR 1: Quick Client Render Hygiene, Zero Idle Stutter, Prod-Default Launcher & Offline Perf Harness

**Goal**: Eliminate the 1 Hz idle storm, eliminate 3,779 redundant Radix `TooltipProvider` instances, stop eager closed-row `Intl` work, switch everyday local launches to production mode, and check in the reproducible offline perf harness so PRs 1-4 are measured consistently.

**Deliverables**:
1. **Single root `TooltipProvider`** (`app/providers.tsx`, `components/ui/tooltip.tsx`, `tests/component/support/render-with-query.tsx`) with bare-test fallback context; replace 180 heatmap `<Tooltip>`s in `components/contributions-chip.tsx` with 1 shared hovered-day tooltip.
2. **Isolate 1 Hz clock & `shiftHeld`** (`lib/queries.ts`, new `components/inbox/sync-status-controls.tsx`, `app/page.tsx`): remove `nowMs` tick from `useSyncFlow`; tick inside leaf component at 1 Hz only while `inPollWindow`, else 30 s.
3. **Memoization & ref/effect stability**: hoist `Markdown` plugin/component constants + `React.memo(Markdown)`, `React.memo(ItemDrawer)`, `React.memo(NotificationRow)`, `React.memo(RepoFilterRow)`; stable `Checkbox` merged callback ref (`components/ui/checkbox.tsx`); stable `BrandMark` effect (`components/brand-mark.tsx`); O(1) guard checks before `document.querySelector` in `app/page.tsx` keydown handler.
4. **Lazy `snoozePresets` & cached `Intl`**: defer `snoozePresets(Date.now())` until menu open in `components/inbox/repo-snooze-menu.tsx`, share computed presets in `app/repos/page.tsx` -> `components/repos/repo-row.tsx`, cache `Intl.DateTimeFormat` in `lib/snooze.ts` and `lib/digest.ts`.
5. **Production-default local launcher**: default `MODE="prod"` in `scripts/ensure-web.sh` with `--dev` opt-in (keeping `--prod` alias), update `Makefile`, `scripts/open-ghn-web.sh`, `docs/development.md`.
6. **Checked-in offline perf harness**: `scripts/perf/{seed-synthetic.ts,bench-sqlite.ts,profile-ui.mjs}` wired as `bun run perf:db` and `bun run perf:ui`.

**Test-First Verification**:
- Unit: cached `Intl` output parity in `lib/snooze.ts` & `lib/digest.ts`; launcher CLI option & staleness script tests.
- Component: idle 5 s fake-timer test proving `InboxView` does not re-render at 1 Hz while poll-window countdown still ticks; `Markdown` memoization test proving parent tick does not re-parse; `ContributionsChip` single-tooltip hover test; bare-rendered `HintTooltip` still renders without throwing.
- Perf checkpoint (`large` prod): Idle Long Tasks **6 -> 0** (`SC-001`), `TooltipProvider`s **3,780 -> 1**, default cold load **6,252 ms -> < 500 ms** (`SC-005`), `j`/`x` latency drops ~50-65% even before virtualization.

---

### PR 2: Instant Stable Filtering, Shared Menus, Virtualization & Dynamic Code Splitting

**Goal**: Cut inbox DOM size by >90%, make filtering instant with zero skeleton flashes, bring `j`/`k`/`x` latency into 60 fps territory (<32 ms p95), and remove `react-markdown`/`parse5` and optional dialogs from the root layout bundle.

**Deliverables**:
1. **Zero-RSC filter URL updates**: add `lib/url-sync.ts` (`window.history.replaceState` wrapper); switch `InboxView` `setFilters` and bare-entry restore from `router.replace` to `replaceInboxUrl`; keep `CommandPalette` cross-route `router.push` intact.
2. **Eliminate loading-skeleton flash**: remove `notifQuery.isPlaceholderData` from `"loading"` in `app/page.tsx` and keep `viewSnapshot` showing the previous rows until the new filter's data lands atomically.
3. **Single shared menu portals & drop per-row store subscriptions**: hoist `ItemMenu` and the sole `useUIStore(s => s.menuRequest)` subscriber to `NotificationList`; hoist `RepoSnoozeMenu` / `RepoBulkMenu` to `FilterSidebar` and `DigestSection`; replace per-row `useRowVisibility` React state with CSS group-hover/focus-within.
4. **List virtualization**: add `@tanstack/react-virtual`; virtualize `NotificationList` via `useWindowVirtualizer` (coordinating `j`/`k`, `stepDrawer`, and `loadLastOpened` via `scrollToIndex`); conditionally virtualize `FilterSidebar` repo list and `/repos` list when > 50 rows.
5. **Dynamic code splitting**: `next/dynamic(..., { ssr: false })` for `UpdatePopover` (in `components/version-indicator.tsx`), `ItemDrawer` (in `app/page.tsx`), `CommandPaletteDialog` body (in `components/search/command-palette.tsx`), and `ShortcutsHelp` (in `components/app-shell.tsx`).

**Test-First Verification**:
- Component: filter switch renders zero `<LoadingInbox />` skeleton while new query resolves; shared `ItemMenu` / `RepoSnoozeMenu` open via click, right-click, `Shift+F10`, and `m`, navigate with keyboard, and restore focus; virtualized `NotificationList` steps `j`/`k`/`x`/`a` cleanly across 500+ items; update `tests/component/inbox-page.test.tsx` URL spy for `replaceInboxUrl`.
- E2E: `inbox-filter-persistence.spec.ts`, `repo-multi-select.spec.ts`, `palette-scopes.spec.ts`, plus new filter-stability assertion (zero skeleton flash on repo/type click + browser Back/Forward).
- Perf checkpoint (`large` prod): DOM nodes **41,091 -> < 2,500** (`SC-006`), `j`/`k`/`x` p95 **< 32 ms** (`SC-002`), sidebar "Show all" **331.8 ms -> < 100 ms** (`SC-003`), `/settings -> /` **720.5 ms -> < 150 ms** (`SC-005`).

---

### PR 3: Universal Local-First Triage, Non-Blocking GitHub/CLI I/O & Fast Preview Drawer

**Goal**: Make every triage action settle locally in <100 ms regardless of GitHub latency, eliminate redundant `gh` / `git` subprocess spawns, parallelize and cache thread previews with prefetching, and enforce timeouts on every outbound read.

**Deliverables**:
1. **Universal local-first `POST /api/notifications/bulk`**: unify `<= 25` and `> 25` remote-backed actions onto one transactional local update + `enqueueWritebacksSync` + `scheduleBackground` path; add `repositoryIds: string[]` multi-repo batching ([contracts/bulk-triage-api.md](contracts/bulk-triage-api.md)); keep `BULK_CONFIRM_THRESHOLD = 25` for UI confirmations and keep 1-to-25 routine dispatch notices quiet while preserving >25 and quiet-split summaries.
2. **Non-blocking client mutations & batched multi-repo actions**: stop returning refetch Promises from `onSettled` in `useBulkAction`, `useMarkRepoDone`, `useMarkRepoRead`; wire `markRepoDone` / `markRepoRead` to batched `repositoryIds`; run multi-repo `bulkSnooze` / `bulkRhythm` via `Promise.allSettled` + single invalidation.
3. **In-memory CLI/config/connection caches**: 60 s TTL + in-flight dedupe for `gh auth token` in `lib/github.ts` (env vars uncached, `GHN_TOKEN=""` respected, 401 invalidation, `clearTokenCache()`); pass resolved token into `probeConnection(token)` inside `lib/settings-status.ts`; memoize `getWorktreeSlug()` in `lib/config.ts`; short-TTL connection probe cache in `lib/github.ts` / `app/api/connection/route.ts`.
4. **Parallelized, cached, prefetched preview drawer & read timeouts**: parallelize `fetchSubjectContent` + `fetchThreadComments` (and release tag + live thread lookup) in `app/api/thread/route.ts`; add 60 s / 100-entry LRU cache invalidated by `POST /api/thread/sync`; add debounced `N+1`/`N-1` client prefetch in `ItemDrawer`/`InboxView`; add `AbortSignal.timeout(10_000)` to all 12 unguarded read helpers in `lib/github.ts` and `lib/contributions.ts`; parallelize `fetchRateLimits` probes; coalesce `focus` + `visibilitychange` in `components/contributions-chip.tsx`.

**Test-First Verification**:
- Unit: `lib/github.ts` token cache TTL/dedupe/401-invalidation/`GHN_TOKEN=""` bypass; `lib/config.ts` `getWorktreeSlug()` memoization; `lib/bulk.ts` `validateBulkReposInput` and quiet <=25 notice rules; timeout abort behavior on read helpers.
- Integration: update `tests/integration/bulk-route.test.ts` for universal local-first + background drain + `repositoryIds[]` + failure-stays-queued + withdrawal-before-drain; `tests/integration/thread-route.test.ts` verifying parallel fetch overlap, LRU cache hit, `POST /api/thread/sync` cache invalidation, and timeout `502` fallback; `tests/integration/settings-route.test.ts` verifying single `gh auth token` spawn; `tests/integration/status-routes.test.ts` verifying cached connection probe.
- Component & E2E: update `tests/e2e/triage.spec.ts` and `tests/component/inbox-page.test.tsx` for unified local-first response + non-blocking `BulkBar`; verify `ContributionsChip` fires once on simultaneous `focus` + `visibilitychange`.
- Perf checkpoint (`large` prod, 300 ms simulated stand-in delay): `d` mark done **326.8 / 686.0 ms -> < 50 ms UI / < 100 ms settle** (`SC-004`), `GET /api/settings/github` **241.7 ms -> < 20 ms warm**, preview step-through **< 50 ms on prefetch hit** (`SC-007`).

---

### PR 4: SQLite Transactions, Indexes, `busy_timeout` & SQL-Backed Paginated `/api/notifications`

**Goal**: Eliminate sync event-loop stalls and `SQLITE_BUSY` lock errors at 10,000 rows, fix duplicate `muted_subjects`, and bound `/api/notifications` payloads and DB CPU via SQL filtering, `GROUP BY` facets, and keyset cursor pagination.

**Deliverables**:
1. **SQLite WAL concurrency & indexes**: set `PRAGMA busy_timeout = 5000` and `PRAGMA synchronous = NORMAL` in `db/ensure-schema.ts`, `db/client.ts`, `tests/support/db-client.node.ts`; add `notifications_done_created_idx`, `notifications_repo_done_created_idx`, `notifications_repo_read_idx`, and pre-deduped `UNIQUE INDEX muted_subjects_repo_subject_uniq` in `db/schema.ts` and `db/ensure-schema.ts` ([data-model.md](data-model.md)).
2. **Cross-driver transactions & incremental sync lookup**: add `db/tx.ts`; refactor `upsertThreads` (`lib/sync.ts`) to use chunked `WHERE id IN (...)` instead of `SELECT * FROM notifications` and wrap DB commits in one transaction; wrap `drainQueue` DB updates (`lib/queue.ts`), `applyActiveSubjectUpdates` writes (`lib/subject-states.ts`), and 180-day `contributionDays` writes (`app/api/contributions/route.ts`) in transactions.
3. **SQL-backed paginated `GET /api/notifications`**: add `lib/notifications-query.ts` implementing SQL filter predicates, keyset cursor codec, SQL `GROUP BY` facets (`types`, `repos`, `collapsedSection`, `readable`, `pendingAll`), and paginated `mainFlow` (`DEFAULT_PAGE_SIZE = 200`, `limit` up to `400`, additive `totalCount`, `nextCursor`, `hasMore`) ([contracts/notifications-api.md](contracts/notifications-api.md)).
4. **Client infinite pagination**: add `useInfiniteNotifications` in `lib/queries.ts`; wire `InboxView` + virtualized `NotificationList` to load next pages automatically within 30 rows of tail (and on keyboard `j` near tail); update `ListToolbar` to display `totalCount` (and `"Showing N of M items"` when `hasMore`) while keeping `a`/Quick select transparently scoped to loaded rows.

**Test-First Verification**:
- Unit: cursor encode/decode + malformed cursor rejection; SQL filter predicate parity against pure `lib/filters.ts` / `lib/digest.ts` / `lib/snooze.ts` across all filter combinations.
- Integration: `tests/integration/notifications-route.test.ts` extended with multi-page cursor traversal (zero gaps/dupes under concurrent Done mutations), full-backlog facet accuracy across pages, invalid cursor `400`, and `EXPLAIN QUERY PLAN` / index usage checks; `db/ensure-schema.ts` upgrade test with pre-existing duplicate `muted_subjects` rows; concurrent sync + read + write `busy_timeout` lock-freedom test; `tests/integration/sync-performance.test.ts` transactional `upsertThreads` timing check.
- Component & E2E: multi-page inbox scroll/keyboard progression + toolbar `"Showing 200 of N"` + `a` selects loaded items; full `make build && make test-e2e`.
- Perf checkpoint (`perf:db` & `perf:ui --scale xlarge`): 10,000-row `upsertThreads` **1,111 ms -> < 100 ms (~16 ms)** (`SC-008`), 0 `SQLITE_BUSY` errors (`SC-008`), 10,000-row `/api/notifications` **1.26-3.94 MB -> < 150 KB (~55 KB)** and **13-15 ms -> < 5 ms DB CPU** (`SC-009`).

---

## Complexity Tracking

| Violation / Addition | Why Needed | Simpler Alternative Rejected Because |
| --- | --- | --- |
| New dependency: `@tanstack/react-virtual` (PR 2) | Caps mounted DOM nodes and React fibers to ~25-40 rows across 2,000-10,000 notifications, cutting route-switch forced layout (88.8 ms -> <3 ms), per-render heap allocation (28.8 MB), and `j`/`k` latency (<32 ms p95). | CSS `content-visibility: auto` skips browser paint/layout for off-screen rows but still mounts and reconciles 41,000+ DOM nodes and 121k React fibers in React/V8; hand-rolled window virtualization is brittle with dynamic row heights and keyboard `scrollToIndex`. |
| SQLite composite + unique indexes & `PRAGMA busy_timeout` (PR 4) | Eliminates full-table scans and JS sorting on 10,000-row `/api/notifications`, prevents `SQLITE_BUSY` crashes after 0.38 ms under concurrent sync, and fixes a live bug where `muted_subjects` `.onConflictDoNothing()` silently inserts duplicates. | Keeping in-memory JS filtering + unindexed scans ships 3.94 MB JSON and scans all 10k rows per request, failing `SC-008` and `SC-009`; `busy_timeout = 0` cannot be fixed in JS retry loops cleanly across Drizzle statements. |
| Process-local in-memory caches (`gh auth token`, `getWorktreeSlug`, `probeConnection`, `GET /api/thread` LRU) (PR 3) | Eliminates redundant OS subprocess spawns (`gh auth token` / `git rev-parse`) and serial live GitHub round-trips on `/api/settings/github` (241.7 ms), `/api/connection`, and drawer revisits while preserving zero secret files on disk. | Client-only TanStack Query caching cannot prevent cold server spawns across independent endpoints (`/api/connection`, `/api/contributions`, `/api/settings/github`, `/api/thread`) or cross-route requests; SQLite persistence for preview payloads would add unnecessary schema complexity. |
| Unified local-first bulk triage for `<= 25` items (PR 3, supersedes `006-bulk-triage-local-first` split) | Eliminates blocking HTTP waits on live GitHub calls during single-item and small-batch keyboard triage (`d`, `r`, `Shift+U`), meeting `SC-004` (<100 ms local settle). | Keeping the `<= 25` synchronous remote wait preserves multi-hundred-ms to multi-second latency on every `d` keystroke over real networks and keeps duplicated sync/async branches in `app/api/notifications/bulk/route.ts`. |
