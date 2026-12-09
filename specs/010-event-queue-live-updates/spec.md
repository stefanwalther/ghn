# Feature Specification: Live Updates for the Event Queue Viewer

**Feature Branch**: `t3/evaluate-recalled-issue`

**Created**: 2026-12-08

**Status**: Draft

**Input**: User description: "The event queue viewer behind the feature flag needs to update live while the page is open. Right now I have to refresh manually to see new events, which makes it pretty boring and not very useful. Optimize it for the scenario where I sit on that page and watch the queue. Use Server-Sent Events for the live updates, since the client never sends data back. Fall back to short polling if the connection drops." (Recall 9602)

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Watch queue activity update live without refreshing (Priority: P1)

A user who enabled the experimental Event queue feature opens the Event queue page to watch pending notification writebacks as they are queued, retried, updated with failure reasons, withdrawn by marking items unread, or drained to completion. While sitting on the page, the summary cards (Pending, Oldest wait, Failure mix), the pending writebacks table, and the last-updated timestamp update automatically as changes occur, without clicking Refresh or reloading the page. During rapid bursts of activity, updates remain smooth and readable without freezing the page, and while the queue is unchanged, the page stays calm with no flicker or redundant refreshes.

**Why this priority**: Sitting on the Event queue page to observe queue activity in real time is the core value of this feature. Without live updates, the page freezes at its initial snapshot and forces repeated manual refreshes.

**Independent Test**: Enable the Event queue feature in Settings, open the Event queue page, then trigger queue changes from another window or background activity (enqueue new writebacks, record a retry failure, withdraw a queued item by marking it unread, and drain queued items to empty). Confirm the Pending count, Oldest wait, Failure mix, table rows, and last-updated timestamp reflect each committed change automatically within 1 second without clicking Refresh, and settle to the empty state once all items finish.

**Acceptance Scenarios**:

1. **Given** the Event queue feature is enabled and the Event queue page is open on an empty queue, **When** new writebacks are queued by triage actions, **Then** the Pending count, Oldest wait, and pending writeback rows appear automatically without manual refresh.
2. **Given** the Event queue page is open while queued writebacks are draining in the background, **When** individual items succeed or record retry errors, **Then** completed rows disappear, failed rows show updated attempt counts and error reasons, and the Failure mix updates live until the queue settles.
3. **Given** the Event queue page is open with pending rows, **When** a user withdraws a queued action (for example by marking a thread unread) or a sync finishes draining pending items, **Then** the affected rows disappear from the viewer automatically.
4. **Given** the Event queue page is open during a large burst of hundreds of queued or draining items, **When** changes occur rapidly, **Then** the viewer groups rapid changes into smooth visual updates without freezing controls and always settles on the final queue state once activity stops.
5. **Given** the Event queue page is open and no queue activity is occurring, **When** the user leaves the page idle, **Then** the viewer stays calm with no visual flicker and no unnecessary repeated full-state reloads.

---

### User Story 2 - Keep updating seamlessly when the live connection drops (Priority: P2)

While watching the Event queue page, the live push connection may drop due to an app restart, temporary connectivity interruption, or proxy timeout. Instead of silently freezing on stale data, the page switches automatically to periodic short polling so queue changes keep appearing, displays a quiet status indicator showing whether updates are live or running in polling fallback mode, and restores live push updates automatically once the live connection recovers. The manual Refresh button remains available at all times for an immediate on-demand check.

**Why this priority**: A live monitoring page that goes silently stale after a dropped connection recreates the manual-refresh problem it exists to solve. Automatic fallback and self-recovery keep the viewer reliable across transient disruptions.

**Independent Test**: Open the Event queue page with the Event queue feature enabled, interrupt the live push connection while queue state continues to change, confirm the header indicator reflects fallback polling and queue changes still appear automatically within a few seconds, then restore the live connection and confirm the viewer returns to live push updates and stops periodic polling.

**Acceptance Scenarios**:

1. **Given** the Event queue page is receiving live push updates, **When** the live connection drops or fails to open, **Then** the viewer automatically starts periodic short polling so ongoing queue changes still appear without user intervention.
2. **Given** the Event queue page is operating in short-polling fallback mode, **When** the live push connection becomes available again, **Then** the viewer automatically restores live push updates and stops periodic polling.
3. **Given** the Event queue page is open in either live push mode or polling fallback mode, **When** the user checks the page header, **Then** a subtle, non-intrusive status indicator distinguishes live updates from fallback polling without obscuring the queue data.
4. **Given** the Event queue page is open in any connection state, **When** the user clicks the manual Refresh button, **Then** the page fetches a fresh queue snapshot immediately.

