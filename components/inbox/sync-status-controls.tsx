"use client";

import * as React from "react";
import { Button } from "@/components/ui/button";
import { HintTooltip } from "@/components/ui/hint-tooltip";
import { SyncSpinner } from "@/components/ui/sync-spinner";
import { formatRelativeTime } from "@/lib/format-relative";
import { pollWindow } from "@/lib/inbox-state";
import {
  effectiveServerNow,
  isSyncStale,
  nextAutoSyncDelayMs,
  shouldTriggerAutoSync,
  useAutoSyncMode,
} from "@/lib/sync-settings";
import { useUIStore } from "@/lib/ui-store";
import { cn } from "@/lib/utils";

/** Cadence while the poll-window countdown is visible. */
const COUNTDOWN_TICK_MS = 1_000;
/** Cadence for "Synced 5 mins ago" once the countdown is gone. */
const RELATIVE_TICK_MS = 30_000;

let syncTimeFormat: Intl.DateTimeFormat | null = null;
function formatSyncTime(ts: number): string {
  syncTimeFormat ??= new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
  return syncTimeFormat.format(ts);
}

/**
 * A clock that only ticks as often as its display needs: once a second
 * while the poll window counts down, every 30 seconds otherwise. It lives
 * in leaf components so a tick never re-renders the inbox rows.
 */
