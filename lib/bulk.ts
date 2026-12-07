import { AGE_FILTERS, type AgeFilter } from "@/lib/filters";
import type { StateFilter } from "@/lib/view-state";

const ACTIONS = new Set(["done", "unread", "read", "unsubscribe"]);
const VALID_STATES = new Set<string>(["unread", "done"]);
const VALID_AGES = new Set<string>(AGE_FILTERS.map((a) => a.value));

export function validateBulkInput(
  ids: unknown,
  action: unknown
): { ok: true; ids: string[]; action: string } | { ok: false; status: number } {
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    typeof action !== "string" ||
    !ACTIONS.has(action)
  ) {
    return { ok: false, status: 400 };
  }
  const cleanIds = [...new Set(ids.filter((v): v is string => typeof v === "string"))];
  if (cleanIds.length === 0) return { ok: false, status: 400 };
  return { ok: true, ids: cleanIds, action };
}

export interface BulkOutcome {
  updated: number;
  queued: number;
  error?: string | null;
  remote?: string | null;
}

/**
 * Shared thresholds: small bulks stay strongly consistent (remote awaited on
 * the request), large bulks go local-first with background write-back. The
 * same cutoff gates the destructive confirm dialog so one number explains
 * both behaviors.
 */
export const BULK_CONFIRM_THRESHOLD = 25;

export interface BulkRepoScope {
  states?: StateFilter[];
  types?: string[];
  ages?: AgeFilter[];
}

export type ValidatedBulkRepoInput =
  | ({ ok: true; repositoryId: string; action: "done" | "read" } & BulkRepoScope)
  | { ok: false; status: number };

/** Validation for repo-scoped bulk actions: { repositoryId, action, states?, types?, ages? }. */
export function validateBulkRepoInput(
  repositoryId: unknown,
  action: unknown,
  filters?: { states?: unknown; types?: unknown; ages?: unknown }
): ValidatedBulkRepoInput {
  if (
    typeof repositoryId !== "string" ||
    repositoryId.length === 0 ||
    (action !== "done" && action !== "read")
  ) {
    return { ok: false, status: 400 };
  }
  const result: { ok: true; repositoryId: string; action: "done" | "read" } & BulkRepoScope = {
    ok: true,
    repositoryId,
    action,
  };
  if (filters?.states !== undefined) {
    if (!Array.isArray(filters.states) || filters.states.length === 0) {
      return { ok: false, status: 400 };
    }
    const states: StateFilter[] = [];
    for (const v of filters.states) {
      if (typeof v !== "string" || !VALID_STATES.has(v)) {
        return { ok: false, status: 400 };
      }
      if (!states.includes(v as StateFilter)) states.push(v as StateFilter);
    }
    result.states = states;
  }
  if (filters?.types !== undefined) {
    if (!Array.isArray(filters.types)) {
      return { ok: false, status: 400 };
    }
    const types: string[] = [];
    for (const v of filters.types) {
      if (typeof v !== "string" || v.trim().length === 0) {
        return { ok: false, status: 400 };
      }
      const trimmed = v.trim();
      if (trimmed !== "all" && !types.includes(trimmed)) types.push(trimmed);
    }
    if (types.length > 0) result.types = types;
  }
  if (filters?.ages !== undefined) {
    if (!Array.isArray(filters.ages)) {
      return { ok: false, status: 400 };
    }
    let hasAll = false;
    const ages: AgeFilter[] = [];
    for (const v of filters.ages) {
      if (typeof v !== "string" || !VALID_AGES.has(v)) {
        return { ok: false, status: 400 };
      }
      if (v === "all") hasAll = true;
      else if (!ages.includes(v as AgeFilter)) ages.push(v as AgeFilter);
    }
    if (!hasAll && ages.length > 0) result.ages = ages;
  }
  return result;
}

function bulkReasonText(reason: string | null | undefined): string {
  if (reason === "auth") return "GitHub access missing";
  if (reason === "rate_limited") return "GitHub rate limit reached";
  if (reason === "network") return "GitHub unreachable";
  return "GitHub reported an error";
}

function bulkActionLabel(action: string): string {
  if (action === "done") return "marked done";
  if (action === "read") return "marked read";
  if (action === "unread") return "marked unread";
  if (action === "unsubscribe") return "unsubscribed";
  return action;
}

// Human-readable notice for a bulk response that queued write-backs.
// Returns null when everything applied remotely and no notice is needed.
export function describeBulkResult(action: string, outcome: BulkOutcome): string | null {
  if (outcome.remote === "background" && outcome.updated > 0) {
    return (
      `${outcome.updated} ${bulkActionLabel(action)}, ` +
      `syncing to GitHub in background.`
    );
  }
  if (outcome.queued <= 0) return null;
  const reason = bulkReasonText(outcome.error);
  if (outcome.updated > 0) {
    return (
      `Partially applied: ${outcome.updated} ${bulkActionLabel(action)}, ` +
      `${outcome.queued} queued for retry (${reason}).`
    );
  }
  return (
    `${reason}. ${outcome.queued} action(s) queued for retry; ` +
    `items restored until GitHub confirms.`
  );
}

/**
 * Persistent banner copy for unpushed write-backs. Returns null when the
 * queue is empty. Worded to never read as a busy or syncing state: queued
 * means waiting on the remote push, busy means work is in flight.
 */
export function queuedBannerText(depth: number): string | null {
  if (depth <= 0) return null;
  const changes = depth === 1 ? "1 change" : `${depth} changes`;
  return (
    `${changes} waiting for GitHub. ` +
    `Hidden rows stay hidden until the push succeeds.`
  );
}

export interface RepoDoneOutcome {
  updated: number;
  queued: number;
  error?: string | null;
  hiddenPending: number;
}

/**
 * Notice for a repo-wide done. When the repo had hidden pending items the
 * notice must say so, because those rows were never visible to triage.
 * Falls back to the standard bulk wording when nothing was hidden.
 */
export function describeRepoDoneResult(
  repoName: string,
  outcome: RepoDoneOutcome
): string | null {
  if (outcome.hiddenPending <= 0) return describeBulkResult("done", outcome);
  const cleared =
    outcome.hiddenPending === 1
      ? "1 hidden pending item"
      : `${outcome.hiddenPending} hidden pending items`;
  const done = `${repoName} marked done, including ${cleared}.`;
  if (outcome.queued <= 0) return done;
  return `${done} ${outcome.queued} queued for retry (${bulkReasonText(outcome.error)}).`;
}
