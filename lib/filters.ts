export type AgeFilter =
  | "all"
  | "24h"
  | "48h"
  | "7d"
  | "14d"
  | "30d"
  | "year"
  | "older";

export const AGE_FILTERS: { value: AgeFilter; label: string }[] = [
  { value: "all", label: "All time" },
  { value: "24h", label: "Last 24 hours" },
  { value: "48h", label: "Last 48 hours" },
  { value: "7d", label: "Last 7 days" },
  { value: "14d", label: "Last 14 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "year", label: "This year" },
  { value: "older", label: "Older than a year" },
];

export const TYPE_FILTERS: { value: string; label: string }[] = [
  { value: "all", label: "All" },
  { value: "pull_request", label: "Pull requests" },
  { value: "mention", label: "Mention" },
  { value: "team_mention", label: "Team mention" },
  { value: "review_requested", label: "Review requested" },
  { value: "assign", label: "Assigned" },
  { value: "author", label: "Author" },
  { value: "comment", label: "Comment" },
  { value: "ci_activity", label: "CI activity" },
  { value: "action_failed", label: "Action failed" },
  { value: "ci_failed", label: "CI failed" },
  { value: "release", label: "Release" },
  { value: "merged", label: "Merged" },
  { value: "closed", label: "Closed" },
  { value: "subscribed", label: "Subscribed" },
  { value: "manual", label: "Manual" },
  { value: "invitation", label: "Invitation" },
  { value: "state_change", label: "State change" },
  { value: "security_advisory", label: "Security advisory" },
];

export type ResolvedCategory = "release" | "merged" | "closed";

export const RESOLVED_CATEGORIES: readonly { value: ResolvedCategory; label: string }[] = [
  { value: "release", label: "Releases" },
  { value: "merged", label: "Merged" },
  { value: "closed", label: "Closed" },
];

const RESOLVED_FILTER_TYPES = new Set<string>(["release", "merged", "closed"]);

export const QUICK_SELECTS: { value: string; label: string }[] = [
  { value: "release", label: "All releases" },
  { value: "merged", label: "All merged" },
  { value: "closed", label: "All closed" },
];

export function isReleaseItem(input: {
  reason: string;
  subject: string;
  subjectType?: string | null;
}): boolean {
  if (input.reason === "release") return true;
  if (input.subjectType === "Release") return true;
  if (/^v\d+\.\d+/i.test(input.subject.trim())) return true;
  if (/chore\(main\): release/i.test(input.subject)) return true;
  return false;
}

export function isMergedItem(input: {
  reason: string;
  prMerged?: boolean | null;
}): boolean {
  if (input.reason === "merged") return true;
  return input.prMerged === true;
}

export function isClosedItem(input: {
  reason: string;
  prMerged?: boolean | null;
  subjectState?: string | null;
}): boolean {
  if (isMergedItem(input)) return false;
  return input.subjectState === "closed";
}

/**
 * Classifies an item into one mutually-exclusive resolved receipt bucket, or
 * `null` when it needs human review. Precedence (`release -> merged -> closed`)
 * ensures a merged release-please PR counts once under Releases rather than
 * double-counting across chips.
 */
export function resolvedCategoryOf(input: {
  reason: string;
  subject: string;
  subjectType?: string | null;
  subjectState?: string | null;
  prMerged?: boolean | null;
}): ResolvedCategory | null {
  if (isReleaseItem(input)) return "release";
  if (isMergedItem(input)) return "merged";
  if (isClosedItem(input)) return "closed";
  return null;
}

export function isResolvedItem(input: {
  reason: string;
  subject: string;
  subjectType?: string | null;
  subjectState?: string | null;
  prMerged?: boolean | null;
}): boolean {
  return resolvedCategoryOf(input) !== null;
}

/**
 * True when the inbox should separate actionable items from the Resolved & FYI
 * tray. Dissolves automatically whenever the user views Done/All states or
 * explicitly filters by Release, Merged, or Closed.
 */
export function isResolvedTrayActive(filters: {
  states: readonly string[];
  types: readonly string[];
}): boolean {
  if (!(filters.states.length === 1 && filters.states[0] === "unread")) return false;
  return !filters.types.some((t) => RESOLVED_FILTER_TYPES.has(t));
}

export function matchesTypeFilter(
  reason: string,
  subjectType: string | null | undefined,
  filter: string,
  extra?: { prMerged?: boolean | null; subjectState?: string | null }
): boolean {
  if (filter === "all") return true;
  if (filter === "pull_request") return subjectType === "PullRequest";
  if (filter === "merged") {
    if (reason === "merged") return true;
    return extra?.prMerged === true;
  }
  if (filter === "closed") {
    if (extra?.subjectState !== "closed") return false;
    if (reason === "merged" || extra?.prMerged === true) return false;
    return true;
  }
  return reason === filter;
}

/**
 * Multi-select OR over type filters. Empty means all.
 */
export function matchesAnyTypeFilter(
  reason: string,
  subjectType: string | null | undefined,
  filters: string[],
  extra?: { prMerged?: boolean | null; subjectState?: string | null }
): boolean {
  if (filters.length === 0) return true;
  return filters.some((f) => matchesTypeFilter(reason, subjectType, f, extra));
}

export interface QuickSelectItem {
  id: string;
  reason: string;
  subject: string;
  subjectType?: string | null;
  subjectState?: string | null;
  prMerged?: boolean | null;
}

/**
 * The rows a quick select picks.
 *
 * The three special reasons read the item's own state rather than its
 * reason, and everything else matches on the reason.
 */
export function selectByQuickFilter(
  items: QuickSelectItem[],
  reason: string
): string[] {
  if (reason === "release") {
    return items
      .filter((item) =>
        isReleaseItem({
          reason: item.reason,
          subject: item.subject,
          subjectType: item.subjectType ?? null,
        })
      )
      .map((item) => item.id);
  }
  if (reason === "merged") {
    return items
      .filter((item) =>
        isMergedItem({ reason: item.reason, prMerged: item.prMerged ?? false })
      )
      .map((item) => item.id);
  }
  if (reason === "closed") {
    return items
      .filter((item) =>
        isClosedItem({
          reason: item.reason,
          prMerged: item.prMerged ?? false,
          subjectState: item.subjectState ?? null,
        })
      )
      .map((item) => item.id);
  }
  return items.filter((item) => item.reason === reason).map((item) => item.id);
}

const DAY = 24 * 60 * 60 * 1000;

export function startOfYear(now: number): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), 0, 1).getTime();
}

/**
 * The creation times an age bucket covers: at or after `since` and before
 * `before`, each bound only when set. The inbox query turns the same bounds
 * into SQL, so the two can never disagree.
 */
export function ageBounds(age: AgeFilter, now: number): { since?: number; before?: number } {
  switch (age) {
    case "all":
      return {};
    case "older":
      return { before: now - 365 * DAY };
    case "year":
      return { since: startOfYear(now) };
    case "24h":
      return { since: now - DAY };
    case "48h":
      return { since: now - 2 * DAY };
    case "7d":
      return { since: now - 7 * DAY };
    case "14d":
      return { since: now - 14 * DAY };
    case "30d":
      return { since: now - 30 * DAY };
  }
}

export function matchAge(createdAt: number, now: number, age: AgeFilter): boolean {
  const { since, before } = ageBounds(age, now);
  return (since === undefined || createdAt >= since) && (before === undefined || createdAt < before);
}

/**
 * Multi-select OR over age buckets. Empty means all time.
 */
export function matchAnyAge(createdAt: number, now: number, ages: AgeFilter[]): boolean {
  if (ages.length === 0) return true;
  return ages.some((a) => matchAge(createdAt, now, a));
}
