"use client";

import * as React from "react";
import { Check, ChevronDown, ExternalLink, Undo2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { HintTooltip } from "@/components/ui/hint-tooltip";
import { Kbd } from "@/components/ui/kbd";
import { reasonTone, type InboxItem } from "@/components/inbox/notification-list";
import {
  RESOLVED_CATEGORIES,
  resolvedCategoryOf,
  type ResolvedCategory,
} from "@/lib/filters";
import type { ResolvedSummary } from "@/lib/notifications-query";
import { formatSubjectWithPrNumber, parsePullNumber } from "@/lib/subject-number";
import { cn } from "@/lib/utils";
import { saveLastOpened } from "@/lib/view-state";

function ageLabel(createdAt: number): string {
  const mins = Math.max(1, Math.round((Date.now() - createdAt) / 60000));
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/**
 * Counts excluded loaded items per resolved receipt category so both the tray
 * counter, the confirmation breakdown, and the optimistic cache update agree.
 */
export function countExcludedByCategory(
  resolvedItems: readonly InboxItem[],
  excludedIds: ReadonlySet<string>
): Record<ResolvedCategory, number> {
  const counts: Record<ResolvedCategory, number> = { release: 0, merged: 0, closed: 0 };
  if (excludedIds.size === 0) return counts;
  for (const item of resolvedItems) {
    if (!excludedIds.has(item.id)) continue;
    const cat = resolvedCategoryOf(item);
    if (cat) counts[cat] += 1;
  }
  return counts;
}

/**
 * Counts how many resolved items will be cleared given the full-backlog summary,
 * the active category chips, and any individual items unchecked during Inspect.
 */
export function computeSweepCount(
  summary: ResolvedSummary,
  activeCategories: Record<ResolvedCategory, boolean>,
  resolvedItems: readonly InboxItem[],
  excludedIds: ReadonlySet<string>
): number {
  const excluded = countExcludedByCategory(resolvedItems, excludedIds);
  let total = 0;
  for (const cat of RESOLVED_CATEGORIES) {
    if (activeCategories[cat.value]) {
      total += Math.max(0, summary[cat.value] - excluded[cat.value]);
    }
  }
  return total;
}

export interface ResolvedTrayProps {
  summary: ResolvedSummary;
  activeCategories: Record<ResolvedCategory, boolean>;
  onToggleCategory: (category: ResolvedCategory) => void;
  inspectOpen: boolean;
  onToggleInspect: () => void;
  resolvedItems: InboxItem[];
  resolvedLoading: boolean;
  resolvedHasMore: boolean;
  onLoadMoreResolved: () => void;
  excludedIds: Set<string>;
  onToggleExclude: (id: string) => void;
  onOpenItem: (item: InboxItem) => void;
  onSweep: () => void;
  busy: boolean;
  showHints: boolean;
  showRepoName: boolean;
}

/**
 * Compact shelf holding finished receipts (releases, merged PRs, closed items)
 * above actionable notifications. Lets the user clear everything in one click,
 * toggle categories in or out, or expand to inspect and keep individual items.
 */
export function ResolvedTray({
  summary,
  activeCategories,
  onToggleCategory,
  inspectOpen,
  onToggleInspect,
  resolvedItems,
  resolvedLoading,
  resolvedHasMore,
  onLoadMoreResolved,
  excludedIds,
  onToggleExclude,
  onOpenItem,
  onSweep,
  busy,
  showHints,
  showRepoName,
}: ResolvedTrayProps) {
  if (summary.total <= 0) return null;

  const clearCount = computeSweepCount(summary, activeCategories, resolvedItems, excludedIds);
  const visibleItems = inspectOpen
    ? resolvedItems.filter((item) => {
        const cat = resolvedCategoryOf(item);
        return cat !== null && activeCategories[cat];
      })
    : [];

  return (
    <section
      aria-label="Resolved and FYI receipts"
      className="overflow-hidden rounded-lg bg-card shadow-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <span className="text-sm font-medium text-foreground">Resolved &amp; FYI</span>
          <div
            className="inline-flex flex-wrap items-center divide-x divide-border rounded-md border border-input bg-background/50"
            role="group"
            aria-label="Resolved receipt categories"
          >
            {RESOLVED_CATEGORIES.map((cat) => {
              const count = summary[cat.value];
              if (count <= 0) return null;
              const active = activeCategories[cat.value];
              return (
                <button
                  key={cat.value}
                  type="button"
                  aria-pressed={active}
                  aria-label={`${cat.label} (${count})`}
                  onClick={() => onToggleCategory(cat.value)}
                  className={cn(
                    "group inline-flex h-7 cursor-pointer items-center gap-1.5 px-2.5 text-xs font-medium transition-colors duration-150 first:rounded-l-[5px] last:rounded-r-[5px] focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    active
                      ? "bg-secondary/70 text-foreground hover:bg-accent hover:text-accent-foreground"
                      : "bg-transparent text-muted-foreground hover:bg-accent/60 hover:text-accent-foreground"
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[3px] border transition-colors duration-150",
                      active
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-muted-foreground/45 bg-transparent"
                    )}
                  >
                    {active ? <Check className="h-2.5 w-2.5 stroke-[3]" /> : null}
                  </span>
                  <span
                    className={cn(
                      !active && "line-through decoration-muted-foreground/60"
                    )}
                  >
                    {cat.label}
                  </span>
                  <span
                    className={cn(
                      "font-mono text-[11px] tabular-nums",
                      active ? "text-muted-foreground group-hover:text-accent-foreground/80" : "opacity-65"
                    )}
                  >
                    {count}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={inspectOpen}
            onClick={onToggleInspect}
          >
            <span>{inspectOpen ? "Hide list" : `Inspect (${summary.total})`}</span>
            <ChevronDown
              className={cn(
                "h-3.5 w-3.5 transition-transform duration-150",
                inspectOpen && "rotate-180"
              )}
              aria-hidden
            />
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy || clearCount === 0}
            onClick={onSweep}
          >
            {showHints ? <Kbd>w</Kbd> : null} Clear {clearCount}
          </Button>
        </div>
      </div>

      {inspectOpen ? (
        <div className="max-h-72 overflow-y-auto border-t border-border/40 bg-muted/30">
          {resolvedLoading && visibleItems.length === 0 ? (
            <p className="px-4 py-3 text-xs text-muted-foreground" role="status">
              Loading resolved items…
            </p>
          ) : visibleItems.length === 0 ? (
            <p className="px-4 py-3 text-xs text-muted-foreground" role="status">
              Toggle a category above to preview items.
            </p>
          ) : (
            <ul className="divide-y divide-border/40" aria-label="Resolved items to clear">
              {visibleItems.map((item) => {
                const included = !excludedIds.has(item.id);
                const cat = resolvedCategoryOf(item);
                const tone = reasonTone(item);
                const badgeText = cat ?? item.reason.replace("_", " ");
                const { title, numberSuffix } = formatSubjectWithPrNumber(
                  item.subject,
                  parsePullNumber(item)
                );
                return (
                  <li
                    key={item.id}
                    className={cn(
                      "flex items-center gap-2.5 px-4 py-2 text-sm transition-colors duration-150 hover:bg-accent/50",
                      !included && "opacity-55"
                    )}
                  >
                    <Checkbox
                      checked={included}
                      onChange={() => onToggleExclude(item.id)}
                      aria-label={`Include ${item.subject} in clear`}
                    />
                    <Badge variant={tone} className="shrink-0">
                      {badgeText}
                    </Badge>
                    {showRepoName ? (
                      <span className="hidden shrink-0 font-mono text-xs text-muted-foreground sm:inline">
                        {item.repositoryName}
                      </span>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => onOpenItem(item)}
                      className="flex min-w-0 flex-1 cursor-pointer items-baseline gap-1.5 rounded text-left text-foreground hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span className="min-w-0 truncate">{title}</span>
                      {numberSuffix ? (
                        <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                          {numberSuffix}
                        </span>
                      ) : null}
                    </button>
                    <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                      {ageLabel(item.createdAt)}
                    </span>
                    <HintTooltip label={`Open source for ${item.subject}`}>
                      <a
                        href={item.sourceUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={`Open source for ${item.subject}`}
                        onClick={() => saveLastOpened(item.id)}
                        className="shrink-0 cursor-pointer rounded-md p-1 text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                      </a>
                    </HintTooltip>
                  </li>
                );
              })}
            </ul>
          )}
          {resolvedHasMore ? (
            <div className="border-t border-border/40 px-4 py-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onLoadMoreResolved}
                disabled={resolvedLoading}
              >
                {resolvedLoading ? "Loading…" : "Load more resolved items"}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/**
 * Inline undo bar shown for the server's 10-second delayed-drain grace window
 * after sweeping the Resolved & FYI tray. Tracks wall-clock time remaining so
 * the countdown stays truthful to when GitHub write-backs actually fire.
 */
export function SweepUndoBanner({
  count,
  secondsLeft,
  busy,
  onUndo,
}: {
  count: number;
  secondsLeft: number;
  busy: boolean;
  onUndo: () => void;
}) {
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-4 py-2.5 shadow-sm"
    >
      <div className="flex flex-wrap items-baseline gap-2 text-sm">
        <span className="font-medium text-foreground">
          Cleared {count} resolved {count === 1 ? "item" : "items"}.
        </span>
        <span className="font-mono text-xs tabular-nums text-muted-foreground">
          Syncing to GitHub in {Math.max(1, secondsLeft)}s
        </span>
      </div>
      <Button type="button" variant="outline" size="sm" onClick={onUndo} disabled={busy}>
        <Undo2 className="h-3.5 w-3.5" aria-hidden />
        Undo
      </Button>
    </div>
  );
}
