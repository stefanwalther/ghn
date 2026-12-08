# Quickstart Validation Guide: UI Responsiveness and End-to-End Performance

**Feature**: [spec.md](spec.md) | **Plan**: [plan.md](plan.md) | **Date**: 2026-12-06

This guide lists the runnable validation scenarios that verify every functional requirement and measurable performance budget (`SC-001` through `SC-010`) completely offline against synthetic databases and the local GitHub stand-in.

---

## Prerequisites

- Bun (`bun --version`) and dependencies installed (`make install`)
- Playwright Chromium installed (`bun x playwright install chromium`) for E2E and browser profiling checks
- No real GitHub credentials required; all verification runs with `GHN_TOKEN` pointed at the local stand-in and synthetic databases under `os.tmpdir()`

---

## 1. Fast Verification Gates (Run Before Every PR)

Run all five mandatory merge gates plus the merge-base coverage ratchet:

```bash
make check
make coverage-check
```

Expected outcome:
- `typecheck`, `lint`, `test:unit`, `test:integration`, `test:component`, `test-help`, and `test-build-version` all exit `0`.
- `coverage-check` reports zero coverage drop against merge base.
- Zero outbound calls outside loopback (`tests/integration/no-network.test.ts` passes).

---

## 2. Production Build and End-to-End Regression Suite

```bash
make build
make test-e2e
```

Expected outcome:
- Production `.next/` bundle compiles cleanly with dynamic chunks emitted for `UpdatePopover`, `ItemDrawer`, `CommandPalette` dialog, and `ShortcutsHelp` (from PR 2 onward).
- Every Playwright E2E spec passes (`inbox`, `triage`, `inbox-filter-persistence`, `repo-multi-select`, `palette-scopes`, `release-preview`, `theme`, `views`), verifying zero functional regression (`SC-010`).

---

## 3. Launcher Mode Verification (PR 1+)

Verify that the default launcher starts production mode while `--dev` remains opt-in:

```bash
scripts/ensure-web.sh --help
scripts/ensure-web.sh --no-open --port 21195
```

Check the launcher output and state file:
- Default invocation (and `make web-open` / `scripts/open-ghn-web.sh`) runs `next start` in production mode (`MODE=prod`).
- Passing `--dev` switches cleanly to `next dev` (`MODE=dev`), stopping and replacing a running prod server on that workspace port (see [contracts/thread-and-launcher.md](contracts/thread-and-launcher.md)).
- Stop the temporary test server after verification when using a dedicated test port.

---

## 4. Offline SQLite & API Benchmark (PR 1 baseline -> PR 4 verified)

Runs against ephemeral synthetic databases in `os.tmpdir()` at 500, 2,500, and 10,000 notifications across 200 repositories:

```bash
bun run perf:db
```

Expected outcomes after PR 4 (see [data-model.md](data-model.md) and [contracts/notifications-api.md](contracts/notifications-api.md)):
- `upsertThreads` transactional commit for 2,500 rows < 25 ms and for 10,000 rows < 100 ms (`SC-008`).
- Concurrent sync write + interactive `GET /api/notifications` + `POST /api/notifications/bulk` produces **0** `SQLITE_BUSY` / database-locked errors (`SC-008`).
- `GET /api/notifications` at 10,000 rows returns page 1 (`limit=200`) in < 5 ms DB CPU with JSON payload < 150 KB (~55 KB typical) and exact full-backlog sidebar facets (`SC-009`).
- Duplicate `muted_subjects` inserts collapse cleanly via `muted_subjects_repo_subject_uniq`.

---

## 5. Offline Browser UI Profiler (Per-PR Verification, PR 1 -> PR 4)

Runs Playwright + Chrome DevTools Protocol against a built production server backed by a synthetic isolated SQLite database and the local GitHub stand-in:

```bash
make build
bun run perf:ui --scale medium
bun run perf:ui --scale large
```

