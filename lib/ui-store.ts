import { create } from "zustand";
import type { InboxItem } from "@/components/inbox/notification-list";

export interface OpenThreadRequest {
  id: string;
  repositoryId?: string;
  /**
   * Full snapshot from the palette's own cache. Lets the inbox open the
   * drawer even when the thread is absent from the current filter view
   * (different state, type, or digest bucket).
   */
  item?: InboxItem | null;
  /** Monotonic sequence so repeated opens of the same thread re-trigger. */
  n: number;
}

export interface MenuRequest {
  /** Row id whose context menu should open. */
  id: string;
  /** Monotonic sequence so repeats re-trigger. */
  n: number;
}

export type SyncMode = "refresh" | "full";

export interface SyncRequest {
  full: boolean;
  /** Monotonic sequence so each request is claimed once across all mounted consumers. */
  n: number;
}

export interface SyncFeedback {
  kind: "success" | "error";
  mode: SyncMode;
  message: string;
  /** Monotonic sequence so auto-dismiss timers never clear newer feedback. */
  n: number;
}

export interface SyncResultInput {
  mode: SyncMode;
  ok: boolean;
  error: string | null;
  pollSecs?: number;
  /** Automatic background syncs skip cross-route toast banners and record failure backoff. */
  silent?: boolean;
}

interface UIState {
  sidebarOpen: boolean;
  paletteOpen: boolean;
  helpOpen: boolean;
  openThread: OpenThreadRequest | null;
  menuRequest: MenuRequest | null;
  refreshRequest: number;
  fullSyncRequest: number;
  pendingSync: SyncRequest | null;
  activeSyncRuns: number[];
  syncRunId: number;
  activeSyncMode: SyncMode | null;
  syncPollSecs: number;
  syncError: string | null;
  syncFeedback: SyncFeedback | null;
  lastSyncCompletedAt: number | null;
  lastSyncFailureAt: number | null;
  scrollTopRequest: number;
  /** Narrows the inbox repository list; set from the palette, edited in the sidebar. */
  repoListFilter: string;
  toggleSidebar: () => void;
  setSidebar: (open: boolean) => void;
  openPalette: () => void;
  closePalette: () => void;
  openHelp: () => void;
  closeHelp: () => void;
  requestOpenThread: (id: string, repositoryId?: string, item?: InboxItem | null) => void;
  consumeOpenThread: () => void;
  requestMenu: (id: string) => void;
  requestRefresh: () => void;
  requestFullSync: () => void;
  consumePendingSync: (n: number) => boolean;
  beginSync: (mode: SyncMode) => number;
  finishSync: (runId: number, result: SyncResultInput) => void;
  dismissSyncFeedback: () => void;
  clearSyncFeedback: (n: number) => void;
  requestScrollTop: () => void;
  setRepoListFilter: (query: string) => void;
}

const SIDEBAR_KEY = "ghn:sidebar";

function readSidebarInitial(): boolean {
  try {
    if (typeof window === "undefined") return true;
    const saved = window.localStorage.getItem(SIDEBAR_KEY);
    if (saved === "closed") return false;
    if (saved !== "open" && window.innerWidth < 768) return false;
    return true;
  } catch {
    return true;
  }
}

function persistSidebar(open: boolean): void {
  try {
    window.localStorage.setItem(SIDEBAR_KEY, open ? "open" : "closed");
  } catch {
    // ignore private-mode failures
  }
}

let openThreadSeq = 0;
let menuSeq = 0;
let syncRequestSeq = 0;
let syncRunSeq = 0;
let syncFeedbackSeq = 0;

function baseState(): Pick<
  UIState,
  | "sidebarOpen"
  | "paletteOpen"
  | "helpOpen"
  | "openThread"
  | "menuRequest"
  | "refreshRequest"
  | "fullSyncRequest"
  | "pendingSync"
  | "activeSyncRuns"
  | "syncRunId"
  | "activeSyncMode"
  | "syncPollSecs"
  | "syncError"
  | "syncFeedback"
  | "lastSyncCompletedAt"
  | "lastSyncFailureAt"
  | "scrollTopRequest"
  | "repoListFilter"
