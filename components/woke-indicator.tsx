"use client";

import * as React from "react";
import { AlarmClock } from "lucide-react";
import { HintTooltip } from "@/components/ui/hint-tooltip";
import { formatWokeSince } from "@/lib/snooze";
import { cn } from "@/lib/utils";

export interface WokeIndicatorProps {
  /** Repository name for accessible labels and tooltips. */
  repoName: string;
  /** Timestamp when the snooze expired, shown in the tooltip when known. */
  wokeAt?: number | null;
  /**
   * "inline" renders a compact icon + label (used in sidebar rows, matching
   * T3 Code's Woke marker). "badge" renders a tinted pill alongside badges in
   * notification rows, the preview drawer, and the Repositories page.
   */
  variant?: "inline" | "badge";
  /** Click handler that dismisses the Woke state. Omit inside a parent button. */
  onDismiss?: () => void;
  disabled?: boolean;
  className?: string;
}

/**
 * Amber alarm-clock "Woke" indicator for repositories whose snooze elapsed.
 * Clicking it dismisses the wake indicator without triggering the parent row.
 */
export function WokeIndicator({
  repoName,
  wokeAt = null,
  variant = "badge",
  onDismiss,
  disabled,
  className,
}: WokeIndicatorProps) {
  const since = wokeAt != null ? formatWokeSince(wokeAt, Date.now()) : null;
  const tooltip = onDismiss
    ? since
      ? `Woke from snooze (${since}) · Click to dismiss`
      : "Woke from snooze · Click to dismiss"
    : since
      ? `Woke from snooze (${since})`
      : "Woke from snooze";

  const iconClass = variant === "inline" ? "h-3.5 w-3.5 shrink-0" : "h-3 w-3 shrink-0";
  const content = (
    <>
      <AlarmClock className={iconClass} aria-hidden />
      <span>Woke</span>
    </>
  );

  if (!onDismiss) {
    return (
      <HintTooltip label={tooltip}>
        <span
          className={cn(
            variant === "inline"
              ? "inline-flex shrink-0 items-center gap-1 text-xs font-medium text-woke"
              : "inline-flex shrink-0 cursor-default items-center gap-1 rounded-md border border-woke/30 bg-woke/10 px-2 py-0.5 text-xs font-semibold text-woke",
            className
          )}
        >
          {content}
        </span>
      </HintTooltip>
    );
  }

  return (
    <HintTooltip label={tooltip}>
      <button
        type="button"
        disabled={disabled}
        aria-label={`Dismiss Woke for ${repoName}`}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onDismiss();
        }}
        className={cn(
          variant === "inline"
            ? "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-sm text-xs font-medium text-woke transition-colors duration-150 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            : "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-woke/30 bg-woke/10 px-2 py-0.5 text-xs font-semibold text-woke transition-colors duration-150 hover:bg-woke/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
          className
        )}
      >
        {content}
      </button>
    </HintTooltip>
  );
}
