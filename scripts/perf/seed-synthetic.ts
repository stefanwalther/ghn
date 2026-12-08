/**
 * Synthetic offline databases for the performance harness.
 *
 * Usage: bun run scripts/perf/seed-synthetic.ts [--scale medium|large|xlarge] [--out <path>]
 *
 * The everyday seed holds 200 items, which is too small to show the costs
 * that matter at 2,000 or 10,000 notifications. These datasets reproduce
 * those sizes. Like the everyday seed, every value is derived from the
 * item's index and a frozen instant, so two runs are byte-identical and
 * every count is exact.
 *
 * The database is always written under the system temp directory. The
 * script refuses any other path, so it can never overwrite the real inbox.
 */
import { mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { notifications, repositories, syncState } from "@/db/schema";
import type { Db } from "@/db/client";
import type { NewNotification, NewRepository } from "@/db/schema";
import type { Rhythm } from "@/lib/digest";
import { repoIdForFullName } from "@/lib/sync";

/** The instant every synthetic timestamp is relative to. */
export const PERF_NOW = Date.parse("2026-01-15T12:00:00Z");

export type PerfScale = "medium" | "large" | "xlarge";

export interface ScaleSpec {
  /** Stored notifications, none of them done. */
  notifications: number;
  /** Notifications the default inbox view shows in the main flow. */
  mainFlow: number;
  repos: number;
}

export const PERF_SCALES: Record<PerfScale, ScaleSpec> = {
  medium: { notifications: 400, mainFlow: 340, repos: 60 },
  large: { notifications: 2_000, mainFlow: 1_700, repos: 200 },
  xlarge: { notifications: 10_000, mainFlow: 8_500, repos: 200 },
};

export function isPerfScale(value: string): value is PerfScale {
  return Object.hasOwn(PERF_SCALES, value);
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/**
 * Where a repository's items land in the default view. Immediate and due
 * digest repositories feed the main flow. Repositories whose digest is not
 * due yet, and snoozed repositories, collapse into the quiet section.
 */
type Placement = "immediate" | "due-digest" | "waiting-digest" | "snoozed";

const DIGEST_RHYTHMS: Exclude<Rhythm, "immediate">[] = ["weekly", "biweekly", "monthly"];

const ORGS = ["acme", "globex", "initech", "umbrella", "hooli", "vandelay", "stark", "wayne"];

const SUBJECTS = [
  "Fix flaky login redirect",
  "Bump dependency range",
  "Add empty state for inbox",
  "CI failed on main",
  "Review requested on auth refactor",
  "Docs update for digest settings",
  "Handle rate-limit retry",
  "Dark mode contrast fix",
  "Keyboard focus audit",
  "Release pipeline failed on main",
  "chore(deps): bump sonner from 2.0.7 to 2.0.8",
  "feat(api): paginate the search endpoint for large result sets",
];

const REASONS = [
  "mention",
  "review_requested",
  "subscribed",
  "assign",
  "ci_activity",
  "author",
  "comment",
  "state_change",
] as const;

type SubjectType = "PullRequest" | "Issue" | "Release" | "CheckSuite" | "Discussion";
const SUBJECT_TYPES: SubjectType[] = [
  "PullRequest",
  "Issue",
  "PullRequest",
  "Issue",
  "Release",
  "CheckSuite",
  "Discussion",
];

export interface SyntheticRepo extends NewRepository {
  id: string;
  fullName: string;
  placement: Placement;
}

export interface SyntheticItem {
  id: string;
  repositoryId: string;
  repoFullName: string;
  number: number;
  subject: string;
  subjectType: SubjectType;
  subjectState: "open" | "closed" | null;
  prMerged: boolean;
  reason: string;
  createdAt: number;
  isRead: boolean;
  sourceUrl: string;
  /** True when the default view shows the item in the main flow. */
  main: boolean;
}

export interface SyntheticDataset {
  spec: ScaleSpec;
  now: number;
  repos: SyntheticRepo[];
  items: SyntheticItem[];
}

function placementFor(index: number, mainRepos: number, waitingRepos: number): Placement {
  if (index < mainRepos) return index % 3 === 2 ? "due-digest" : "immediate";
  return index - mainRepos < waitingRepos ? "waiting-digest" : "snoozed";
}

function buildRepos(spec: ScaleSpec, now: number): SyntheticRepo[] {
  // A fifth of the repositories hold the collapsed items, split between a
  // digest that is not due yet and a snooze.
  const quietRepos = Math.max(2, Math.round(spec.repos * 0.2));
  const mainRepos = spec.repos - quietRepos;
  const waitingRepos = Math.ceil(quietRepos / 2);
  const repos: SyntheticRepo[] = [];
  for (let index = 0; index < spec.repos; index += 1) {
    const placement = placementFor(index, mainRepos, waitingRepos);
    const fullName = `${ORGS[index % ORGS.length]}/service-${String(index).padStart(3, "0")}`;
    const digest = DIGEST_RHYTHMS[index % DIGEST_RHYTHMS.length]!;
    const rhythm: Rhythm =
      placement === "due-digest" || placement === "waiting-digest" ? digest : "immediate";
    repos.push({
      id: repoIdForFullName(fullName),
      fullName,
      placement,
      ownership: index % 4 === 0 ? "owned" : "watched",
      rhythm,
      lastPromotedAt: rhythm === "immediate" ? null : now - 9 * DAY,
      nextDueAt:
        placement === "due-digest"
          ? now - 2 * DAY - (index % 5) * HOUR
          : placement === "waiting-digest"
            ? now + 3 * DAY + (index % 5) * HOUR
            : null,
      snoozedUntil: placement === "snoozed" ? now + 2 * DAY + (index % 7) * HOUR : null,
      pinned: index % 25 === 0 ? 1 : 0,
      unreachable: 0,
      createdAt: now - 400 * DAY,
    });
  }
  return repos;
}

/**
 * Spreads the ages over about thirteen months, so every age filter has a
 * population. A multiplicative step scatters neighbours across the range
 * instead of sorting the dataset by index.
 */
function ageHours(index: number): number {
  return 1 + ((index * 7_919) % (395 * 24));
}

/** The dataset for a named scale, or for any custom size. */
export function buildSyntheticDataset(
  scale: PerfScale | ScaleSpec,
  now: number = PERF_NOW
): SyntheticDataset {
  const spec = typeof scale === "string" ? PERF_SCALES[scale] : scale;
  const repos = buildRepos(spec, now);
  const mainRepos = repos.filter((r) => r.placement === "immediate" || r.placement === "due-digest");
  const quietRepos = repos.filter((r) => !mainRepos.includes(r));
  const numbers = new Map<string, number>();
  const items: SyntheticItem[] = [];
  let mainSoFar = 0;
  let quietSoFar = 0;

  for (let index = 0; index < spec.notifications; index += 1) {
    // Every seventh slot is a collapsed item until the quiet share is used
    // up, so main and quiet items interleave instead of forming two blocks.
    const quietLeft = spec.notifications - spec.mainFlow - quietSoFar;
    const mainLeft = spec.mainFlow - mainSoFar;
    const main = quietLeft === 0 || (mainLeft > 0 && index % 7 !== 3);
    const pool = main ? mainRepos : quietRepos;
    const repo = pool[(main ? mainSoFar : quietSoFar) % pool.length]!;
    if (main) mainSoFar += 1;
    else quietSoFar += 1;
    const number = (numbers.get(repo.id) ?? 0) + 1;
    numbers.set(repo.id, number);

    const subjectType = SUBJECT_TYPES[index % SUBJECT_TYPES.length]!;
    const prMerged = subjectType === "PullRequest" && index % 5 === 0;
    const subjectState =
      subjectType === "PullRequest" || subjectType === "Issue"
        ? prMerged || index % 4 === 0
          ? "closed"
          : "open"
        : null;
    const webKind =
      subjectType === "PullRequest"
        ? "pull"
        : subjectType === "Release"
          ? "releases/tag/v1." + number
          : subjectType === "CheckSuite"
            ? "actions"
            : subjectType === "Discussion"
              ? "discussions"
              : "issues";
    items.push({
      // Thread-like numeric ids. The application treats an "n_" prefix as
      // the everyday seed and deletes those rows on the first live sync.
      id: String(9_000_000_000 + index),
      repositoryId: repo.id,
      repoFullName: repo.fullName,
      number,
      subject: `${SUBJECTS[index % SUBJECTS.length]} (${index})`,
      subjectType,
      subjectState,
      prMerged,
      reason: REASONS[index % REASONS.length]!,
      createdAt: now - ageHours(index) * HOUR - (index % 60) * 1000,
      isRead: index % 3 === 0,
      sourceUrl:
        subjectType === "Release" || subjectType === "CheckSuite"
          ? `https://github.com/${repo.fullName}/${webKind}`
          : `https://github.com/${repo.fullName}/${webKind}/${number}`,
      main,
    });
  }
  return { spec, now, repos, items };
}

/** The subject API path of an item, relative to the API base, or null. */
export function syntheticSubjectPath(item: SyntheticItem): string | null {
  if (item.subjectType === "PullRequest") return `/repos/${item.repoFullName}/pulls/${item.number}`;
  if (item.subjectType === "Issue") return `/repos/${item.repoFullName}/issues/${item.number}`;
  return null;
}

/** The dataset in the shape GitHub's notifications API returns it. */
export function syntheticThreads(dataset: SyntheticDataset, apiBase: string) {
  return dataset.items.map((item) => {
    const owner = item.repoFullName.split("/")[0] ?? "";
    const path = syntheticSubjectPath(item);
    return {
      id: item.id,
      unread: !item.isRead,
      reason: item.reason,
      updated_at: new Date(item.createdAt).toISOString(),
      subject: { title: item.subject, type: item.subjectType, url: path ? `${apiBase}${path}` : "" },
      repository: {
        full_name: item.repoFullName,
        html_url: `https://github.com/${item.repoFullName}`,
        owner: { login: owner },
      },
      url: `${apiBase}/notifications/threads/${item.id}`,
    };
  });
}

/** Per-item subject payloads, so a sync against the stand-in keeps the state. */
export function syntheticSubjects(dataset: SyntheticDataset): Map<string, unknown> {
  const subjects = new Map<string, unknown>();
  for (const item of dataset.items) {
    const path = syntheticSubjectPath(item);
    if (!path) continue;
    subjects.set(path, {
      title: item.subject,
      body: `Synthetic body for item ${item.id}.\n\n- one\n- two\n\n\`code\``,
      state: item.subjectState ?? "open",
      draft: false,
      merged: item.prMerged,
      user: { login: "octo" },
      html_url: item.sourceUrl,
      head: { sha: "0123456789abcdef0123456789abcdef01234567" },
    });
  }
  return subjects;
}

/** Rows per insert statement, well below SQLite's bound-parameter limit. */
const INSERT_CHUNK = 400;

/** The repository row of a synthetic repo: `placement` describes the dataset, not a column. */
function omitPlacement(repo: SyntheticRepo): NewRepository {
  const row: Partial<SyntheticRepo> = { ...repo };
  delete row.placement;
  return row as NewRepository;
}

/**
 * Replaces the notifications and repositories with the dataset. The sync
 * bookkeeping marks the data as just synced and the one-shot prune as done,
 * so a sync against a matching stand-in leaves the dataset unchanged.
 */
export async function seedSynthetic(db: Db, dataset: SyntheticDataset): Promise<void> {
  await db.delete(notifications);
  await db.delete(repositories);
  for (let start = 0; start < dataset.repos.length; start += INSERT_CHUNK) {
    const rows: NewRepository[] = dataset.repos
      .slice(start, start + INSERT_CHUNK)
      .map((repo) => omitPlacement(repo));
    await db.insert(repositories).values(rows);
  }
  for (let start = 0; start < dataset.items.length; start += INSERT_CHUNK) {
    const rows: NewNotification[] = dataset.items.slice(start, start + INSERT_CHUNK).map((item) => ({
      id: item.id,
      repositoryId: item.repositoryId,
      subject: item.subject,
      subjectType: item.subjectType,
      subjectState: item.subjectState,
      reason: item.reason,
      prMerged: item.prMerged ? 1 : 0,
      createdAt: item.createdAt,
      // Already resolved, so a sync never re-fetches every subject.
      githubUpdatedAt: item.createdAt,
      isRead: item.isRead ? 1 : 0,
      isDone: 0,
      localUnread: 0,
      sourceUrl: item.sourceUrl,
    }));
    await db.insert(notifications).values(rows);
  }
  for (const [key, value] of [
    ["seedReposPruned", "1"],
    ["lastSyncAt", String(dataset.now)],
    ["pollIntervalSecs", "60"],
  ] as const) {
    await db
      .insert(syncState)
      .values({ key, value })
      .onConflictDoUpdate({ target: syncState.key, set: { value } });
  }
}

/** The perf scratch directory, resolved so symlinked temp dirs compare equal. */
export function perfScratchDir(): string {
  return join(realpathSync(tmpdir()), "ghn-perf");
}

/**
 * Throws unless the path sits inside the system temp directory, checked
 * before anything is created and again once symlinks are resolved.
 */
export function assertScratchPath(path: string): string {
  const absolute = resolve(path);
  const roots = [resolve(tmpdir()), realpathSync(tmpdir())];
  const inside = (candidate: string) => roots.some((root) => candidate.startsWith(root + sep));
  if (!inside(absolute)) {
    throw new Error(`refusing to write a synthetic database outside ${roots[1]}: ${absolute}`);
  }
  mkdirSync(dirname(absolute), { recursive: true });
  const real = join(realpathSync(dirname(absolute)), basename(absolute));
  if (!inside(real)) {
    throw new Error(`refusing to write a synthetic database outside ${roots[1]}: ${real}`);
  }
  return real;
}

function parseArgs(argv: string[]): { scale: PerfScale; out: string | null } {
  let scale: PerfScale = "large";
  let out: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : argv[i + 1];
    if (arg.startsWith("--scale")) {
      if (!value || !isPerfScale(value)) throw new Error(`unknown scale: ${value ?? ""}`);
      scale = value;
      if (!arg.includes("=")) i += 1;
    } else if (arg.startsWith("--out")) {
      if (!value) throw new Error("--out needs a path");
      out = value;
      if (!arg.includes("=")) i += 1;
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return { scale, out };
}

/** Writes a fresh synthetic database and returns its path. Bun only. */
export async function writeSyntheticDatabase(scale: PerfScale, out?: string | null): Promise<string> {
  const path = assertScratchPath(out ?? join(perfScratchDir(), `${scale}.db`));
  const { Database } = await import("bun:sqlite");
  const { drizzle } = await import("drizzle-orm/bun-sqlite");
  const schema = await import("@/db/schema");
  const { ensureSchema } = await import("@/db/ensure-schema");
  const sqlite = new Database(path, { create: true });
  try {
    for (const table of [
      "writeback_queue",
      "contribution_days",
      "muted_subjects",
      "sync_state",
      "notifications",
      "repositories",
    ]) {
      sqlite.exec(`DROP TABLE IF EXISTS ${table}`);
    }
    ensureSchema(sqlite);
    sqlite.exec("PRAGMA journal_mode = WAL;");
    const db = drizzle(sqlite, { schema }) as unknown as Db;
    await seedSynthetic(db, buildSyntheticDataset(scale));
  } finally {
    sqlite.close();
  }
  return path;
}

if (import.meta.main) {
  const { scale, out } = parseArgs(process.argv.slice(2));
  const path = await writeSyntheticDatabase(scale, out);
  const spec = PERF_SCALES[scale];
  console.log(JSON.stringify({ path, scale, ...spec }));
}
