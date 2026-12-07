"use client";

import * as React from "react";
import { Button } from "@/components/ui/button";
import { HintTooltip } from "@/components/ui/hint-tooltip";
import { SyncSpinner } from "@/components/ui/sync-spinner";
import { formatRelativeTime } from "@/lib/format-relative";
import { pollWindow } from "@/lib/inbox-state";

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
  pollSecs: number;
  stale: boolean;
  /** A sync request is in flight. */
  syncing: boolean;
  /** The inbox list is refetching. */
  refreshing: boolean;
  onRefresh: (opts?: { full?: boolean }) => void;
}

/**
 * The inbox header's refresh button and "Synced 2 mins ago · 42s" label.
 * Owns the clock and the Shift modifier, so neither re-renders the inbox.
 */
export function SyncStatusControls({
  lastSyncAt,
  pollSecs,
  stale,
  syncing,
  refreshing,
  onRefresh,
}: SyncStatusControlsProps) {
  const clock = usePollClock(lastSyncAt, pollSecs);
  const inPollWindow = clock.inWindow && !syncing;
  const shiftHeld = useShiftHeld();
  return (
    <>
      <HintTooltip label="Refresh from GitHub (Shift+click for full sync)">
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
        >
          <SyncSpinner spinning={syncing || refreshing} />
        </Button>
      </HintTooltip>
      {lastSyncAt !== null ? (
        <HintTooltip label={`Last synced ${formatSyncTime(lastSyncAt)} · poll interval ${pollSecs}s`}>
          <span className="inline-flex cursor-help items-baseline gap-1 text-xs tabular-nums text-muted-foreground">
            {stale ? <span>Stale ·</span> : null}
            <span>Synced {formatRelativeTime(lastSyncAt, clock.nowMs)}</span>
            <span aria-hidden="true" className="inline-block min-w-[5ch] text-left">
              {inPollWindow ? `· ${clock.countdownSecs}s` : ""}
            </span>
          </span>
        </HintTooltip>
      ) : null}
    </>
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
