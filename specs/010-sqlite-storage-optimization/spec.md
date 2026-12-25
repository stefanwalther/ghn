# Feature Specification: Local Storage Performance and Footprint Optimization

**Feature Branch**: `t3/optimize-sqlite-usage-logs`

**Created**: 2026-12-09

**Status**: Draft

**Input**: User description: "Given the current usage and log-files, can you find optimizations to our Sqlite DB (indices, etc.)? Specify the ten verified local-storage optimizations surfaced from real server logs and local databases: batched rate-limit-aware background delivery, bounded write-journal checkpointing, scoped repository bulk candidate filtering, single-pass pending-queue health and ordered queue reads, snapshot-consistent inbox reads that skip zero-match page lookups and optimize quiet-digest ordering and open-inbox filtering, age-filtered sidebar counting without multi-repo regression, unused index removal, and batched range-bounded sync and contribution reads."

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Bounded Storage Footprint and Rate-Limit-Aware Background Delivery (Priority: P1)

A developer clears hundreds of notifications in one action (such as marking an entire noisy repository done). Background delivery pushes those changes to GitHub without slowing down the inbox. If GitHub responds with a rate limit, background delivery stops claiming further queued items immediately rather than burning retries and writing hundreds of individual failure records one by one. Both normal completions and failure updates commit to local storage in compact batches, and local storage automatically compacts its write journal so the database size shown in Settings stays close to the actual stored data instead of ballooning to several times the data size.

**Why this priority**: Real usage databases showed write journals growing 2.3x to 7.1x larger than the database itself (2.2 to 3.0 MB of journal on 0.4 to 1.0 MB of data) and hundreds of rate-limited write-back entries accumulating after bulk triage. Fixing background delivery batching, rate-limit stopping, and journal compaction addresses the largest observed storage and write-amplification waste directly.

**Independent Test**: Queue 400+ pending triage changes and trigger background delivery against a local test stand-in (once succeeding and once returning a rate limit after the first few items). Verify that rate limiting halts further claims immediately, local commits happen in compact batches, withdrawn intents are never delivered, and total on-disk storage footprint stays bounded after delivery finishes.

**Acceptance Scenarios**:

1. **Given** 400 queued triage changes and a remote stand-in that returns a rate-limit response on the first failure, **When** background delivery runs, **Then** workers stop claiming remaining queued items after the rate limit is detected, unclaimed items remain untouched with zero incremented attempts, and all observed delivery outcomes commit in compact atomic batches.
2. **Given** 400 queued triage changes and a remote stand-in that accepts every push, **When** background delivery completes, **Then** every delivered item is removed from the pending queue in compact batches rather than hundreds of separate durable commits, and uncompacted journal growth stays tightly bounded.
3. **Given** a developer clears a large batch of notifications and then immediately marks one item unread before background delivery finishes, **When** background delivery processes the batch, **Then** the withdrawn item is not pushed remotely (if not yet sent) and its latest local unread state is never overwritten by a stale delivery commit.
4. **Given** an active local session performing repeated syncs and bulk triage bursts, **When** the developer inspects storage size in Settings or continues reading the inbox, **Then** the write journal compacts automatically at a bounded threshold so on-disk storage does not remain multiples larger than the stored records, while concurrent reads continue without blocking.

---

### User Story 2 - Fast Scoped Bulk Actions on Done-Heavy Notification Histories (Priority: P1)

Over weeks and months of daily use, completed notifications make up 85% to 90%+ of stored history, and most completed notifications still carry an unread flag because marking a thread done does not mark it read. When a developer runs a repository-wide or multi-repository "Mark all as read" or "Mark all as done" action from the sidebar while filters (state, type, or age) are active, the application narrows candidates directly to matching items inside the active scope instead of retrieving hundreds or thousands of historical completed items and discarding them afterward.

**Why this priority**: Real local databases contain 87% completed rows, with 58% of all rows marked both completed and unread. Unscoped candidate lookups waste work proportional to the entire historical archive every time a developer marks a repository read.