---

### User Story 3 - Stay dormant when disabled or away from the page (Priority: P2)

Users who have not enabled the experimental Event queue flag, or who have enabled it while working on other pages (Inbox, Repositories, Rate limits, Help, or Settings), incur zero background live connections or polling requests from the Event queue viewer. Leaving the Event queue page, hiding the tab, or turning off the feature flag terminates the live connection cleanly so resources are never leaked or wasted.

**Why this priority**: The Event queue viewer is an opt-in diagnostic tool. Scoping live connections strictly to an active, visible, enabled Event queue page protects everyday triage responsiveness and avoids unnecessary open connections.

**Independent Test**: With the Event queue flag disabled, visit the Event queue page and other pages and verify zero live connections or queue polling requests occur. Then enable the flag, open the Event queue page, navigate to another page (and separately disable the flag from another tab), and verify the live connection closes immediately with no further queue traffic.

**Acceptance Scenarios**:

1. **Given** the Event queue feature flag is turned off, **When** the user opens the Event queue page or any other page in the application, **Then** no live update connection opens and no background queue polling runs.
2. **Given** the Event queue feature flag is turned on and the Event queue page is actively updating, **When** the user navigates to another page or closes the browser tab, **Then** the live update connection and any fallback polling terminate immediately.
3. **Given** the Event queue page is open and live, **When** the user disables the Event queue feature flag in Settings (for example in another tab), **Then** the page returns to the experimental-feature notice and closes the live connection immediately.
4. **Given** the Event queue page is open in a browser tab, **When** the user switches to another tab (hiding the viewer) and later returns, **Then** the hidden tab suspends its live connection while away and immediately reconnects with fresh queue state upon becoming visible again.

---

### Edge Cases

- What happens when the local application restarts while the Event queue page is open? The live connection drops, short-polling fallback runs while live reconnection retries, and once the application is reachable again, the viewer loads the latest state and returns automatically to live push updates.
- What happens when the initial load fails before any queue data arrives? The existing error state and Retry button remain visible and usable; once a retry or reconnected live stream delivers valid data, the error clears and normal live updates resume.
- What happens when more than 500 writebacks are queued at once? The viewer keeps the existing 500-row oldest-first display cap while reporting the complete Pending count, Oldest wait, and Failure mix in the summary cards; as older rows drain, newly exposed pending rows shift smoothly into view.
- What happens when multiple changes affect the same thread in rapid succession (such as queuing an action and immediately marking the thread unread, or failing once and then succeeding)? Coalesced updates always converge to the latest committed state, and withdrawn or completed rows never reappear.
- What happens when the Event queue page is open in multiple visible windows or tabs at the same time (for example, watching the queue on a second monitor while triaging in the Inbox)? Each visible Event queue view receives live updates independently while open.
- What happens when the live push channel is unsupported or blocked by an intermediary environment? The viewer falls back cleanly to periodic short polling without crashing or showing a blocking alert, and manual Refresh continues to work.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: When the experimental Event queue feature flag is enabled and the Event queue page is open and visible, the system MUST deliver queue updates automatically from the application to the viewer over a one-way live push channel without requiring manual refresh.
- **FR-002**: The live viewer MUST reflect every committed queue state change automatically, including newly queued writebacks, incremented retry attempt counts, updated last-error reasons, entries withdrawn when items are marked unread, and entries removed when background or sync drains succeed or drop permanently gone threads.
- **FR-003**: Each live or polled update MUST keep all visible parts of the Event queue page synchronized together: the Pending count, Oldest wait, Failure mix breakdown, pending writebacks table (oldest first, up to the 500-row display cap), and last-updated timestamp.
- **FR-004**: During rapid bursts of queue changes, the system MUST group rapid updates so the viewer updates smoothly without stalling page interactions and MUST always deliver the final settled queue state after activity ends.
- **FR-005**: While no queue changes occur, the system MUST NOT push redundant full-snapshot updates or trigger periodic visual flicker on the Event queue page.
- **FR-006**: When the live push connection drops, fails to establish, or is unavailable, the viewer MUST automatically fall back to periodic short polling at an adaptive cadence (faster while rows are pending, slower while the queue is empty) so queue updates continue arriving without manual refresh.
- **FR-007**: While in short-polling fallback mode, the viewer MUST automatically re-establish the live push connection when available and MUST stop periodic polling once live push updates resume.
- **FR-008**: The Event queue page MUST show a subtle, non-intrusive connection status indicator in its header distinguishing live updates from fallback polling, while keeping the existing manual Refresh button functional at all times.
- **FR-009**: All live update connections and fallback polling MUST remain strictly gated behind the Event queue feature flag and scoped solely to an open Event queue page; navigating away, closing the page, or disabling the flag MUST stop active live updates and fallback polling immediately.
- **FR-010**: When the Event queue browser tab becomes hidden, the viewer MUST suspend its live connection and any fallback polling, and MUST immediately reconnect and display fresh queue state when the tab becomes visible again.
- **FR-011**: The Event queue page MUST preserve its existing loading state, feature-disabled notice, empty-queue state, and error-with-Retry behavior, and MUST stay strictly read-only with no write commands sent back over the live update channel.

