# Feature Specification: UI Responsiveness and End-to-End Performance

**Feature Branch**: `t3/ui-performance-plan`

**Created**: 2026-12-06

**Status**: Draft

**Input**: User description: "Significantly improve the UI responsiveness and end-to-end performance of ghn across everyday triage, navigation, filtering, previewing, route transitions, and background syncing at realistic and large notification backlogs (400 to 10,000 notifications across 60 to 200+ repositories)."

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Smooth Idle State and Responsive Keyboard Triage (Priority: P1)

A developer keeps ghn open all day with a realistic or large backlog (400 to 2,000+ visible notifications across 60 to 200+ repositories). While sitting idle on the inbox, the application stays calm without consuming noticeable background CPU or pausing once per second. When triaging with the keyboard (`j` / `k` to move focus, `x` to toggle selection, `a` to toggle select-all, `Shift` to modify or preview actions, typing in search or the command palette, and scrolling through hundreds or thousands of items), every interaction responds smoothly within a single visual frame without dropped frames or memory-driven pauses.

**Why this priority**: Keyboard-first inbox triage is ghn's core daily loop. Idle stalls and multi-hundred-millisecond delays on every keystroke make the inbox feel sluggish even before any remote request runs.

**Independent Test**: Open the inbox with 2,000 notifications across 200 repositories, leave it idle for at least 5 seconds, then step through 20 rows with `j`, toggle selections with `x`, scroll through the list, and type in search filters. Confirm zero idle freezes, smooth near-60 fps keyboard response, and steady responsiveness over repeated actions.

**Acceptance Scenarios**:

1. **Given** an inbox displaying 2,000 notifications across 200 repositories sitting idle, **When** the user waits for 5 seconds without interacting, **Then** no periodic interface freezes occur and typing in the sidebar repository search or command palette remains uninterrupted.
2. **Given** an inbox displaying 2,000 notifications, **When** the user presses `j` or `k` repeatedly to move focus down and up the list, **Then** focus moves smoothly near 60 fps and keeps the active row scrolled into view without dropped frames.
3. **Given** an inbox displaying 2,000 notifications, **When** the user toggles row selection with `x` or presses `Shift`, **Then** visual feedback updates within a single interaction frame without stuttering across unrelated parts of the page.
4. **Given** an inbox open with the preview drawer showing a rich description and comments, **When** the user sits idle reading the drawer, **Then** the drawer content stays calm with no periodic re-processing or scroll stutter.

---

### User Story 2 - Fast Local Launch and Instant Route Transitions (Priority: P1)

A developer launches ghn locally through the default launcher or shortcut, opens the inbox, and moves between Inbox, Repositories, Rate limits, Settings, and Help. The default launcher starts the application in its optimized standard mode (while keeping developer hot-reload mode available as an explicit opt-in), so cold startup is fast and navigating between views completes quickly without multi-second stalls or layout freezes.

**Why this priority**: Starting the everyday local workflow in an unoptimized development mode multiplies cold-load and route-transition latency by 5x to 10x and masks real responsiveness improvements.

**Independent Test**: Start ghn via the default local launcher against a seeded dataset of 2,000 notifications and 200 repositories, measure cold and warm inbox readiness, and navigate across Inbox, Repositories, Rate limits, Settings, and back to Inbox. Confirm standard mode starts by default, opt-in developer mode still works, cold load meets budget, and every route transition feels instant.

**Acceptance Scenarios**:

1. **Given** ghn is not yet running locally, **When** the user invokes the default launcher, **Then** ghn starts in its optimized standard mode and opens the ready inbox in under 500 ms after the local server is up.
2. **Given** a contributor wants live code reloading, **When** they pass the explicit development-mode option or run the development entrypoint, **Then** ghn launches in developer mode with hot reload intact.
3. **Given** ghn is running with 2,000 notifications and 200 repositories, **When** the user switches from Settings, Repositories, or Rate limits back to the Inbox (or between secondary views), **Then** the destination view becomes interactive in under 150 ms without a full-page stall.
4. **Given** the user opens Settings, **When** authentication and storage status load, **Then** status checks reuse valid authentication state and avoid redundant external checks.

