"use client";

import * as React from "react";
import { useEventQueueProgressbarEnabled } from "@/lib/feature-flags";
import { useQueueHealth } from "@/lib/queries";

/** Poll cadence while rows are pending: fast enough to watch a drain. */
export const EVENT_QUEUE_PROGRESSBAR_ACTIVE_POLL_MS = 2_000;

/** Poll cadence while the queue is empty: just checking for new work. */
export const EVENT_QUEUE_PROGRESSBAR_IDLE_POLL_MS = 30_000;

/**
 * Experimental 3px progress bar pinned to the top of the viewport. It
 * only ever reflects the event queue: hidden when the queue is empty,
 * draining from full as the pending rows clear.
 *
 * Depth alone jumps (a triage can enqueue hundreds at once, a sync
 * drains in chunks), so the bar is relative to the episode peak: the
 * backlog starts at 100% and shrinks toward zero as it drains. A new
 * backlog after an empty queue starts a fresh episode. Syncs and page
 * loads never show it.
 *
 * Gated behind the Settings flag so the default path adds no requests:
 * the health poll only runs while the flag is on.
 */
export function EventQueueProgressbar() {
  const { enabled, mounted } = useEventQueueProgressbarEnabled();
  const [depth, setDepth] = React.useState(0);
  const healthQuery = useQueueHealth({
    enabled: mounted && enabled,
    refetchIntervalMs:
      depth > 0
        ? EVENT_QUEUE_PROGRESSBAR_ACTIVE_POLL_MS
        : EVENT_QUEUE_PROGRESSBAR_IDLE_POLL_MS,
  });

  // A sync drains the queue, so refresh right after one settles instead
  // of waiting for the next poll.
  const refetchRef = React.useRef(healthQuery.refetch);
  refetchRef.current = healthQuery.refetch;
  React.useEffect(() => {
    if (!mounted || !enabled) return;
    function onSyncSettled(): void {
      void refetchRef.current();
    }
    window.addEventListener("ghn:sync-settled", onSyncSettled);
    return () => {
      window.removeEventListener("ghn:sync-settled", onSyncSettled);
    };
  }, [mounted, enabled]);

  // Episode peak: the most rows seen since the queue last emptied. The
  // bar drains against this instead of an absolute scale, so a 216-row
  // backlog reads as full and visibly shrinks instead of teleporting
  // between fractions of 500.
  const [peak, setPeak] = React.useState(0);
  const liveDepth = healthQuery.data?.depth ?? 0;
  React.useEffect(() => {
    setDepth(liveDepth);
    if (liveDepth <= 0) {
      setPeak(0);
      return;
    }
    setPeak((prev) => (liveDepth > prev ? liveDepth : prev));
  }, [liveDepth]);

  if (!mounted || !enabled) return null;
  if (depth <= 0) return null;

  const scale = Math.max(peak, depth);
  const percent = (depth / scale) * 100;
  const label = `${depth} ${depth === 1 ? "change" : "changes"} in the event queue`;

  return (
    <div
      role="progressbar"
      aria-label="Event queue progress"
      aria-valuemin={0}
      aria-valuemax={scale}
      aria-valuenow={depth}
      aria-valuetext={label}
      title={label}
      className="pointer-events-none fixed inset-x-0 top-0 z-50 h-[3px] bg-transparent"
    >
      <div
        aria-hidden="true"
        className="h-full bg-amber-500 transition-[width] duration-300 ease-out dark:bg-amber-400"
        style={{ width: `${percent}%` }}
      />
      <span className="sr-only">{label}</span>
    </div>
  );
}