export function usePollClock(lastSyncAt: number | null, pollSecs: number) {
  const [nowMs, setNowMs] = React.useState(() => Date.now());
  // A new sync (or poll interval) moves the window. Re-read the clock right
  // away instead of waiting for the next slow tick to notice.
  const [seen, setSeen] = React.useState({ lastSyncAt, pollSecs });
  if (seen.lastSyncAt !== lastSyncAt || seen.pollSecs !== pollSecs) {
    setSeen({ lastSyncAt, pollSecs });
    setNowMs(Date.now());
  }
  const poll = pollWindow(lastSyncAt, pollSecs, nowMs);

  React.useEffect(() => {
    const cadence = poll.inWindow ? COUNTDOWN_TICK_MS : RELATIVE_TICK_MS;
    const id = window.setInterval(() => setNowMs(Date.now()), cadence);
    const onVisible = () => {
      if (document.visibilityState === "visible") setNowMs(Date.now());
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [poll.inWindow]);

  return { nowMs, inWindow: poll.inWindow, countdownSecs: poll.countdownSecs };
}

/** Tracks whether Shift is held, for the Shift+click full sync. */
function useShiftHeld(): boolean {
  const [held, setHeld] = React.useState(false);
  React.useEffect(() => {
    function onDown(e: KeyboardEvent) {
      if (e.key === "Shift") setHeld(true);
    }
    function onUp(e: KeyboardEvent) {
      if (e.key === "Shift" || !e.shiftKey) setHeld(false);
    }
    function onBlur() {
      setHeld(false);
    }
    window.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);
  return held;
}

export interface SyncStatusControlsProps {
  lastSyncAt: number | null;
  serverNow?: number | null;
  fetchedAt?: number | null;
  connected?: boolean | null;
  pollSecs: number;
  /** A sync request is in flight. */
  syncing: boolean;
  /** The inbox list is refetching. */
  refreshing: boolean;
  onRefresh: (opts?: { full?: boolean; auto?: boolean }) => void;
}

/**
 * The inbox header's unified refresh and sync-age control, plus automatic
 * sync triggers (on open, tab return, and optional visible-tab polling).
 * Owns the clock, the Shift modifier, and auto-sync listeners so none of
 * them re-render the inbox rows.
 */
export function SyncStatusControls({
  lastSyncAt,
  serverNow = null,
  fetchedAt = null,
  connected = null,
  pollSecs,
  syncing,
  refreshing,
  onRefresh,
}: SyncStatusControlsProps) {
  const clock = usePollClock(lastSyncAt, pollSecs);
  const inPollWindow = clock.inWindow && !syncing;
  const shiftHeld = useShiftHeld();
  const { mode: autoSyncMode, mounted: syncSettingsMounted } = useAutoSyncMode();
  const lastSyncCompletedAt = useUIStore((s) => s.lastSyncCompletedAt);
  const lastSyncFailureAt = useUIStore((s) => s.lastSyncFailureAt);

  const autoStateRef = React.useRef({
    mode: autoSyncMode,
    lastSyncAt,
    serverNow,
    fetchedAt,
    pollSecs,
    syncing,
    refreshing,
    connected,
    lastCompletedAt: lastSyncCompletedAt,
    lastFailureAt: lastSyncFailureAt,
    onRefresh,
  });
  autoStateRef.current = {
    mode: autoSyncMode,
    lastSyncAt,
    serverNow,
    fetchedAt,
    pollSecs,
    syncing,
    refreshing,
    connected,
    lastCompletedAt: lastSyncCompletedAt,
    lastFailureAt: lastSyncFailureAt,
    onRefresh,
  };

  const maybeAutoSync = React.useCallback(() => {
    const s = autoStateRef.current;
    const visible = typeof document === "undefined" || document.visibilityState === "visible";
    if (
      shouldTriggerAutoSync({
        mode: s.mode,
        lastSyncAt: s.lastSyncAt,
        serverNow: s.serverNow,
        fetchedAt: s.fetchedAt,
        nowMs: Date.now(),
        pollSecs: s.pollSecs,
        syncing: s.syncing || s.refreshing,
        connected: s.connected,
        visible,
        lastFailureAt: s.lastFailureAt,
        lastCompletedAt: s.lastCompletedAt,
      })
    ) {
      s.onRefresh({ auto: true });
    }
  }, []);

  const timerRef = React.useRef<number | null>(null);

  const clearAutoTimer = React.useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const scheduleAutoTimer = React.useCallback(() => {
    clearAutoTimer();
    const s = autoStateRef.current;
    const visible = typeof document === "undefined" || document.visibilityState === "visible";
    const delayMs = nextAutoSyncDelayMs({
      mode: s.mode,
      lastSyncAt: s.lastSyncAt,
      serverNow: s.serverNow,
      fetchedAt: s.fetchedAt,
      nowMs: Date.now(),
      pollSecs: s.pollSecs,
      syncing: s.syncing || s.refreshing,
      connected: s.connected,
      visible,
      lastFailureAt: s.lastFailureAt,
      lastCompletedAt: s.lastCompletedAt,
    });
    if (delayMs === null || delayMs <= 0) return;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      maybeAutoSync();
    }, delayMs);
  }, [clearAutoTimer, maybeAutoSync]);

  React.useEffect(() => {
    if (!syncSettingsMounted) return;
    maybeAutoSync();
    scheduleAutoTimer();
    return clearAutoTimer;
  }, [
    syncSettingsMounted,
    autoSyncMode,
    lastSyncAt,
    serverNow,
    fetchedAt,
    connected,
    syncing,
    refreshing,
    lastSyncCompletedAt,
    lastSyncFailureAt,
    maybeAutoSync,
    scheduleAutoTimer,
    clearAutoTimer,
  ]);

  React.useEffect(() => {
    if (!syncSettingsMounted || autoSyncMode === "manual") return;
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        maybeAutoSync();
        scheduleAutoTimer();
      } else {
        clearAutoTimer();
      }
    };
    const onFocus = () => {
      maybeAutoSync();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onFocus);
    };
  }, [syncSettingsMounted, autoSyncMode, maybeAutoSync, scheduleAutoTimer, clearAutoTimer]);

  const effectiveNow = effectiveServerNow(serverNow, fetchedAt, clock.nowMs);
  const aged = isSyncStale(lastSyncAt, pollSecs, effectiveNow);
  const tooltipLabel =
    lastSyncAt !== null
      ? `Last synced ${formatSyncTime(lastSyncAt)} · Click to refresh (Shift+click for full sync)`
      : "Refresh from GitHub (Shift+click for full sync)";

  return (
    <HintTooltip label={tooltipLabel}>
      <span className="inline-flex">
        <Button
          variant="ghost"
          size="sm"
          aria-label="Refresh inbox from GitHub"
          onClick={(e) => {
            const full = e.shiftKey || shiftHeld;
            if (inPollWindow && !full) return;
            onRefresh(full ? { full: true } : undefined);
          }}
          disabled={syncing || refreshing || (inPollWindow && !shiftHeld)}
          className={cn(
            "gap-1.5 text-xs font-normal tabular-nums",
            aged && !syncing
              ? "border border-border/80 bg-card/60 text-foreground"
              : "text-muted-foreground"
          )}
        >
          <SyncSpinner spinning={syncing || refreshing} />
          {syncing ? (
            <span>Syncing…</span>
          ) : lastSyncAt !== null ? (
            <span className="inline-flex items-baseline gap-1">
              <span>Synced {formatRelativeTime(lastSyncAt, clock.nowMs)}</span>
              {inPollWindow ? (
                <span aria-hidden="true" className="inline-block min-w-[5ch] text-left">
                  · {clock.countdownSecs}s
                </span>
              ) : null}
            </span>
          ) : (
            <span>Sync</span>
          )}
        </Button>
      </span>
    </HintTooltip>
  );
}

/** "2 mins ago" for the sync banners, on the slow cadence. */
export function SyncedAgo({ lastSyncAt, pollSecs }: { lastSyncAt: number; pollSecs: number }) {
  const clock = usePollClock(lastSyncAt, pollSecs);
  return <>{formatRelativeTime(lastSyncAt, clock.nowMs)}</>;
}

/** A retry button that stays disabled while the poll window is open. */
export function PollWindowRetryButton({
  lastSyncAt,
  pollSecs,
  syncing,
  onRetry,
}: {
  lastSyncAt: number | null;
  pollSecs: number;
  syncing: boolean;
  onRetry: () => void;
}) {
  const clock = usePollClock(lastSyncAt, pollSecs);
  const inPollWindow = clock.inWindow && !syncing;
  return (
    <Button variant="secondary" size="sm" onClick={onRetry} disabled={syncing || inPollWindow}>
      Retry
    </Button>
  );
}
