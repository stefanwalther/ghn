import * as React from "react";

/**
 * Browser-local automatic sync preference and shared staleness math.
 *
 * Stored in localStorage under one key with cross-tab synchronization so
 * changing the setting in Settings takes effect immediately on the inbox
 * without a reload, server config file, or database migration.
 */

export const SYNC_SETTINGS_KEY = "ghn:sync-settings";
export const SYNC_SETTINGS_EVENT = "ghn:sync-settings";

export type AutoSyncMode = "manual" | "focus" | "5m" | "15m";

export const DEFAULT_AUTO_SYNC_MODE: AutoSyncMode = "focus";

/** Minimum age before an on-open or tab-return auto-sync fires. */
export const FOCUS_AUTO_SYNC_MIN_AGE_MS = 5 * 60_000;
/** Cooldown after a failed automatic sync before trying automatically again. */
export const AUTO_SYNC_FAILURE_BACKOFF_MS = 5 * 60_000;
/** Default age past which idle data is considered stale (30 minutes). */
export const STALE_THRESHOLD_MS = 30 * 60_000;

export interface AutoSyncOption {
  id: AutoSyncMode;
  label: string;
  blurb: string;
}

export const AUTO_SYNC_OPTIONS: readonly AutoSyncOption[] = [
  {
    id: "focus",
    label: "On open and tab return",
    blurb: "Quietly sync when opening ghn or returning after 5 minutes away.",
  },
  {
    id: "5m",
    label: "Every 5 minutes",
    blurb: "Sync on open, on tab return, and every 5 minutes while visible.",
  },
  {
    id: "15m",
    label: "Every 15 minutes",
    blurb: "Sync on open, on tab return, and every 15 minutes while visible.",
  },
  {
    id: "manual",
    label: "Manual only",
    blurb: "Only sync when you click refresh or run it from the command palette.",
  },
] as const;

const VALID_MODES = new Set<AutoSyncMode>(["manual", "focus", "5m", "15m"]);

export function normalizeAutoSyncMode(raw: unknown): AutoSyncMode {
  if (typeof raw === "string" && VALID_MODES.has(raw as AutoSyncMode)) {
    return raw as AutoSyncMode;
  }
  if (typeof raw === "object" && raw !== null && "mode" in raw) {
    const mode = (raw as { mode?: unknown }).mode;
    if (typeof mode === "string" && VALID_MODES.has(mode as AutoSyncMode)) {
      return mode as AutoSyncMode;
    }
  }
  return DEFAULT_AUTO_SYNC_MODE;
}

export function loadAutoSyncMode(): AutoSyncMode {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return DEFAULT_AUTO_SYNC_MODE;
    }
    const raw = window.localStorage.getItem(SYNC_SETTINGS_KEY);
    if (raw === null) return DEFAULT_AUTO_SYNC_MODE;
    return normalizeAutoSyncMode(JSON.parse(raw) as unknown);
  } catch {
    return DEFAULT_AUTO_SYNC_MODE;
  }
}

export function saveAutoSyncMode(mode: AutoSyncMode): boolean {
  const normalized = normalizeAutoSyncMode(mode);
  try {
    window.localStorage.setItem(SYNC_SETTINGS_KEY, JSON.stringify({ mode: normalized }));
  } catch {
    return false;
  }
  try {
    window.dispatchEvent(new CustomEvent(SYNC_SETTINGS_EVENT, { detail: { mode: normalized } }));
  } catch {
    // dispatch must never break a settings selection
  }
  return true;
}

/** Visible-tab polling cadence for timed modes, or null when not polling on a timer. */
export function autoSyncIntervalMs(mode: AutoSyncMode): number | null {
  if (mode === "5m") return 5 * 60_000;
  if (mode === "15m") return 15 * 60_000;
  return null;
}

/** Minimum age since last sync before an automatic trigger should run. */
export function autoSyncMinAgeMs(mode: AutoSyncMode): number | null {
  if (mode === "manual") return null;
  if (mode === "15m") return 15 * 60_000;
  return FOCUS_AUTO_SYNC_MIN_AGE_MS;
}

/**
 * Advances a server `now` timestamp by the local time elapsed since that
 * response arrived, keeping staleness and scheduling anchored to the server
 * clock even when the browser clock is skewed or `GHN_NOW` is frozen.
 */
export function effectiveServerNow(
  serverNow: number | null,
  fetchedAt: number | null,
  nowMs: number
): number {
  if (serverNow === null || fetchedAt === null) return nowMs;
  return serverNow + Math.max(0, nowMs - fetchedAt);
}

/**
 * Shared staleness check used by the API routes and client status indicators.
 *
 * Uses a 30-minute baseline so normal triage pauses are not flagged as stale,
 * while still honoring larger GitHub `X-Poll-Interval` headers.
 */
export function isSyncStale(
  lastSyncAt: number | null,
  pollIntervalSecs: number,
  nowMs: number
): boolean {
  if (lastSyncAt === null) return false;
  const thresholdMs = Math.max(STALE_THRESHOLD_MS, 2 * pollIntervalSecs * 1000);
  return nowMs - lastSyncAt > thresholdMs;
}