**Independent Test**: Seed a 25,000-notification history where 90% of rows are completed (with most completed rows still unread), then execute scoped repository-wide and multi-repository "Mark all as read" and "Mark all as done" across state, type, and age filter combinations, including repositories that have zero open items. Verify exact affected counts match sidebar counts, no out-of-scope records change, and candidate lookup time remains fast regardless of historical completed volume.

**Acceptance Scenarios**:

1. **Given** a repository with 500 completed unread notifications and 0 open notifications while the inbox is filtered to open items, **When** the developer triggers "Mark all as read" on that repository, **Then** zero items are updated, zero historical completed records are loaded for post-filtering, and the action returns immediately.
2. **Given** 5 selected repositories in a 25,000-notification history (90% completed) with active state, type, and age filters, **When** the developer triggers multi-repository "Mark all as read" or "Mark all as done", **Then** only matching notifications (including matching quiet digest items for those repositories) are updated, matching the sidebar counts identically.
3. **Given** a direct caller invokes repository-wide "Mark all as read" or "Mark all as done" with no filter scope, **When** the action runs, **Then** it continues to target every actionable notification in the specified repositories, preserving full backward compatibility.

---

### User Story 3 - Lightweight Pending-Queue Health Polling and Queue Inspection (Priority: P1)

When the experimental event-queue progress bar is enabled, the browser polls queue health every 15 seconds, making it the highest-frequency local request in server logs (nearly 3x more frequent than inbox loads). Every inbox load also checks whether any queued write-backs have failed. Queue-health polling computes only queue depth and oldest pending age in one lightweight pass without computing unused failure-reason breakdowns; full queue health and ordered queue inspection run without redundant full-queue scans or full-queue sorting; and failed-depth checks on inbox loads avoid scanning healthy in-flight queues.

**Why this priority**: Queue-health polling runs continuously whenever a tab is open, and failed-depth checks run on every inbox fetch. Eliminating redundant full-queue scans and discarded aggregations cuts recurring background storage work by more than 5x.

**Independent Test**: Populate a pending queue with 400+ items (testing empty, all-fresh in-flight, and mixed failed states across multiple failure reasons). Call the lightweight health endpoint, the full queue viewer endpoint, and the inbox failed-depth check. Verify identical counts, oldest age, chronological ordering, and failure-reason breakdowns with single-pass execution.

**Acceptance Scenarios**:

1. **Given** a pending queue containing 400+ items across multiple failure reasons, **When** the progress bar polls lightweight queue health, **Then** the server returns exact depth and oldest pending age in a single read pass without grouping or discarding failure reasons.
2. **Given** a pending queue containing 400+ freshly queued items with zero failed attempts and no recorded errors, **When** the inbox loads and checks failed pending depth, **Then** the check reports zero waiting failures without scanning the healthy in-flight rows.
3. **Given** a pending queue with 400+ items, **When** the developer opens the queue inspector or a sync builds its health summary, **Then** the chronological item list returns in oldest-first order without full-queue sorting overhead and the failure-reason summary computes depth, oldest age, and reason counts in one pass.
4. **Given** an empty pending queue, **When** lightweight health, full health, or failed depth runs, **Then** all three return zero depth, zero age, and empty breakdowns accurately.

---

### User Story 4 - Snapshot-Consistent, Faster Filtered Inbox and Quiet-Digest Reads (Priority: P2)

In everyday sessions, most inbox loads filter to one or more repositories (often cleared or quiet weekly repositories with zero main-flow rows), use age filters (such as last 7 days), or include dozens of quiet weekly digest repositories. Every inbox page load reads repository metadata, sidebar counts, quiet-digest order, and visible rows from one consistent point-in-time snapshot. When sidebar counts show zero matching main-flow items, the main-flow row lookup is skipped entirely. Quiet-digest ordering finds each quiet repository's newest item directly when no type filter is active, open-inbox row loading reuses already-loaded repository quiet state instead of re-checking placement per row, and age-filtered sidebar counting stays fast without hurting multi-repository selections.