---

### User Story 3 - Visually Stable, Instant Filtering and Modifier Previews (Priority: P1)

A developer narrows a large inbox by clicking repository filters, type filters, state filters, age filters, or "Show all" in the sidebar and filter bar, or hovers over repositories while holding `Shift` or `Cmd`/`Ctrl` to preview range and multi-select gestures. Changing or clearing filters never blanks the notification list to a loading placeholder; the current view stays visually stable until the matching rows appear in under 100 ms, shareable URL filter state and remembered filter preferences stay accurate, and modifier hover previews track pointer motion smoothly across repository rows.

**Why this priority**: Filtering is how users slice large backlogs into manageable batches. Blank-screen flashes and 300+ ms delays break visual continuity and discourage rapid multi-filter triage.

**Independent Test**: Load an inbox with 2,000 notifications across 200 repositories, click repository and type filters, clear back to "Show all repositories", use browser Back/Forward, reload to verify remembered filters, and sweep the pointer across repository rows while holding `Shift`. Confirm zero full-list loading flash, filter update times under 100 ms, and responsive modifier previews.

**Acceptance Scenarios**:

1. **Given** an inbox showing 2,000 notifications, **When** the user selects a repository filter, adds a type filter, or clicks "Show all repositories", **Then** the notification list transitions cleanly to the matching items in under 100 ms without blanking to a loading placeholder.
2. **Given** the user changes filters in the inbox, **When** they copy the page address, reload the page, or return from another view, **Then** the page address and remembered filter preferences reflect the exact active filter selection.
3. **Given** 200 repositories listed in the sidebar, **When** the user holds `Shift` or `Cmd`/`Ctrl` and moves the pointer across rows to preview a multi-select gesture, **Then** preview highlights update smoothly without lag across row boundaries.
4. **Given** the user hovers over the header contributions indicator or opens a row or repository action menu, **When** the popover or menu opens, **Then** it opens promptly without pre-computing hidden menu labels or preparing hundreds of inactive overlays ahead of time.

---

### User Story 4 - Immediate Local-First Triage Actions (Priority: P1)

A developer triages individual notifications (`d`, `r`, `u`, `Shift+U`), small multi-selections (1 to 25 items), large selections (over 25 items), repository snooze or digest-rhythm updates, and multi-repository bulk actions. Every triage action updates the visible list and sidebar counts immediately without stalling on live GitHub round-trips or locking the bulk action bar while redundant refreshes finish. Remote GitHub updates run asynchronously in the background, safety confirmations remain intact for destructive operations, and any remote delivery failure stays queued for automatic retry with clear status visibility.

**Why this priority**: Waiting hundreds of milliseconds to several seconds on remote confirmation for every `d` keystroke or multi-repo cleanup undermines ghn's core promise of clearing dozens of notifications in seconds.

**Independent Test**: Trigger single-item done/read/unread, a 10-item selection done, a 30-item bulk done (confirming the safety prompt), a multi-repository bulk done, and a repository snooze while the local test stand-in introduces realistic network latency (300 to 500 ms) and simulated failures. Confirm immediate local UI updates, unlocked controls for subsequent triage, background remote delivery, and queued retry visibility on remote failure.

**Acceptance Scenarios**:

1. **Given** an inbox item or a selection of 1 to 25 items, **When** the user marks them done, read, or unread, **Then** the interface updates immediately without waiting for remote GitHub confirmation, the bulk bar and keyboard shortcuts remain usable for the next action, and remote updates are delivered in the background.
2. **Given** a selection or repository with more than 25 pending items, or any unsubscribe action, **When** the user invokes the destructive action, **Then** the existing confirmation dialog still appears before any local or remote change executes.
3. **Given** the user selects multiple repositories and applies a bulk action (done, read, snooze, or rhythm change), **When** the action runs, **Then** all selected repositories update cleanly in a coordinated batch rather than stalling through serialized full-list reloads per repository.
4. **Given** a background remote write-back fails (offline, expired auth, rate limit, or server error), **When** the failure occurs, **Then** the user's local state remains intact, the pending change stays queued for retry on the next sync, and the existing pending-changes banner informs the user with a manual retry control.
5. **Given** a user marks an item done and immediately marks it unread before background delivery finishes, **When** the background worker processes the queue, **Then** the withdrawn done intent is not sent remotely and the user's latest unread state is preserved.

