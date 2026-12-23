import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { RELEASE_ITEM_SQL } from "./resolved-sql";

export const repositories = sqliteTable("repositories", {
  id: text("id").primaryKey(),
  fullName: text("full_name").notNull().unique(),
  ownership: text("ownership").notNull().$type<"owned" | "watched">(),
  rhythm: text("rhythm")
    .notNull()
    .$type<"immediate" | "weekly" | "biweekly" | "monthly">(),
  lastPromotedAt: integer("last_promoted_at"),
  nextDueAt: integer("next_due_at"),
  snoozedUntil: integer("snoozed_until"),
  pinned: integer("pinned").notNull().default(0),
  unreachable: integer("unreachable").notNull().default(0),
  createdAt: integer("created_at").notNull(),
});

export const notifications = sqliteTable(
  "notifications",
  {
    id: text("id").primaryKey(),
    repositoryId: text("repository_id")
      .notNull()
      .references(() => repositories.id),
    subject: text("subject").notNull(),
    subjectType: text("subject_type"),
    subjectState: text("subject_state"),
    reason: text("reason").notNull(),
    prMerged: integer("pr_merged").notNull().default(0),
    createdAt: integer("created_at").notNull(),
    githubUpdatedAt: integer("github_updated_at"),
    isRead: integer("is_read").notNull().default(0),
    isDone: integer("is_done").notNull().default(0),
    localUnread: integer("local_unread").notNull().default(0),
    sourceUrl: text("source_url").notNull(),
  },
  (t) => ({
    doneCreatedIdx: index("notifications_done_created_idx").on(
      t.isDone,
      sql`${t.createdAt} desc`,
      sql`${t.id} desc`
    ),
    repoDoneCreatedIdx: index("notifications_repo_done_created_idx").on(
      t.repositoryId,
      t.isDone,
      sql`${t.createdAt} desc`,
      sql`${t.id} desc`
    ),
    // The every-state view (and the palette) reads newest first across both.
    createdIdx: index("notifications_created_idx").on(sql`${t.createdAt} desc`, sql`${t.id} desc`),
    // Every column (plus the release-subject expression) the inbox facets read,
    // so counting the whole backlog never touches the table rows.
    facetsIdx: index("notifications_facets_idx").on(
      t.isDone,
      t.repositoryId,
      t.reason,
      t.isRead,
      t.createdAt,
      t.subjectType,
      t.subjectState,
      t.prMerged,
      t.id,
      sql.raw(RELEASE_ITEM_SQL)
    ),
  })
);

export type Repository = typeof repositories.$inferSelect;
export type NewRepository = typeof repositories.$inferInsert;
export type Notification = typeof notifications.$inferSelect;
export type NewNotification = typeof notifications.$inferInsert;

export const syncState = sqliteTable("sync_state", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

export type SyncState = typeof syncState.$inferSelect;

export const writebackQueue = sqliteTable(
  "writeback_queue",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    threadId: text("thread_id").notNull(),
    action: text("action").notNull().$type<"done" | "read" | "unsubscribe">(),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => ({
    threadActionIdx: index("writeback_queue_thread_action_idx").on(t.threadId, t.action),
    createdIdx: index("writeback_queue_created_idx").on(t.createdAt, t.id),
    failedIdx: index("writeback_queue_failed_idx")
      .on(t.id)
      .where(sql`${t.attempts} > 0 OR ${t.lastError} IS NOT NULL`),
  })
);

export type WritebackItem = typeof writebackQueue.$inferSelect;
export type NewWritebackItem = typeof writebackQueue.$inferInsert;

export const mutedSubjects = sqliteTable(
  "muted_subjects",
  {
    repositoryId: text("repository_id").notNull(),
    subject: text("subject").notNull(),
  },
  (t) => ({
    repoSubjectUniq: uniqueIndex("muted_subjects_repo_subject_uniq").on(t.repositoryId, t.subject),
  })
);

export const contributionDays = sqliteTable("contribution_days", {
  date: text("date").primaryKey(),
  count: integer("count").notNull(),
  fetchedAt: integer("fetched_at").notNull(),
});