**Why this priority**: Real logs show 70% of inbox requests are repo-filtered (including 20% multi-repo selections of up to 7 repositories) and local databases show up to 70% of open items sitting in quiet digest repositories. Making these exact paths fast and snapshot-consistent improves the most common interactive views.

**Independent Test**: Load the inbox against realistic skewed datasets (90% completed history, 70% quiet open items across 15+ weekly repositories, empty and non-empty single-repo and 7-repo filters, and 7-day age filters), including during a concurrent sync commit. Verify that sidebar counts and page rows always agree, zero-match views skip main-flow retrieval, quiet-digest ordering matches exact newest-item order, and age-filtered plus 7-repo views remain fast.

**Acceptance Scenarios**:

1. **Given** a sync commits new or completed notifications concurrently while the inbox is loading, **When** the inbox page response is assembled, **Then** sidebar counts, total matching count, quiet-digest counts, and main-flow rows all reflect the same consistent point-in-time snapshot.
2. **Given** a repository or multi-repository filter whose matching main-flow count is zero (all completed or all in quiet digests), **When** the inbox loads, **Then** it returns an empty main-flow list alongside accurate sidebar and quiet-digest counts without running the main-flow row retrieval step.
3. **Given** 15+ quiet weekly repositories holding hundreds of open notifications and no active type filter, **When** the inbox orders collapsed quiet digest groups by newest matching notification, **Then** ordering resolves directly from each quiet repository's newest item rather than scanning every quiet notification, producing the exact same order and tie-breaking as before.
4. **Given** an open-inbox load where most open rows belong to quiet weekly or snoozed repositories, **When** the main-flow page is retrieved, **Then** quiet repositories are excluded using the already-loaded repository state instead of re-evaluating repository placement per row, while preserving identical placement for completed views and notifications without matching repository metadata.
5. **Given** a 25,000-notification skewed history (90% completed) and an active 7-day age filter, **When** sidebar counts are calculated, **Then** counting completes in a single pass over summary metadata without falling back to full-record lookups and temporary sorting, and 7-repository multi-select inbox reads suffer no latency regression.

---

### User Story 5 - Lean Sync Bookkeeping, Range-Bounded Contributions, and Storage Hygiene (Priority: P2)

During background syncs, retry sweeps, and contribution heatmap loads, the application avoids pulling whole histories into application memory, issuing repetitive single-key bookkeeping queries, or maintaining unused lookup structures. Sync metadata reads and writes execute in batches, prefix lookups for pending retries and thread checks scan only matching keys, sync maintenance routines filter and deduplicate directly in storage and chunk large updates atomically, multi-day contribution lookups read only the requested date window, and obsolete unused lookup structures are removed cleanly on upgrade.

**Why this priority**: Sync and contributions are recurring background and header operations whose cost grows linearly with history unless bounded to the active working set. Removing unused structures and full-history scans keeps write throughput high and storage lean over years of use.

**Independent Test**: Populate a 25,000-notification history, multiple years of daily contribution records, empty repositories, seed records, pending subject retries, and queued read/done write-backs. Run full sync, incremental sync, retry sweeps, and 180-day contribution reads. Verify identical functional results, bounded range reads for contributions and prefix retries, batched sync bookkeeping, chunked atomic updates, and clean removal of obsolete structures on upgrade.

**Acceptance Scenarios**:

1. **Given** an existing local database created by an earlier release, **When** the application opens it, **Then** obsolete unused lookup structures are removed and new pending-queue lookup structures are added automatically and idempotently with zero loss of notifications, repository settings, mutes, or queued write-backs.
2. **Given** a sync cycle reading and updating sync status keys, **When** status is checked or updated, **Then** multiple status keys are read in one lookup and updated together in one atomic commit rather than individual per-key queries and commits.
3. **Given** stored sync metadata containing status keys alongside pending subject retries and thread checks, **When** retry or thread-check sweeps run, **Then** lookups read only the matching key prefix range, batch candidate notification lookups instead of querying one record at a time, and commit stale cleanups in batches.
4. **Given** a 25,000-notification history during full or incremental sync maintenance (pruning empty repositories, removing seed records on first live sync, backfilling missing digest due dates, checking unreachable repositories, marking disappeared threads done, and reapplying pending local reads), **When** each routine runs, **Then** filtering and deduplication occur directly in storage without loading full notification or queue collections into application memory, and multi-record updates commit in bounded atomic chunks.
5. **Given** multiple years of cached daily contribution records, **When** the user opens the 180-day contribution heatmap, **Then** only records within the requested 180-day date range are read from storage.

