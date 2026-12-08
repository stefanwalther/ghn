import type { InboxItem } from "@/components/inbox/notification-list";
import { matchAnyAge, matchesAnyTypeFilter, type AgeFilter } from "./filters";
import type { InboxFilters, StateFilter } from "./view-state";

/**
 * The slice of a repository that a repo done or read acts on: the inbox's
 * state, type and age filters at the moment the action was asked for. The
 * repository filter is not part of it, because the action names its
 * repositories itself.
 */
export type RepoBulkFilterScope = Pick<InboxFilters, "states" | "types" | "ages">;

function normalizeBulkStates(states: readonly StateFilter[]): StateFilter[] {
  if (states.length === 0 || (states.includes("unread") && states.includes("done"))) {
    return ["done", "unread"];
  }
  return [...new Set(states)].sort();
}

function normalizeBulkValues<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values.filter((v) => v !== "all"))].sort();
}

/** True when a repo bulk scope narrows by at least one concrete age bucket. */
export function hasRepoBulkAgeScope(scope: RepoBulkFilterScope): boolean {
  return normalizeBulkValues(scope.ages).length > 0;
}

/** True when two repo bulk filter scopes target the exact same slice of rows. */
export function sameRepoBulkScope(a: RepoBulkFilterScope, b: RepoBulkFilterScope): boolean {
  const sa = normalizeBulkStates(a.states);
  const sb = normalizeBulkStates(b.states);
  if (sa.length !== sb.length || sa.some((v, i) => v !== sb[i])) return false;
  const ta = normalizeBulkValues(a.types);
  const tb = normalizeBulkValues(b.types);
  if (ta.length !== tb.length || ta.some((v, i) => v !== tb[i])) return false;
  const aa = normalizeBulkValues(a.ages);
  const ab = normalizeBulkValues(b.ages);
  return aa.length === ab.length && aa.every((v, i) => v === ab[i]);
}

function matchesTypeAndAge(item: InboxItem, scope: RepoBulkFilterScope, now: number): boolean {
  return (
    matchesAnyTypeFilter(item.reason, item.subjectType ?? null, scope.types, {
      prMerged: item.prMerged ?? false,
      subjectState: item.subjectState ?? null,
    }) && matchAnyAge(item.createdAt, now, scope.ages)
  );
}

/** True when an inbox row would be marked done by a repo-scoped done request. */
export function matchesRepoDoneScope(
  item: InboxItem,
  scope: RepoBulkFilterScope,
  now: number
): boolean {
  if (item.isDone !== 0) return false;
  if (scope.states.length > 0 && !scope.states.includes("unread")) return false;
  return matchesTypeAndAge(item, scope, now);
}

/** True when an inbox row would be marked read by a repo-scoped read request. */
export function matchesRepoReadScope(
  item: InboxItem,
  scope: RepoBulkFilterScope,
  now: number
): boolean {
  if (item.isRead !== 0) return false;
  const unread = scope.states.length === 0 || scope.states.includes("unread");
  const done = scope.states.length === 0 || scope.states.includes("done");
  if (!(unread && done) && (done ? item.isDone !== 1 : item.isDone !== 0)) return false;
  return matchesTypeAndAge(item, scope, now);
}

/**
 * The request body of a repo done or read. A scope field that selects
 * everything is left out, so the server reads it as unscoped.
 */
export function buildRepoBulkBody(
  repositoryIds: string[],
  action: "done" | "read",
  scope: RepoBulkFilterScope
) {
  const body: {
    repositoryIds: string[];
    action: "done" | "read";
    states?: StateFilter[];
    types?: string[];
    ages?: AgeFilter[];
  } = { repositoryIds, action };
  const allStates = scope.states.includes("unread") && scope.states.includes("done");
  if (!allStates && scope.states.length > 0) body.states = scope.states;
  if (scope.types.length > 0) body.types = scope.types;
  if (scope.ages.length > 0) body.ages = scope.ages;
  return body;
}
