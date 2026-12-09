"use client";

import * as React from "react";

// Stay below the 32-bit signed setTimeout cap (~24.8 days) so month-long
// snoozes re-arm cleanly instead of firing immediately on overflow.
const MAX_TIMER_MS = 2_000_000_000;
// Small buffer so the server's clock is reliably at or past the wake instant.
const WAKE_BUFFER_MS = 50;

/**
 * Calls `onWake` once the earliest pending snooze deadline passes, without a
 * background polling interval. Uses the delta against `serverNow` (when
 * provided) so tests pinning `GHN_NOW` in the past never spin in a refetch
 * loop, and re-checks on tab visibility so laptop sleep never misses a wake.
 */
export function useSnoozeWakeTimer(
  nextWakeAt: number | null,
  serverNow: number | undefined,
  onWake: () => void
): void {
  const onWakeRef = React.useRef(onWake);
  onWakeRef.current = onWake;

  React.useEffect(() => {
    if (nextWakeAt == null) return;
    const baseNow = serverNow ?? Date.now();
    const delayFromNow = nextWakeAt - baseNow;
    const localDeadline = Date.now() + Math.max(0, delayFromNow);
    let fired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function fire() {
      if (fired) return;
      fired = true;
      onWakeRef.current();
    }

    function arm() {
      if (timer !== undefined) clearTimeout(timer);
      const remaining = localDeadline - Date.now();
      if (remaining <= 0) {
        fire();
        return;
      }
      timer = setTimeout(arm, Math.min(remaining + WAKE_BUFFER_MS, MAX_TIMER_MS));
    }

    function onVisibility() {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        if (Date.now() >= localDeadline) fire();
      }
    }

    arm();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [nextWakeAt, serverNow]);
}