---

### Edge Cases

- **Rate limit mid-batch during background delivery**: When a 500-item background bulk push succeeds for 10 items and then receives a rate-limit response on item 11, the 10 completed items are removed, item 11 records its failure, and the remaining 489 items remain queued with unchanged attempt counts and zero extra remote requests.
- **Undo ("Mark unread") racing with batched background delivery**: If a user marks a notification done and immediately marks it unread before background delivery commits its batch, the withdrawn intent is skipped if not yet sent and never resurrects or overwrites the newer local unread state upon commit.
- **Concurrent sync during multi-step inbox read**: If a background sync commits new or completed rows while an inbox page request is executing, the response still delivers matching sidebar counts, total count, quiet-digest counts, and page rows from one consistent snapshot.
- **Zero-match filtered views and quiet-only repositories**: Filtering to cleared repositories or quiet-only digest repositories returns zero main-flow rows and accurate quiet-digest counts while skipping main-flow row retrieval.
- **Type-filtered quiet digest ordering**: Combining quiet weekly repositories with a type filter (such as pull requests, merged, or closed) falls back cleanly to type-aware quiet ordering so digest group order reflects only items matching the active type filter.
- **Missing repository metadata on legacy or synthetic notifications**: Notifications whose repository record is absent continue appearing in the main flow with graceful fallback labels rather than disappearing or triggering storage constraint errors.
- **Large bulk update batches during sync reconciliation**: Marking more than 1,000 disappeared threads done or reapplying more than 1,000 queued read intents splits updates into bounded chunks inside a single atomic commit so single-batch size limits are never exceeded.
- **Empty and fresh-only pending queues**: Lightweight health polling, full health snapshots, and failed-depth checks all behave accurately when the queue has 0 items or when all queued items are freshly scheduled with 0 failures.
- **Idempotent repeated startup on existing and fresh databases**: Opening the same database repeatedly across restarts or upgrades performs automatic storage updates safely without duplicating data or failing when structures already exist or were already dropped.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Background triage delivery MUST stop claiming additional queued items once GitHub signals rate limiting, leaving unclaimed items intact with unmodified attempt counts for the next retry cycle.
- **FR-002**: Background triage delivery MUST commit local queue removals and failure increments in atomic batches rather than one separate durable commit per notification, while re-checking withdrawn intents before remote dispatch and ensuring stale completions never remove newly replaced queue items.
- **FR-003**: Local storage MUST automatically checkpoint and compact its write journal at a tighter bounded threshold so routine bulk triage and sync bursts do not leave multi-megabyte uncompacted journals on disk, while keeping concurrent reads non-blocking and keeping temporary sorting or grouping workspace in memory.
- **FR-004**: Repository-wide and multi-repository bulk actions ("Mark all as read" and "Mark all as done") MUST apply active state, type, and age filter scopes directly during candidate selection in storage rather than loading unscoped or historical completed notifications into memory to filter afterward.
- **FR-005**: Scoped repository bulk actions MUST maintain exact behavioral parity with inbox sidebar counts across every combination of repository, state, type, and age filters, including matching quiet digest items and unscoped whole-repository calls.
- **FR-006**: Lightweight queue-health polling MUST compute only total queue depth and oldest pending item age in a single read pass without computing or discarding per-reason failure breakdowns.
- **FR-007**: Full queue-health reporting MUST compute total depth, oldest item age, and per-reason failure breakdowns in a single read pass rather than scanning the pending queue multiple times.
- **FR-008**: Ordered pending-queue listing and oldest-item lookup MUST be backed by chronological lookup structures to avoid full-queue sorting overhead, and failed-write-back depth checks on inbox reads MUST isolate failed entries so healthy in-flight queues avoid full-queue scans.
- **FR-009**: Every inbox page load MUST execute repository lookup, sidebar count aggregation, quiet-digest ordering, and main-flow row retrieval inside one consistent point-in-time read snapshot.
- **FR-010**: When sidebar count aggregation establishes that zero notifications match the active main-flow filters, the inbox load MUST skip main-flow row retrieval and return an empty page directly.
- **FR-011**: Quiet-digest group ordering MUST locate each quiet repository's newest matching open notification via per-repository newest-item lookup when no type filter is active, and fall back to type-aware calculation when type filters are active, preserving exact timestamp and identifier tie-breaking.
- **FR-012**: Open-inbox page retrieval MUST reuse already-loaded repository placement state to exclude quiet repositories directly instead of re-evaluating repository placement per row, while preserving existing placement rules for completed views, every-state views, and notifications without matching repository metadata.
- **FR-013**: Age-filtered sidebar count queries MUST complete in a single pass over summary count metadata without falling back to full-record lookups and temporary sorting, and lookup selection MUST NOT introduce regressions on sparse multi-repository inbox views under done-heavy skew (85% to 90%+ completed records).
- **FR-014**: Obsolete unused lookup structures (specifically the unused repository-rhythm lookup structure) MUST be removed cleanly when opening an existing database and omitted from new databases.
- **FR-015**: Multi-key sync status reads MUST fetch requested keys in one lookup rather than per-key lookups, and multi-key sync status updates during sync completion MUST commit together in one atomic batch.
- **FR-016**: Prefix-scoped sync metadata reads (pending subject retries and pending thread checks) MUST use ordered prefix-range lookups rather than full scans, and pending subject retry reconciliation MUST batch candidate notification lookups and stale cleanup writes instead of per-record loops.
- **FR-017**: Sync maintenance operations (empty-repository pruning, first-sync seed cleanup, missing due-date backfill, unreachable-repository discovery, remote-done reconciliation, and pending-read reapplication) MUST perform filtering and deduplication directly in storage rather than loading full notification or queue collections into application memory, and MUST commit multi-record updates in bounded atomic chunks.
- **FR-018**: Multi-day contribution lookups MUST bound storage reads to the requested start and end date window rather than loading all historical contribution days.
- **FR-019**: All storage structure additions, removals, and runtime tuning MUST upgrade existing local databases automatically, idempotently, and without data loss.

