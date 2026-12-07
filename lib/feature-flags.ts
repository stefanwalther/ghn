import * as React from "react";

/**
 * Client-side feature flags. Persisted in localStorage under one key, off
 * by default, toggled from Settings. Server state stays out: flags only
 * gate unfinished or diagnostic UI, never data writes.
 */

export const FEATURE_FLAGS_KEY = "ghn:feature-flags";

export const FEATURE_FLAGS_EVENT = "ghn:feature-flags";

export interface FeatureFlags {
  /** Shows a 3px progress bar on top reflecting the event queue depth. */
  eventQueueProgressbar: boolean;
}

export const DEFAULT_FEATURE_FLAGS: FeatureFlags = {
  eventQueueProgressbar: false,
};

export function normalizeFeatureFlags(raw: unknown): FeatureFlags {
  if (typeof raw !== "object" || raw === null)
    return { ...DEFAULT_FEATURE_FLAGS };
  const rec = raw as Record<string, unknown>;
  return {
    eventQueueProgressbar: rec.eventQueueProgressbar === true,
  };
}

export function loadFeatureFlags(): FeatureFlags {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return { ...DEFAULT_FEATURE_FLAGS };
    }
    const raw = window.localStorage.getItem(FEATURE_FLAGS_KEY);
    if (raw === null) return { ...DEFAULT_FEATURE_FLAGS };
    return normalizeFeatureFlags(JSON.parse(raw) as unknown);
  } catch {
    return { ...DEFAULT_FEATURE_FLAGS };
  }
}

export function saveFeatureFlags(flags: FeatureFlags): void {
  const normalized = normalizeFeatureFlags(flags);
  try {
    window.localStorage.setItem(FEATURE_FLAGS_KEY, JSON.stringify(normalized));
  } catch {
    // ignore private-mode failures
  }
  try {
    window.dispatchEvent(
      new CustomEvent(FEATURE_FLAGS_EVENT, { detail: normalized })
    );
  } catch {
    // dispatch must never break a settings toggle
  }
}

function readProgressbarEnabled(): boolean {
  return loadFeatureFlags().eventQueueProgressbar;
}

/**
 * Reactive progressbar flag. Renders the default (off) until mounted so
 * server HTML and the first client paint agree, then syncs across tabs
 * via `storage` and within the tab via the save broadcast.
 */
export function useEventQueueProgressbarEnabled(): {
  enabled: boolean;
  setEnabled: (next: boolean) => void;
  mounted: boolean;
} {
  const [enabled, setEnabledState] = React.useState(false);
  const [mounted, setMounted] = React.useState(false);

  React.useEffect(() => {
    setEnabledState(readProgressbarEnabled());
    setMounted(true);
  }, []);

  React.useEffect(() => {
    function sync(): void {
      setEnabledState(readProgressbarEnabled());
    }
    function onStorage(e: StorageEvent): void {
      if (e.key === null || e.key === FEATURE_FLAGS_KEY) sync();
    }
    window.addEventListener("storage", onStorage);
    window.addEventListener(FEATURE_FLAGS_EVENT, sync);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(FEATURE_FLAGS_EVENT, sync);
    };
  }, []);

  const setEnabled = React.useCallback((next: boolean) => {
    setEnabledState(next);
    saveFeatureFlags({
      ...loadFeatureFlags(),
      eventQueueProgressbar: next,
    });
  }, []);

  return { enabled, setEnabled, mounted };
}