export interface AutoSyncDecisionInput {
  mode: AutoSyncMode;
  lastSyncAt: number | null;
  serverNow: number | null;
  fetchedAt: number | null;
  nowMs: number;
  pollSecs: number;
  syncing: boolean;
  connected: boolean | null;
  visible: boolean;
  lastFailureAt: number | null;
  /** Local timestamp of the latest completed sync so a stale pre-refetch snapshot cannot re-trigger immediately. */
  lastCompletedAt?: number | null;
}

/**
 * Decides whether an automatic sync should fire right now.
 *
 * Sync age is anchored to the server's `now` timestamp plus elapsed local time
 * since that response arrived, so frozen test clocks (`GHN_NOW`) and local
 * clock skew never trigger spurious background syncs. Never fires before the
 * first manual sync (`lastSyncAt === null`) so demo/seeded data stays intact.
 */
export function shouldTriggerAutoSync(input: AutoSyncDecisionInput): boolean {
  const minAgeMs = autoSyncMinAgeMs(input.mode);
  if (minAgeMs === null) return false;
  if (!input.visible || input.syncing || input.connected === false) return false;
  if (input.lastSyncAt === null) return false;
  if (input.serverNow === null || input.fetchedAt === null) return false;
  if (
    input.lastFailureAt !== null &&
    input.nowMs - input.lastFailureAt < AUTO_SYNC_FAILURE_BACKOFF_MS
  ) {
    return false;
  }
  const requiredAgeMs = Math.max(minAgeMs, input.pollSecs * 1000);
  if (
    input.lastCompletedAt != null &&
    input.nowMs - input.lastCompletedAt < requiredAgeMs
  ) {
    return false;
  }
  const effectiveNow = effectiveServerNow(input.serverNow, input.fetchedAt, input.nowMs);
  const ageMs = effectiveNow - input.lastSyncAt;
  return ageMs >= requiredAgeMs;
}

/**
 * Delay in milliseconds until the next scheduled timed auto-sync should run,
 * or null when timed polling is not active or cannot be scheduled yet.
 *
 * Computes the remaining time from the actual `lastSyncAt` (and any failure
 * backoff) rather than a fixed mount interval, so non-zero sync latency never
 * causes the next tick to fire slightly early and skip an entire cycle.
 */
export function nextAutoSyncDelayMs(input: AutoSyncDecisionInput): number | null {
  if (autoSyncIntervalMs(input.mode) === null) return null;
  const minAgeMs = autoSyncMinAgeMs(input.mode);
  if (minAgeMs === null) return null;
  if (!input.visible || input.syncing || input.connected === false) return null;
  if (input.lastSyncAt === null) return null;
  if (input.serverNow === null || input.fetchedAt === null) return null;

  const effectiveNow = effectiveServerNow(input.serverNow, input.fetchedAt, input.nowMs);
  const ageMs = effectiveNow - input.lastSyncAt;
  const requiredAgeMs = Math.max(minAgeMs, input.pollSecs * 1000);
  const ageDelayMs = Math.max(0, requiredAgeMs - ageMs);
  const backoffDelayMs =
    input.lastFailureAt !== null
      ? Math.max(0, AUTO_SYNC_FAILURE_BACKOFF_MS - (input.nowMs - input.lastFailureAt))
      : 0;
  const completedDelayMs =
    input.lastCompletedAt != null
      ? Math.max(0, requiredAgeMs - Math.max(0, input.nowMs - input.lastCompletedAt))
      : 0;
  return Math.max(ageDelayMs, backoffDelayMs, completedDelayMs);
}

/**
 * Reactive automatic sync mode preference. Renders the default until mounted
 * so server HTML and first client paint agree, then syncs across tabs via
 * `storage` and within the tab via the save broadcast.
 */
export function useAutoSyncMode(): {
  mode: AutoSyncMode;
  setMode: (next: AutoSyncMode) => void;
  mounted: boolean;
} {
  const [mode, setModeState] = React.useState<AutoSyncMode>(DEFAULT_AUTO_SYNC_MODE);
  const [mounted, setMounted] = React.useState(false);
  const confirmedRef = React.useRef<AutoSyncMode>(DEFAULT_AUTO_SYNC_MODE);

  React.useEffect(() => {
    const initial = loadAutoSyncMode();
    confirmedRef.current = initial;
    setModeState(initial);
    setMounted(true);
  }, []);

  React.useEffect(() => {
    function sync(): void {
      const current = loadAutoSyncMode();
      confirmedRef.current = current;
      setModeState(current);
    }
    function onStorage(e: StorageEvent): void {
      if (e.key === null || e.key === SYNC_SETTINGS_KEY) sync();
    }
    window.addEventListener("storage", onStorage);
    window.addEventListener(SYNC_SETTINGS_EVENT, sync);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(SYNC_SETTINGS_EVENT, sync);
    };
  }, []);

  const setMode = React.useCallback((next: AutoSyncMode) => {
    const normalized = normalizeAutoSyncMode(next);
    setModeState(normalized);
    if (saveAutoSyncMode(normalized)) {
      confirmedRef.current = normalized;
    } else {
      setModeState(confirmedRef.current);
    }
  }, []);

  return { mode, setMode, mounted };
}