---

### User Story 5 - Responsive Preview Drawer with Bounded Network Waits (Priority: P2)

A developer opens the preview drawer on an issue, pull request, release, workflow failure, or security alert and steps through adjacent notifications with `j` and `k`. Opening a notification loads its details rapidly by running independent remote lookups concurrently, reusing cached results for recently viewed items, and prefetching likely next items during keyboard triage. Every remote lookup enforces a strict timeout so a slow or hung upstream connection produces a clean fallback state instead of spinning indefinitely.

**Why this priority**: Inline previewing lets users decide without leaving ghn, so serial remote waterfalls and unbounded waits slow down triage and can freeze drawer usability on unreliable networks.

**Independent Test**: Open the preview drawer on a pull request notification with simulated remote latency, step forward and backward across 5 consecutive items using `j` and `k`, revisit a previously viewed item, and trigger a simulated stalled upstream endpoint. Confirm concurrent initial fetch, instant cache or prefetch hits on revisit and step-through, and clean timeout fallback on stalled endpoints.

**Acceptance Scenarios**:

1. **Given** a user opens the preview drawer on a pull request or issue, **When** thread details are not yet cached, **Then** independent detail lookups run concurrently rather than sequentially so wait time is bounded by the slowest single leg rather than their sum.
2. **Given** the preview drawer is open on item N, **When** the user steps to item N+1 or returns to item N, **Then** prefetched or cached details appear with minimal or zero waiting.
3. **Given** a remote preview lookup hangs or becomes unresponsive, **When** the wait exceeds the bounded timeout, **Then** the preview stops waiting cleanly and displays the standard unavailable fallback with a link to open the item on GitHub.

---

### User Story 6 - Non-Blocking Background Sync and Large-Backlog Scaling (Priority: P2)

A developer with a large history (2,000 to 10,000 notifications across 200+ repositories) triggers incremental or full background syncs while actively browsing, filtering, and triaging the inbox. Large sync writes commit efficiently without freezing concurrent local reads or failing with local-storage lock errors. Large filtered inbox views load progressively so initial view readiness, transferred data size, and memory consumption stay bounded regardless of total stored history.

**Why this priority**: Power users with active organizations accumulate thousands of notifications. Unbatched sync writes and unpaginated full-history responses degrade both interactive responsiveness and data reliability at scale.

**Independent Test**: Populate a synthetic backlog of 10,000 notifications across 200 repositories, load the inbox, scroll or step past the first page of results, and run a concurrent background sync while issuing interactive inbox reads and triage writes. Confirm zero local-storage lock errors, fast initial page delivery, accurate sidebar counts across the full backlog, and non-blocking concurrent reads during sync.

**Acceptance Scenarios**:

1. **Given** a backlog of 10,000 notifications across 200 repositories, **When** the user opens or filters the inbox, **Then** the first page of matching notifications and accurate full-backlog sidebar counts load promptly without transferring all 10,000 rows in one response.
2. **Given** a filtered view with more matching notifications than the initial page, **When** the user scrolls toward the bottom or steps down with `j`, **Then** additional pages load seamlessly in order without losing focus, selection, or scroll position.
3. **Given** a full or incremental sync writing thousands of updated notifications, **When** the user concurrently reads the inbox, switches filters, or triages items, **Then** local reads and writes succeed without storage-lock errors or multi-second freezes.
4. **Given** a user repeatedly unsubscribes or mutes notifications sharing the same repository and subject, **When** mute entries are recorded, **Then** duplicate mute records are prevented automatically.

---

### Edge Cases