> {
  return {
    sidebarOpen: true,
    paletteOpen: false,
    helpOpen: false,
    openThread: null,
    menuRequest: null,
    refreshRequest: 0,
    fullSyncRequest: 0,
    pendingSync: null,
    activeSyncRuns: [],
    syncRunId: 0,
    activeSyncMode: null,
    syncPollSecs: 60,
    syncError: null,
    syncFeedback: null,
    lastSyncCompletedAt: null,
    lastSyncFailureAt: null,
    scrollTopRequest: 0,
    repoListFilter: "",
  };
}

/**
 * Ephemeral global UI state. Holds cross-page UI flags only; server records
 * and URL filters stay out. Sidebar persistence reuses the legacy storage key.
 */
export const useUIStore = create<UIState>()((set, get) => ({
  ...baseState(),
  sidebarOpen: readSidebarInitial(),
  toggleSidebar: () =>
    set((s) => {
      const next = !s.sidebarOpen;
      persistSidebar(next);
      return { sidebarOpen: next };
    }),
  setSidebar: (open) => {
    persistSidebar(open);
    set({ sidebarOpen: open });
  },
  openPalette: () => set({ paletteOpen: true }),
  closePalette: () => set({ paletteOpen: false }),
  openHelp: () => set({ helpOpen: true }),
  closeHelp: () => set({ helpOpen: false }),
  requestOpenThread: (id, repositoryId, item) => {
    openThreadSeq += 1;
    set({ openThread: { id, repositoryId, item: item ?? null, n: openThreadSeq } });
  },
  consumeOpenThread: () => set({ openThread: null }),
  requestMenu: (id) => {
    menuSeq += 1;
    set({ menuRequest: { id, n: menuSeq } });
  },
  requestRefresh: () => {
    syncRequestSeq += 1;
    set((s) => ({
      refreshRequest: s.refreshRequest + 1,
      pendingSync: { full: false, n: syncRequestSeq },
    }));
  },
  requestFullSync: () => {
    syncRequestSeq += 1;
    set((s) => ({
      fullSyncRequest: s.fullSyncRequest + 1,
      pendingSync: { full: true, n: syncRequestSeq },
    }));
  },
  consumePendingSync: (n) => {
    const current = get().pendingSync;
    if (!current || current.n !== n) return false;
    set({ pendingSync: null });
    return true;
  },
  beginSync: (mode) => {
    syncRunSeq += 1;
    const runId = syncRunSeq;
    set((s) => ({
      activeSyncRuns: [...s.activeSyncRuns, runId],
      syncRunId: runId,
      activeSyncMode: mode,
      syncFeedback: null,
    }));
    return runId;
  },
  finishSync: (runId, result) => {
    const state = get();
    if (!state.activeSyncRuns.includes(runId)) return;
    const activeSyncRuns = state.activeSyncRuns.filter((id) => id !== runId);
    const nextMode = activeSyncRuns.length > 0 ? state.activeSyncMode : null;
    if (runId !== state.syncRunId) {
      set({ activeSyncRuns, activeSyncMode: nextMode });
      return;
    }
    const silent = result.silent === true;
    const message = result.ok
      ? result.mode === "full"
        ? "Full sync complete."
        : "Synced from GitHub."
      : (result.error ?? "Sync failed. Showing last loaded data.");
    const nextFeedback: SyncFeedback | null = silent
      ? null
      : {
          kind: result.ok ? "success" : "error",
          mode: result.mode,
          message,
          n: (syncFeedbackSeq += 1),
        };
    set({
      activeSyncRuns,
      activeSyncMode: nextMode,
      syncPollSecs:
        typeof result.pollSecs === "number" ? result.pollSecs : state.syncPollSecs,
      syncError: result.ok ? null : message,
      lastSyncCompletedAt: result.ok ? Date.now() : state.lastSyncCompletedAt,
      lastSyncFailureAt: result.ok ? null : Date.now(),
      syncFeedback: nextFeedback,
    });
  },
  dismissSyncFeedback: () =>
    set((s) => ({
      syncFeedback: null,
      syncError: s.syncFeedback?.kind === "error" ? null : s.syncError,
    })),
  clearSyncFeedback: (n) =>
    set((s) => (s.syncFeedback?.n === n ? { syncFeedback: null } : s)),
  requestScrollTop: () => set((s) => ({ scrollTopRequest: s.scrollTopRequest + 1 })),
  setRepoListFilter: (query) => set({ repoListFilter: query }),
}));

/** Test helper: restore the store to inert defaults between checks. */
export function resetUIStore(): void {
  useUIStore.setState({ ...baseState(), sidebarOpen: true });
}
