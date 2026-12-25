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
  const buttonRefs = React.useRef<Array<HTMLButtonElement | null>>([]);

  function handleKeyDown(index: number, e: React.KeyboardEvent<HTMLButtonElement>) {
    let delta = 0;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      delta = 1;
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      delta = -1;
    } else {
      return;
    }
    e.preventDefault();
    const count = AUTO_SYNC_OPTIONS.length;
    const nextIndex = (index + delta + count) % count;
    const nextOption = AUTO_SYNC_OPTIONS[nextIndex];
    if (!nextOption) return;
    setMode(nextOption.id);
    buttonRefs.current[nextIndex]?.focus();
  }

  return (
    <div
      role="radiogroup"
      aria-label="Automatic sync"
      className="grid gap-2 sm:grid-cols-2"
    >
      {AUTO_SYNC_OPTIONS.map((option, index) => {
        const selected = active === option.id;
        return (
          <button
            key={option.id}
            ref={(el) => {
              buttonRefs.current[index] = el;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={option.label}
            tabIndex={selected ? 0 : -1}
            onClick={() => setMode(option.id)}
            onKeyDown={(e) => handleKeyDown(index, e)}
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