- **Rapid keyboard stepping past loaded items**: When the user holds `j` near the end of the currently loaded page of a multi-page inbox, the next page loads automatically and focus advances cleanly once rows arrive without jumping back to the top.
- **Select all (`a`) and quick-select on partially loaded large views**: When a filtered view has more matching items than are currently loaded, `a` and quick-select buttons (`All releases`, `All merged`, `All closed`) act only on the currently loaded items, and the toolbar clearly displays loaded vs total matching counts so the user never unknowingly marks thousands of unseen items done. Repository-wide bulk actions ("Mark all as done" / "Mark all as read") continue targeting every actionable item in the chosen repository, including quiet and unloaded rows.
- **Triage immediately followed by filter switch or undo**: When the user marks items done and switches filters before background confirmation finishes, optimistic local state remains consistent across views and never resurrects triaged rows.
- **Browser history navigation with fast filter updates**: When the user clicks several filters and then uses browser Back/Forward or refreshes the page, the page address and active filter selection remain consistent and shareable.
- **Stale server or mode mismatch on default launch**: When the user runs the default launcher while an older version, changed dependencies, or a developer-mode server is already running for that workspace, the launcher detects the mismatch, restarts cleanly into the requested mode, and opens the ready app.
- **Invalid or expired GitHub credentials during cached auth**: If a cached credential is rejected by GitHub, the cache invalidates immediately and subsequent requests fall back cleanly to the offline/disconnected banner and retryable queue without exposing credentials or looping endlessly.
- **Offline or rate-limited preview drawer**: When offline, unauthenticated, or rate-limited, opening the preview drawer fails fast without stalling the inbox or surfacing uncaught errors, and lets the user continue keyboard triage or open the source link externally.
- **Concurrent triage while background sync runs**: If a user marks a notification done or read locally while a sync is simultaneously in flight, the user's local triage intent is not overwritten by stale sync data and never causes a storage lock failure.
- **Zero-match filters and empty states**: Applying filters that match zero notifications (or only quiet/snoozed digest notifications) still displays the exact appropriate empty state or quiet-digest notice without flashing a loading placeholder.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: The inbox MUST sit idle with zero periodic full-page refreshes and zero recurring interface pauses while still keeping relative sync timestamps and poll-window countdowns visually accurate.
- **FR-002**: Keyboard triage interactions (`j`/`k` focus movement, `x` selection toggle, `a` select-all toggle, `Shift` modifier hold, `d`/`r`/`u` triage triggers, and preview drawer stepping) MUST keep interaction cost independent of total backlog size across 400 to 10,000 notifications so off-screen rows do not degrade active interaction speed.
- **FR-003**: Filtering by repository, type, state, or age, and clearing filters back to "All", MUST update the visible list without replacing the list with a loading placeholder while the updated result loads, while keeping the page address canonical, shareable, and synchronized with remembered filter preferences.
- **FR-004**: Sidebar repository filtering, modifier-key selection previews (`Shift`, `Cmd`/`Ctrl`), row action menus, repository action menus, and header popovers MUST defer work for closed menus and inactive overlays until opened so hover, scroll, and filter-typing remain responsive across 200+ repositories.
- **FR-005**: All triage actions (single-item, 1-to-25 selections, over-25 selections, repository-wide done/read, snooze, and digest-rhythm updates) MUST commit locally and reflect immediately in the interface without waiting on remote GitHub round-trips.
- **FR-006**: Remote GitHub write-backs for all triage sizes MUST execute asynchronously in the background with bounded concurrency; failed or offline write-backs MUST remain durably queued for retry on subsequent syncs and surface through the existing pending-changes status banner.
- **FR-007**: Destructive action confirmations MUST remain enforced before local or remote mutation for bulk or repository-wide Done exceeding 25 items and for all Unsubscribe actions; routine 1-to-25 triage actions MUST stay quiet on normal dispatch rather than spamming repetitive notices, while large bulk Done (over 25 items) and repository Done actions covering hidden quiet items MUST retain clear summary notices.
- **FR-008**: Multi-repository bulk actions from the sidebar (done, read, snooze, rhythm) MUST execute without serializing redundant full-list reloads per repository, while preserving partial-failure reporting and per-repository rollback if a local update fails.
- **FR-009**: Withdrawing a queued triage intent (such as marking a recently done or read item unread before remote delivery completes) MUST prevent the superseded remote write-back from executing and preserve the user's latest state.
- **FR-010**: Opening the preview drawer MUST run independent remote detail lookups concurrently, reuse cached results for recently viewed items, prefetch adjacent items during active drawer navigation without interfering with triage, and bound every remote lookup with an explicit timeout and clean fallback UI.
- **FR-011**: The default local launcher MUST start ghn in its optimized standard mode and automatically detect outdated builds, version changes, dependency updates, or runtime mode mismatches, while preserving an explicit opt-in option for developer hot-reload mode.
- **FR-012**: Switching between Inbox, Repositories, Rate limits, Settings, and Help MUST defer loading heavy optional view features (formatted thread content, command search, keyboard shortcut reference, and release update dialogs) until needed so initial page load and route switches stay lightweight.
- **FR-013**: External credential resolution and local workspace environment lookups MUST avoid redundant repeated checks on every request while preserving existing local-first authentication precedence, explicit test-mode credential disabling, zero stored secret files, and immediate invalidation on authentication rejection.
- **FR-014**: Background sync writes and write-back queue drains MUST commit in atomic batches and tolerate concurrent interactive reads and writes without surfacing local-storage lock errors or blocking interactive requests for hundreds of milliseconds.
- **FR-015**: Incremental sync lookups MUST inspect only the relevant subset of stored notifications rather than scanning the entire notification history, and mute records MUST enforce uniqueness per repository and subject so repeated mutes cannot accumulate duplicates.
- **FR-016**: Inbox notification retrieval MUST filter, compute accurate full-backlog sidebar counts, and deliver paginated slices so initial inbox payloads stay bounded at 2,000 to 10,000 stored notifications while supporting seamless progressive loading as the user scrolls or navigates down.
- **FR-017**: When a filtered view is partially loaded across multiple pages, the inbox toolbar MUST display the total matching count (alongside the loaded count when more items remain), and `a` / quick-select MUST operate transparently on the currently loaded items without silently selecting unloaded items.
- **FR-018**: Ambient background status refreshes (connection status, contributions indicator, version check) MUST deduplicate overlapping window focus and visibility events and avoid unnecessary live upstream probes on every inbox mount or triage action.

