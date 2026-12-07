"use client";

import { Check } from "lucide-react";
import { usePathname } from "next/navigation";
import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { SyncSpinner } from "@/components/ui/sync-spinner";
import { executeSync, useSyncRequestConsumer } from "@/lib/queries";
import { useUIStore } from "@/lib/ui-store";

export const SYNC_FEEDBACK_AUTO_DISMISS_MS = 5_000;

/**
 * Global sync runner and non-inbox feedback banner.
 *
 * Mounted in `AppShell` so palette refresh and full sync commands execute
 * immediately on every route. The inbox already displays its own spinner,
 * relative timestamp, and error banners, so visual feedback renders only on
 * non-inbox routes while sync activity or feedback is present.
 */
export function GlobalSyncStatus() {
  useSyncRequestConsumer();
  const pathname = usePathname();
  const client = useQueryClient();
  const syncing = useUIStore((s) => s.activeSyncRuns.length > 0);
  const activeSyncMode = useUIStore((s) => s.activeSyncMode);
  const syncFeedback = useUIStore((s) => s.syncFeedback);

  React.useEffect(() => {
    if (syncFeedback?.kind !== "success") return;
    const id = setTimeout(() => {
      useUIStore.getState().clearSyncFeedback(syncFeedback.n);
    }, SYNC_FEEDBACK_AUTO_DISMISS_MS);
    return () => clearTimeout(id);
  }, [syncFeedback]);

  React.useEffect(() => {
    if (pathname === "/" && syncFeedback?.kind === "success") {
      useUIStore.getState().clearSyncFeedback(syncFeedback.n);
    }
  }, [pathname, syncFeedback]);

  if (pathname === "/") return null;

  if (syncing) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="mb-4 flex w-full max-w-6xl flex-wrap items-center gap-2 rounded-lg border border-input bg-card px-4 py-2.5 text-sm text-muted-foreground shadow-sm"
      >
        <SyncSpinner spinning className="shrink-0" />
        <p className="flex-1">
          {activeSyncMode === "full"
            ? "Running full sync from GitHub…"
            : "Syncing from GitHub…"}
        </p>
      </div>
    );
  }

  if (!syncFeedback) return null;

  if (syncFeedback.kind === "error") {
    return (
      <div
        role="alert"
        className="mb-4 flex w-full max-w-6xl flex-wrap items-center gap-2 rounded-lg border border-destructive/50 bg-card px-4 py-2.5 text-sm shadow-sm"
      >
        <p className="flex-1 text-muted-foreground">{syncFeedback.message}</p>
        <Button
          variant="secondary"
          size="sm"
          onClick={() =>
            void executeSync(
              client,
              syncFeedback.mode === "full" ? { full: true } : undefined
            )
          }
        >
          Retry
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => useUIStore.getState().dismissSyncFeedback()}
        >
          Dismiss
        </Button>
      </div>
    );
  }

  return (
    <div
      role="status"
      aria-live="polite"
      className="mb-4 flex w-full max-w-6xl flex-wrap items-center gap-2 rounded-lg border border-input bg-card px-4 py-2.5 text-sm text-muted-foreground shadow-sm"
    >
      <Check className="h-4 w-4 shrink-0 text-emerald-500" aria-hidden />
      <p className="flex-1">{syncFeedback.message}</p>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => useUIStore.getState().dismissSyncFeedback()}
      >
        Dismiss
      </Button>
    </div>
  );
}
