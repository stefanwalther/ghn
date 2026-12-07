import * as React from "react";

/**
 * Client-side feature flags. Persisted in localStorage under one key, off
 * by default, toggled from Settings. Server state stays out: flags only
 * gate unfinished or diagnostic UI, never data writes.
 */

export const FEATURE_FLAGS_KEY = "ghn:feature-flags";

export const FEATURE_FLAGS_EVENT = "ghn:feature-flags";

export interface FeatureFlags {
  /** Shows the Event queue menu entry and page (pending writeback rows). */
  eventQueue: boolean;
  /** Shows a 3px progress bar on top reflecting the event queue depth. */
  eventQueueProgressbar: boolean;
}

export const DEFAULT_FEATURE_FLAGS: FeatureFlags = {
  eventQueue: false,
  eventQueueProgressbar: false,
};

export function normalizeFeatureFlags(raw: unknown): FeatureFlags {
  if (typeof raw !== "object" || raw === null) return { ...DEFAULT_FEATURE_FLAGS };
  const rec = raw as Record<string, unknown>;
  return {
    eventQueue: rec.eventQueue === true,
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

export function saveFeatureFlags(flags: FeatureFlags): boolean {
  const normalized = normalizeFeatureFlags(flags);
  try {
    window.localStorage.setItem(FEATURE_FLAGS_KEY, JSON.stringify(normalized));
  } catch {
    // Private-mode writes fail: report it so the caller keeps honest
    // state instead of broadcasting a value nobody persisted.
    return false;
  }
  try {
    window.dispatchEvent(new CustomEvent(FEATURE_FLAGS_EVENT, { detail: normalized }));
  } catch {
    // dispatch must never break a settings toggle
  }
  return true;
}

function readEventQueueEnabled(): boolean {
  return loadFeatureFlags().eventQueue;
}

function readProgressbarEnabled(): boolean {
  return loadFeatureFlags().eventQueueProgressbar;
}

/**
 * Reactive event-queue flag. Renders the default (off) until mounted so
 * server HTML and the first client paint agree, then syncs across tabs
 * via `storage` and within the tab via the save broadcast.
 */
export function useEventQueueEnabled(): {
  enabled: boolean;
  setEnabled: (next: boolean) => void;
  mounted: boolean;
} {
  const [enabled, setEnabledState] = React.useState(false);
  const [mounted, setMounted] = React.useState(false);
  /**
   * Last value every reader agreed on. Storage reads can fail after
   * writes did, so rollback restores this instead of re-reading storage
   * and landing on the default.
   */
  const confirmedRef = React.useRef(false);

  React.useEffect(() => {
    const initial = readEventQueueEnabled();
    confirmedRef.current = initial;
    setEnabledState(initial);
    setMounted(true);
  }, []);

  React.useEffect(() => {
    function sync(): void {
      const current = readEventQueueEnabled();
      confirmedRef.current = current;
      setEnabledState(current);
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
    if (saveFeatureFlags({ ...loadFeatureFlags(), eventQueue: next })) {
      confirmedRef.current = next;
    } else {
      // Storage refused the write, so nothing was broadcast and every
      // other reader still holds the last confirmed value: revert to it.
      // Re-reading storage here could return the default when reads fail
      // too, which would split this reader from the rest.
      setEnabledState(confirmedRef.current);
    }
  }, []);

  return { enabled, setEnabled, mounted };
}

/**
 * Reactive progressbar flag. Same mount/sync/rollback contract as the
 * event-queue flag above.
 */
export function useEventQueueProgressbarEnabled(): {
  enabled: boolean;
  setEnabled: (next: boolean) => void;
  mounted: boolean;
} {
  const [enabled, setEnabledState] = React.useState(false);
  const [mounted, setMounted] = React.useState(false);
  /**
   * Last value every reader agreed on. Storage reads can fail after
   * writes did, so rollback restores this instead of re-reading storage
   * and landing on the default.
   */
  const confirmedRef = React.useRef(false);

  React.useEffect(() => {
    const initial = readProgressbarEnabled();
    confirmedRef.current = initial;
    setEnabledState(initial);
    setMounted(true);
  }, []);

  React.useEffect(() => {
    function sync(): void {
      const current = readProgressbarEnabled();
      confirmedRef.current = current;
      setEnabledState(current);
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
    if (saveFeatureFlags({ ...loadFeatureFlags(), eventQueueProgressbar: next })) {
      confirmedRef.current = next;
    } else {
      // Storage refused the write, so nothing was broadcast and every
      // other reader still holds the last confirmed value: revert to it.
      // Re-reading storage here could return the default when reads fail
      // too, which would split this reader from the rest.
      setEnabledState(confirmedRef.current);
    }
  }, []);

  return { enabled, setEnabled, mounted };
}