### Key Entities

- **Notification**: A synced GitHub notification thread belonging to a repository, carrying display metadata (subject, type, live state, merged status, reason, read/done/local-unread flags, timestamp, source link) and digest placement (main flow vs quiet digest).
- **Repository**: A GitHub repository with ownership classification, digest rhythm, next due date, optional snooze expiration, pin flag, reachability status, and aggregated pending/unread/main/quiet counts.
- **Filter Selection**: The canonical user-selected slice of the inbox (repositories, states, types, ages) reflected in the browser address, remembered across sessions, and paired with progressive pagination state for large result sets.
- **Pending Write-Back**: A durable local record of a user's triage intent (done, read, or unsubscribe) awaiting asynchronous delivery to GitHub, tracking attempt count and last failure reason until confirmed or withdrawn.
- **Preview Snapshot**: Cached thread details (issue/PR description, comments, check status, release notes, workflow runs, or security alert metadata) fetched on demand or prefetched for rapid drawer browsing.
- **Sync Session**: An incremental or full refresh cycle coordinating queue drainage, notification listing, subject-state reconciliation, and sync status bookkeeping without interrupting interactive usage.

## Success Criteria *(mandatory)*

### Measurable Outcomes

All interactive budgets below are evaluated on a representative desktop browser (1440x900 viewport) running in default standard mode against an isolated synthetic backlog of **2,000 notifications (1,700 visible main-flow items) across 200 repositories**, and scaling verification covers up to **10,000 notifications across 200 repositories**:

