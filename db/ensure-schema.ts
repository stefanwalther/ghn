import { RELEASE_ITEM_SQL } from "./resolved-sql";

/**
 * The subset of the SQLite API this module needs.
 *
 * The production client speaks `bun:sqlite` and the test client speaks
 * `node:sqlite`. Both satisfy this shape, so the schema has one definition
 * and the test suite does not have to keep its own copy of the DDL.
 */
export interface SqliteLike {
  exec(sql: string): void;
  query?(sql: string): { all(...params: unknown[]): unknown[] };
  prepare?(sql: string): { all(...params: unknown[]): unknown[] };
}

function queryAll(sqlite: SqliteLike, sql: string, ...params: unknown[]): unknown[] {
  return sqlite.query
    ? sqlite.query(sql).all(...params)
    : sqlite.prepare
      ? sqlite.prepare(sql).all(...params)
      : [];
}

function tableInfo(sqlite: SqliteLike, table: string): string[] {
  return queryAll(sqlite, `PRAGMA table_info(${table})`).map(
    (row) => (row as { name: string }).name
  );
}

function indexSql(sqlite: SqliteLike, name: string): string | null {
  const rows = queryAll(
    sqlite,
    "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?",
    name
  );
  const first = rows[0] as { sql?: unknown } | undefined;
  return typeof first?.sql === "string" ? first.sql : null;
}

function indexExists(sqlite: SqliteLike, name: string): boolean {
  return indexSql(sqlite, name) !== null;
}

/**
 * Per-connection settings, applied on every open.
 *
 * A connection waits up to five seconds for a lock held by another
 * connection instead of failing with SQLITE_BUSY at once. WAL lets reads
 * run while a write is in progress, and NORMAL sync is safe with WAL: a
 * power cut can lose the last commits but never corrupts the file. The wait
 * is set first so the switch to WAL waits for locks too.
 */
/** Default busy wait in milliseconds for SQLite connections. */
export const BUSY_TIMEOUT_MS = 5000;

export function configureConnection(sqlite: SqliteLike): void {
  sqlite.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA synchronous = NORMAL;");
  sqlite.exec("PRAGMA wal_autocheckpoint = 250;");
  sqlite.exec("PRAGMA temp_store = MEMORY;");
}

/**
 * A subject is muted at most once per repository. Databases from before the
 * unique index can hold duplicates, so they are removed in the same
 * transaction that creates the index; once the index exists this is a
 * lookup.
 */
function ensureUniqueMutes(sqlite: SqliteLike): void {
  if (indexExists(sqlite, "muted_subjects_repo_subject_uniq")) return;
  sqlite.exec("BEGIN IMMEDIATE;");
  try {
    sqlite.exec(`
DELETE FROM muted_subjects WHERE rowid NOT IN (
  SELECT MIN(rowid) FROM muted_subjects GROUP BY repository_id, subject
);
CREATE UNIQUE INDEX IF NOT EXISTS muted_subjects_repo_subject_uniq
  ON muted_subjects (repository_id, subject);
`);
    sqlite.exec("COMMIT;");
  } catch (err) {
    sqlite.exec("ROLLBACK;");
    throw err;
  }
}

export function ensureSchema(sqlite: SqliteLike): void {
  configureConnection(sqlite);
  sqlite.exec(`
CREATE TABLE IF NOT EXISTS repositories (
  id TEXT PRIMARY KEY,
  full_name TEXT NOT NULL UNIQUE,
  ownership TEXT NOT NULL,
  rhythm TEXT NOT NULL,
  last_promoted_at INTEGER,
  next_due_at INTEGER,
  created_at INTEGER NOT NULL
);
DROP INDEX IF EXISTS repositories_rhythm_idx;
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id),
  subject TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0,
  is_done INTEGER NOT NULL DEFAULT 0,
  source_url TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS muted_subjects (
  repository_id TEXT NOT NULL,
  subject TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS contribution_days (
  date TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  fetched_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS writeback_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id TEXT NOT NULL,
  action TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS writeback_queue_thread_action_idx
  ON writeback_queue (thread_id, action);
CREATE INDEX IF NOT EXISTS writeback_queue_created_idx
  ON writeback_queue (created_at, id);
CREATE INDEX IF NOT EXISTS writeback_queue_failed_idx
  ON writeback_queue (id) WHERE attempts > 0 OR last_error IS NOT NULL;
`);
  const repoCols = tableInfo(sqlite, "repositories");
  if (!repoCols.includes("snoozed_until")) {
    sqlite.exec("ALTER TABLE repositories ADD COLUMN snoozed_until INTEGER");
  }
  if (!repoCols.includes("unreachable")) {
    sqlite.exec(
      "ALTER TABLE repositories ADD COLUMN unreachable INTEGER NOT NULL DEFAULT 0"
    );
  }
  if (!repoCols.includes("pinned")) {
    sqlite.exec(
      "ALTER TABLE repositories ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0"
    );
  }
  const notifCols = tableInfo(sqlite, "notifications");
  if (!notifCols.includes("subject_type")) {
    sqlite.exec("ALTER TABLE notifications ADD COLUMN subject_type TEXT");
  }
  if (!notifCols.includes("github_updated_at")) {
    sqlite.exec("ALTER TABLE notifications ADD COLUMN github_updated_at INTEGER");
  }
  if (!notifCols.includes("local_unread")) {
    sqlite.exec(
      "ALTER TABLE notifications ADD COLUMN local_unread INTEGER NOT NULL DEFAULT 0"
    );
  }
  if (!notifCols.includes("pr_merged")) {
    sqlite.exec(
      "ALTER TABLE notifications ADD COLUMN pr_merged INTEGER NOT NULL DEFAULT 0"
    );
  }
  if (!notifCols.includes("subject_state")) {
    sqlite.exec("ALTER TABLE notifications ADD COLUMN subject_state TEXT");
  }
  // The inbox reads newest first: by state, by repository, and across both
  // states. The two single-column indexes these replace are prefixes of
  // them. The facets count from one covering index, so they never read the
  // table rows.
  // Recreate the covering facet index when an older database lacks the
  // release-subject expression, so facet aggregation stays table-lookup free.
  const existingFacetSql = indexSql(sqlite, "notifications_facets_idx");
  if (!existingFacetSql || !existingFacetSql.includes("chore(main): release")) {
    sqlite.exec(`
DROP INDEX IF EXISTS notifications_facets_idx;
CREATE INDEX notifications_facets_idx
  ON notifications (is_done, repository_id, reason, is_read, created_at,
    subject_type, subject_state, pr_merged, id, ${RELEASE_ITEM_SQL});
`);
  }
  sqlite.exec(`
CREATE INDEX IF NOT EXISTS notifications_done_created_idx
  ON notifications (is_done, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS notifications_repo_done_created_idx
  ON notifications (repository_id, is_done, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS notifications_created_idx
  ON notifications (created_at DESC, id DESC);
DROP INDEX IF EXISTS notifications_repo_read_idx;
DROP INDEX IF EXISTS notifications_repo_idx;
DROP INDEX IF EXISTS notifications_done_idx;
`);
  ensureUniqueMutes(sqlite);
}
