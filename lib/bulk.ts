import { AGE_FILTERS, type AgeFilter, type ResolvedCategory } from "@/lib/filters";
import type { StateFilter } from "@/lib/view-state";

const ACTIONS = new Set(["done", "unread", "read", "unsubscribe", "undo"]);
const VALID_STATES = new Set<string>(["unread", "done"]);
const VALID_AGES = new Set<string>(AGE_FILTERS.map((a) => a.value));
const VALID_SWEEP_CATEGORIES = new Set<string>(["release", "merged", "closed"]);
const DEFAULT_SWEEP_DELAY_MS = 10_000;
const MAX_SWEEP_DELAY_MS = 15_000;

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
  remote?: string | null;
}

/**
 * Batches larger than this ask for confirmation before Done, and are the
 * only id-list batches whose background push is announced. Smaller ones are
 * routine keyboard triage and stay quiet.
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

export type ValidatedBulkReposInput =
  | ({ ok: true; repositoryIds: string[]; action: "done" | "read" } & BulkRepoScope)
  | { ok: false; status: number };

/** The optional filter fields of a repo-scoped bulk request, as sent. */
export interface BulkRepoScopeInput {
  states?: unknown;
  types?: unknown;
  ages?: unknown;
}

/**
 * Validates the optional state, type and age scope of a repo bulk action.
 * Returns null when a field is malformed. An omitted field, "all" and the
 * both-states set leave that dimension unscoped.
 */
export function parseBulkRepoScope(filters?: BulkRepoScopeInput): BulkRepoScope | null {
  const scope: BulkRepoScope = {};
  if (filters?.states !== undefined) {
    if (!Array.isArray(filters.states) || filters.states.length === 0) return null;
    const states: StateFilter[] = [];
    for (const v of filters.states) {
      if (typeof v !== "string" || !VALID_STATES.has(v)) return null;
      if (!states.includes(v as StateFilter)) states.push(v as StateFilter);
    }
    scope.states = states;
  }
  if (filters?.types !== undefined) {
    if (!Array.isArray(filters.types)) return null;
    const types: string[] = [];
    for (const v of filters.types) {
      if (typeof v !== "string" || v.trim().length === 0) return null;
      const trimmed = v.trim();
      if (trimmed !== "all" && !types.includes(trimmed)) types.push(trimmed);
    }
    if (types.length > 0) scope.types = types;
  }
  if (filters?.ages !== undefined) {
    if (!Array.isArray(filters.ages)) return null;
    let hasAll = false;
    const ages: AgeFilter[] = [];
    for (const v of filters.ages) {
      if (typeof v !== "string" || !VALID_AGES.has(v)) return null;
      if (v === "all") hasAll = true;
      else if (!ages.includes(v as AgeFilter)) ages.push(v as AgeFilter);
    }
    if (!hasAll && ages.length > 0) scope.ages = ages;
  }
  return scope;
}

/** Validation for repo-scoped bulk actions: { repositoryId, action, states?, types?, ages? }. */
export function validateBulkRepoInput(
  repositoryId: unknown,
  action: unknown,
  filters?: BulkRepoScopeInput
): ValidatedBulkRepoInput {
  if (
    typeof repositoryId !== "string" ||
    repositoryId.length === 0 ||
    (action !== "done" && action !== "read")
  ) {
    return { ok: false, status: 400 };
  }
  const scope = parseBulkRepoScope(filters);
  if (!scope) return { ok: false, status: 400 };
  return { ok: true, repositoryId, action, ...scope };
}

/**
 * Validation for multi-repository bulk actions:
 * { repositoryIds, action, states?, types?, ages? }. Keeps the first
 * occurrence of each non-empty id; the scope applies to every repository.
 */
export function validateBulkReposInput(
  repositoryIds: unknown,
  action: unknown,
  filters?: BulkRepoScopeInput
): ValidatedBulkReposInput {
  if (!Array.isArray(repositoryIds) || (action !== "done" && action !== "read")) {
    return { ok: false, status: 400 };
  }
  const clean = [
    ...new Set(repositoryIds.filter((v): v is string => typeof v === "string" && v.length > 0)),
  ];
  if (clean.length === 0) return { ok: false, status: 400 };
  const scope = parseBulkRepoScope(filters);
  if (!scope) return { ok: false, status: 400 };
  return { ok: true, repositoryIds: clean, action, ...scope };
}

export type ValidatedSweepInput =
  | {
      ok: true;
      categories: ResolvedCategory[];
      repos: string[];
      types?: string[];
      ages?: AgeFilter[];
      excludeIds: string[];
      delayMs: number;
    }
  | { ok: false; status: number };