Optional high-scale pagination and memory stress run (PR 4):

```bash
bun run perf:ui --scale xlarge
```

Where scales are:
- `medium`: 400 notifications (340 visible main-flow) across 60 repositories
- `large`: 2,000 notifications (1,700 visible main-flow) across 200 repositories
- `xlarge`: 10,000 notifications across 200 repositories

### Pass Criteria (`large` scale, standard production build)

| Check | Spec Criterion | Pass Threshold |
| --- | --- | --- |
| 5.2 s idle on `/` | `SC-001` | 0 Long Tasks (>50 ms); total idle TaskDuration < 50 ms |
| 10 s idle with the drawer open on a PR showing a markdown body and a comment | `SC-001` | 0 Long Tasks; total TaskDuration < 100 ms |
| 20x paced `j` / `k` & `x` toggle | `SC-002` | p95 < 32 ms |
| Sidebar filter click & "Show all repositories" | `SC-003` | < 100 ms; 0 `<LoadingInbox />` skeleton mounts |
| `Shift` held while the pointer sweeps the on-screen repository rows | `SC-003` | Every row entered shows its range preview; p95 pointer event to painted preview < 32 ms; 0 Long Tasks |
| Single & 10-item `d` mark done + multi-repo bulk done (with 300 ms stand-in latency) | `SC-004` | UI feedback < 50 ms; local settle < 100 ms; follow-up keystrokes unblocked |
| Cold `/` load & `/settings` -> `/` -> `/repos` -> `/rate-limits` transitions | `SC-005` | Cold load < 500 ms; route transitions < 150 ms |
| DOM node count & 200-action triage heap trace | `SC-006` | < 4,000 DOM elements; 1 `TooltipProvider`; 0 GC pauses > 100 ms |
| Drawer open (uncached PR) + `j`/`k` step to prefetched/cached item + timeout fault | `SC-007` | <= 2 serial GitHub stages uncached; < 50 ms on cache/prefetch hit; clean fallback on stalled stand-in |
| Initial `/` payload @ `xlarge` (10,000 rows) + scroll/keyboard page 2 load | `SC-009` | Page 1 JSON < 150 KB; accurate total counts; seamless page 2 append |

---

## 6. Manual Smoke Verification Checklist

After PR 4 lands, run a short interactive check against a seeded local server (`make start`):

Each item also has an automated check, so the list stays a quick confirmation by eye rather than the only evidence:

| Item | Automated check |
| --- | --- |
| 1. Idle drawer | `perf:ui`, "10 s idle, drawer open on a PR" |
| 2. `Shift` sweep | `perf:ui`, "Shift sweep, row preview shown" |
| 3. Row menus | `tests/e2e/row-menus.spec.ts` |
| 4. Multi-repo done and snooze | `tests/e2e/repo-multi-select.spec.ts` |
| 5. Refused write withdrawn | `tests/e2e/triage.spec.ts`, "a refused d waits in the banner" |

1. Leave `/` idle for 10 seconds with the preview drawer open on a PR containing markdown and comments; confirm DevTools Performance trace shows zero 1 Hz scripting spikes.
2. Hold `Shift` and sweep across the sidebar repository list; confirm range preview highlights track the pointer smoothly.
3. Press `m` and right-click on multiple notification rows and repository rows; confirm menus position correctly, navigate with `j`/`k`/Arrows, close on `Escape`, and return keyboard focus cleanly.
4. Select 2+ repositories in the sidebar and run Mark all as done / Snooze; confirm the >25 confirmation dialog triggers when applicable, UI updates immediately, and zero skeleton flash occurs.
5. Disconnect/stop the stand-in, press `d` on a row, confirm the row disappears immediately and the persistent `"1 change waiting for GitHub"` banner appears; mark it unread from the Done view and confirm the withdrawn queue entry never fires remotely when reconnected (see [contracts/bulk-triage-api.md](contracts/bulk-triage-api.md)).