### Key Entities

- **Queue Snapshot**: A point-in-time read-only representation of the event queue delivered on initial load and on every live or polled refresh. Includes the ordered list of pending writebacks (oldest first, capped at 500 rows), aggregate health metrics (total pending count, age of the oldest waiting item, and counts grouped by last failure reason), and the capture timestamp.
- **Pending Writeback Entry**: A deferred remote triage action waiting to settle against GitHub. Attributes include its unique identifier, target thread identifier, action type (done, read, or unsubscribe), retry attempt count, latest error reason if any, and queued timestamp.
- **Live Connection Status**: The viewer's current synchronization mode on the Event queue page (live push active, polling fallback active, or unavailable/error), which drives the subtle header status indicator and automatic fallback transitions.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: When a user sits on the enabled Event queue page and any queue change commits (enqueue, retry update, unread withdrawal, or drain), the displayed counts and rows reflect the change automatically within 1 second in 100% of healthy live-connection scenarios, with 0 manual refreshes required.
- **SC-002**: During a burst drain of 500 queued items, page controls remain responsive throughout the drain and the viewer settles on the empty queue state within 1 second after the final item completes.
- **SC-003**: When the live push connection is interrupted while queue changes occur, the viewer transitions to automatic short polling and displays new changes within 5 seconds, and resumes live push updates within 10 seconds once connectivity returns, with 0 manual page reloads.
- **SC-004**: When the Event queue page remains open with an unchanged queue for 60 continuous seconds, 0 redundant full-snapshot refreshes occur and no periodic visual flicker appears.
- **SC-005**: When the Event queue feature flag is off, or when the user is on any page other than the Event queue page, 0 live update connections and 0 viewer polling requests are active.

## Assumptions

- **Single local application instance**: The application runs locally for a single user, and all normal queue mutations happen through that running application instance (bulk triage, unread withdrawal, background drain, and sync). External direct edits to local storage outside the application are outside the live-push guarantee and appear on the next refresh, reconnect, or fallback poll.
- **One-way update flow**: Because the Event queue viewer only displays state and never sends mutations back over the live channel, one-way server-to-viewer push updates with short-polling fallback cover the entire use case; two-way real-time channels are out of scope.
- **Viewer-only scope**: The separate experimental top progress bar (Event queue progressbar) keeps its existing lightweight health-check behavior and is out of scope for this feature, avoiding persistent live connections across non-viewer pages.
- **Read-only diagnostic viewer**: Interactive queue management actions (per-row retry, cancel, pause, or bulk clear) are out of scope; the manual Refresh button remains the only action in the Event queue header.
- **Existing sync drain batching**: Background triage drains process items incrementally and stream progress as items finish, whereas full sync drains currently commit their batch of outcomes together and will update the live viewer as soon as that batch commits; changing how sync drains batch their work is out of scope.
- **Fallback polling cadence defaults**: Reasonable defaults for short-polling fallback are roughly every 2 seconds while pending items exist and roughly every 10 to 15 seconds while the queue is empty, matching the responsiveness expectations of the existing progress bar without busy-looping when idle.
- **Hidden-tab suspension default**: Pausing the live connection while the browser tab is hidden (while keeping visible side-by-side windows live) and refreshing immediately upon returning to the tab avoids idle connection buildup without hurting the side-by-side monitoring workflow.