/**
 * Validates a resolved-tray sweep request:
 * `{ sweep: true, categories, repos?, types?, ages?, excludeIds?, delayMs? }`.
 */
export function validateSweepInput(body: Record<string, unknown>): ValidatedSweepInput {
  if (body.sweep !== true || !Array.isArray(body.categories)) {
    return { ok: false, status: 400 };
  }
  const categories: ResolvedCategory[] = [];
  for (const raw of body.categories) {
    if (typeof raw !== "string" || !VALID_SWEEP_CATEGORIES.has(raw)) {
      return { ok: false, status: 400 };
    }
    if (!categories.includes(raw as ResolvedCategory)) {
      categories.push(raw as ResolvedCategory);
    }
  }
  if (categories.length === 0) return { ok: false, status: 400 };

  const repos: string[] = [];
  if (body.repos !== undefined) {
    if (!Array.isArray(body.repos)) return { ok: false, status: 400 };
    for (const raw of body.repos) {
      if (typeof raw !== "string" || raw.trim().length === 0) {
        return { ok: false, status: 400 };
      }
      const trimmed = raw.trim();
      if (trimmed !== "all" && !repos.includes(trimmed)) repos.push(trimmed);
    }
  }

  const excludeIds: string[] = [];
  if (body.excludeIds !== undefined) {
    if (!Array.isArray(body.excludeIds)) return { ok: false, status: 400 };
    for (const raw of body.excludeIds) {
      if (typeof raw !== "string" || raw.length === 0) return { ok: false, status: 400 };
      if (!excludeIds.includes(raw)) excludeIds.push(raw);
    }
  }

  let delayMs = DEFAULT_SWEEP_DELAY_MS;
  if (body.delayMs !== undefined) {
    if (typeof body.delayMs !== "number" || !Number.isFinite(body.delayMs) || body.delayMs < 0) {
      return { ok: false, status: 400 };
    }
    delayMs = Math.min(MAX_SWEEP_DELAY_MS, Math.round(body.delayMs));
  }

  const scope = parseBulkRepoScope({
    types: body.types,
    ages: body.ages,
  });
  if (!scope) return { ok: false, status: 400 };

  return {
    ok: true,
    categories,
    repos,
    types: scope.types,
    ages: scope.ages,
    excludeIds,
    delayMs,
  };
}

function bulkActionLabel(action: string): string {
  if (action === "done") return "marked done";
  if (action === "read") return "marked read";
  if (action === "unread") return "marked unread";
  if (action === "unsubscribe") return "unsubscribed";
  return action;
}

/**
 * Notice for an id-list bulk. Every remote-backed action commits locally and
 * pushes in the background; only batches over the confirmation threshold
 * are announced. A push that fails later surfaces through the persistent
 * queued banner instead.
 */
export function describeBulkResult(action: string, outcome: BulkOutcome): string | null {
  if (outcome.remote !== "background") return null;
  if (outcome.updated <= BULK_CONFIRM_THRESHOLD) return null;
  return `${outcome.updated} ${bulkActionLabel(action)}, syncing to GitHub in background.`;
}

/**
 * Notice for a repo-wide done or read. It stays quiet for a routine action
 * whose rows were all on screen, and otherwise spells out how many of the
 * rows were not visible, so a total larger than what left the screen does
 * not look wrong.
 */
export function describeRepoActionResult(
  action: "done" | "read",
  outcome: { updated: number; visible: number }
): string | null {
  const { updated, visible } = outcome;
  if (updated <= 0) return null;
  const quiet = Math.max(0, updated - visible);
  if (updated <= BULK_CONFIRM_THRESHOLD && quiet === 0) return null;
  const label = bulkActionLabel(action);
  return quiet > 0
    ? `${updated} ${label} (${updated - quiet} visible + ${quiet} quiet), syncing to GitHub in background.`
    : `${updated} ${label}, syncing to GitHub in background.`;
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
  /** Rows of the repositories that were on screen. */
  visible: number;
  /** Items in the quiet digest, which the user never saw in the list. */
  hiddenPending: number;
}

/**
 * Notice for a repo-wide done. A routine done that cleared quiet digest
 * items says so, because those rows were never visible to triage. Larger
 * ones use the repo summary with its visible and quiet split.
 */
export function describeRepoDoneResult(
  repoName: string,
  outcome: RepoDoneOutcome
): string | null {
  if (outcome.hiddenPending <= 0 || outcome.updated > BULK_CONFIRM_THRESHOLD) {
    return describeRepoActionResult("done", outcome);
  }
  const cleared =
    outcome.hiddenPending === 1
      ? "1 hidden pending item"
      : `${outcome.hiddenPending} hidden pending items`;
  return `${repoName} marked done, including ${cleared}.`;
}