- **SC-001 (Zero Idle Stutter)**: During a 5-second idle window on the inbox, zero noticeable interface freezes (>50 ms) occur and total idle activity stays below 50 ms (down from 845 ms and 6 freezes at baseline).
- **SC-002 (60 fps Keyboard Navigation & Selection)**: Stepping through 20 notifications with `j`/`k` and toggling checkboxes with `x` achieves p95 interaction latency under 32 ms (down from 204.5 ms p95 for `j` and 140.7 ms median for `x` at baseline).
- **SC-003 (Instant Stable Filtering)**: Selecting a repository or type filter or clicking "Show all repositories" completes in under 100 ms (down from 331.8 ms at baseline) with zero full-list loading-placeholder flashes.
- **SC-004 (Immediate Local-First Triage)**: Marking 1 to 25 items done/read/unread or running multi-repo bulk triage reflects in the interface in under 50 ms and settles locally in under 100 ms regardless of upstream GitHub latency (down from 326.8 ms initial / 686.0 ms settled at baseline), with zero blocked follow-up actions.
- **SC-005 (Fast Standard Startup & Route Transitions)**: Cold inbox load in default standard mode completes in under 500 ms (down from 6,252 ms in the previous default launch and 545.7 ms standard baseline), and switching routes between Settings, Repositories, Rate limits, and Inbox completes in under 150 ms (down from 720.5 ms standard / 2,533.9 to 4,577.7 ms previous default at baseline).
- **SC-006 (Sustained Session Stability & Bounded Footprint)**: Sustained triage across 200+ consecutive interactions at 2,000 notifications maintains bounded browser memory usage with zero multi-hundred-millisecond memory pauses and keeps rendered page structure compact enough to prevent navigation layout stalls.
- **SC-007 (Responsive Preview Drawer)**: Revisiting or stepping to a prefetched item in the preview drawer displays details in under 50 ms; uncached pull request previews complete in at most 2 network round-trip stages instead of 3-4 serial stages; stalled remote lookups terminate cleanly within the configured timeout.
- **SC-008 (Non-Blocking Sync at 10,000 Rows)**: Batch-syncing 10,000 notifications commits local writes in under 100 ms total blocking time (down from over 1,100 ms at baseline), with zero local-storage lock errors under concurrent interactive reads and writes.
- **SC-009 (Bounded Large-Backlog Payloads)**: Initial data transferred to load the inbox at 10,000 stored notifications stays under 150 KB (down from 1.26 to 3.94 MB at baseline) while delivering complete, accurate sidebar counts across all 10,000 notifications.
- **SC-010 (Zero Functional Regression)**: Every existing triage, filter-persistence, multi-select, preview, sync, and offline-resilience user journey continues passing across the automated verification suite with zero coverage regression.

## Assumptions

- **Single-user local application model**: ghn continues running locally for one developer against their own GitHub account using existing environment or GitHub CLI authentication with no secret files or hosted backend.
- **Progressive selection semantics**: On large filtered views spanning multiple pages, `a` (Select all) and quick-select controls operate on currently loaded rows and clearly display loaded vs total counts when more pages exist. Repository-wide bulk actions ("Mark all as done", "Mark all as read") continue acting on all matching notifications for those repositories across the full backlog.
- **Confirmation and notice semantics under universal local-first triage**: Moving 1-to-25-item triage to local-first background write-back preserves the existing over-25-item confirmation threshold for Done and always-confirm for Unsubscribe. Routine 1-to-25 actions stay quiet when queued normally so rapid keyboard triage remains uncluttered; any failed or unpushed write-backs remain visible via the existing pending-changes banner and retry automatically on sync.
- **Deterministic offline verification**: All performance and regression checks run against deterministic synthetic datasets and a local GitHub stand-in without contacting live GitHub or touching the user's real local database.
- **Target browser and viewport scope**: Primary performance budgets target modern desktop browsers at desktop viewports (1440x900), while preserving existing responsive mobile sidebar and touch usability.
- **Out of scope**: Introducing remote servers, multi-user sync, third-party telemetry, or changing GitHub's own notification service capabilities (such as GitHub lacking a remote mark-unread action).