### Key Entities

- **Notification**: A locally stored GitHub notification thread linked to a repository, holding read/done/local-unread status, type/state/merged metadata, reason, timestamp, and source link. Over time, completed notifications form the vast majority of stored records.
- **Repository**: A tracked GitHub repository carrying ownership, digest rhythm, next due date, optional snooze expiration, pin status, and reachability state, which together determine whether open notifications appear in the main flow or a quiet digest.
- **Pending Write-Back**: A durable local queue entry representing an unconfirmed remote triage action (done, read, or unsubscribe) with a unique non-reusable identifier, creation timestamp, attempt counter, and optional last failure reason.
- **Sync Metadata Entry**: A key-value record storing sync watermarks (last sync time, poll interval, modification marker, viewer login, pruning flag) as well as prefix-keyed retry records for deferred subject lookups and thread checks.
- **Contribution Day**: A cached daily GitHub contribution count keyed by calendar date (`YYYY-MM-DD`) and fetch timestamp, queried either for a single day or a bounded recent date window.

## Success Criteria *(mandatory)*

### Measurable Outcomes

All scaling and latency criteria below are evaluated offline against deterministic synthetic datasets modeling real observed production skew (85% to 90% completed notifications, 50%+ completed-but-unread notifications, 15 to 45 quiet weekly repositories, and 400+ pending queue entries) at both realistic (3,000 notifications) and large (25,000 notifications) history sizes:

- **SC-001 (Bounded Journal Footprint)**: Processing a 400-item background triage batch produces under 100 KB of write-journal growth (down from over 1,600 KB) and routine triage plus sync activity keeps total on-disk storage footprint within 1.25x of compacted database size (down from 2.3x to 7.1x observed on local workspaces).
- **SC-002 (Rate-Limit Cutoff in Background Delivery)**: When GitHub returns a rate-limit error during a 400-item background delivery batch, workers halt further claims immediately so zero subsequent unclaimed items send remote calls or increment failure attempts.
- **SC-003 (Fast Scoped Bulk Resolution)**: On a 25,000-notification history (90% completed), resolving actionable items for a 5-repository scoped "Mark all as read" request completes in under 1 ms (at least 20x faster than unscoped post-filtering) and inspects zero out-of-scope completed records.
- **SC-004 (Single-Pass Queue Polling and Lookup)**: With 400+ pending queue entries, lightweight queue-health polling executes a single read pass in under 0.5 ms (at least 4x faster than three-pass health reads), ordered queue listing returns up to 500 items without full-queue sorting overhead, and inbox failed-depth checks on a healthy in-flight queue complete in under 0.1 ms.
- **SC-005 (Consistent and Fast Inbox & Quiet-Digest Reads)**: On a 25,000-notification history with 45 quiet weekly repositories, empty-match repository filters execute zero main-flow item queries, type-unfiltered quiet-digest ordering completes in under 0.5 ms (at least 5x faster than full quiet-row scans), open-inbox page retrieval with 70% quiet open items runs at least 20% faster, and concurrent sync commits never produce mismatched sidebar counts and page rows within one response.
- **SC-006 (Fast Age-Filtered Counts Without Multi-Repo Regression)**: On a 25,000-notification skewed history, 7-day age-filtered sidebar counting completes in under 1 ms (at least 2x faster than before) while 7-repository multi-select inbox reads maintain equal or better latency compared to baseline.
- **SC-007 (Bounded Sync Maintenance and Contributions Scaling)**: On a 25,000-notification history and multi-year contribution archive, empty-repository pruning completes at least 10x faster without loading notification lists into application memory, first-sync seed cleanup finishes in under 1 ms, 180-day contribution reads touch only records inside the 180-day window, and sync status reads and writes execute in batched single-round-trip operations.
- **SC-008 (Clean Upgrades and Preserved Write Throughput)**: Existing databases upgrade cleanly on open with zero data loss and unused structures removed, and 10,000-row sync insert and update benchmark speeds remain equal to or faster than the existing baseline.
- **SC-009 (Zero Functional or Coverage Regression)**: Every existing triage, filter-persistence, multi-select, queue, sync, and contributions user journey continues passing across the automated verification suite with zero regressions and no coverage drop.

## Assumptions

- **Existing notification retention model remains unchanged**: Completed notifications stay stored locally so the "Done" and "All" views continue working as designed; archiving or purging old completed notifications is out of scope for this feature.
- **No redundant open-only notification lookup structures**: Because existing notification summary structures already partition by completion state first, adding duplicate open-only notification structures alongside them adds write overhead without measurable read gains and is intentionally excluded.
- **Non-reusable queue identifiers remain mandatory**: Pending write-back entries continue using strictly monotonic non-reusable identifiers so an in-flight background worker cannot accidentally remove a newly queued replacement intent for the same thread.
- **No blind uniform-distribution statistics**: Global statistics that assume an even 50/50 split between open and completed notifications (without skewed-value histograms) are not enabled unconditionally because they can regress sparse multi-repository inbox reads on 90%-completed histories.
- **Graceful handling of notifications without repository metadata**: Existing fallback behavior for notifications whose repository record is missing is preserved rather than adding strict referential rejection that could break existing fixtures or legacy data.
- **Single-user local architecture preserved**: All optimizations stay within the existing local-first single-process storage model, require no new external services or configuration files, and remain verifiable entirely offline via deterministic synthetic datasets and the local GitHub stand-in.
