"use client";

import * as React from "react";
import { Check } from "lucide-react";
import {
  AUTO_SYNC_OPTIONS,
  DEFAULT_AUTO_SYNC_MODE,
  useAutoSyncMode,
} from "@/lib/sync-settings";
import { cn } from "@/lib/utils";

/**
 * Automatic sync cadence picker for Settings. Persists to localStorage via
 * `useAutoSyncMode` and broadcasts changes to open inbox tabs immediately.
 */
export function SyncSettingsPicker() {
  const { mode, setMode, mounted } = useAutoSyncMode();
  const active = mounted ? mode : DEFAULT_AUTO_SYNC_MODE;

  return (
    <div
      role="radiogroup"
      aria-label="Automatic sync"
      className="grid gap-2 sm:grid-cols-2"
    >
      {AUTO_SYNC_OPTIONS.map((option) => {
        const selected = active === option.id;
        return (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={option.label}
            onClick={() => setMode(option.id)}
            className={cn(
              "flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              selected
                ? "border-ring bg-accent"
                : "border-border bg-card hover:bg-accent hover:text-accent-foreground"
            )}
          >
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium">{option.label}</span>
              <span className="mt-0.5 block text-xs text-muted-foreground">
                {option.blurb}
              </span>
            </span>
            {selected ? (
              <Check aria-label="Selected" className="mt-0.5 h-4 w-4 shrink-0" />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
