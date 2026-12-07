import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "@/db/schema";
import { syncState } from "@/db/schema";
import { ensureSchema } from "@/db/ensure-schema";
import { resolveDatabasePath } from "@/lib/config";
import { seedDatabase } from "@/lib/seed";
import { nowMs } from "@/lib/clock";

/**
 * Resets the isolated end-to-end database.
 *
 * The tables are dropped and recreated in place. The file is never unlinked:
 * the running application server holds an open handle to it, and unlinking
 * would leave the server reading the old inode and serving stale data.
 *
 * The path is required, and it must never be the application's own database.
 */
const path = process.env.GHN_DB_PATH;
if (!path) {
  throw new Error("GHN_DB_PATH is required");
}

// The end-to-end suite must never touch the application's own database.
// Both sides are resolved before they are compared, so a relative path or a
// redundant segment cannot slip past the guard.
const resolved = resolveDatabasePath({
  env: { ...process.env, GHN_DB_PATH: path },
});
const configured = resolveDatabasePath({
  env: { ...process.env, GHN_DB_PATH: undefined },
});
if (resolved === configured) {
  throw new Error(
    "GHN_DB_PATH points at the application's own database. The end-to-end suite must never touch it."
  );
}

mkdirSync(dirname(path), { recursive: true });
const sqlite = new Database(path, { create: true });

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

const db = drizzle(sqlite, { schema });
const result = await seedDatabase(nowMs(), db);

// The one-shot prune removes the repositories that have no notifications.
// In a seeded database that would delete every repository, and the sync
// would then recreate them all with a weekly rhythm, which collapses the
// whole inbox. Marking the prune as done keeps the seeded rhythm intact, so
// a sync against the stand-in leaves the dataset unchanged.
db.insert(syncState)
  .values({ key: "seedReposPruned", value: "1" })
  .onConflictDoUpdate({ target: syncState.key, set: { value: "1" } })
  .run();

// Pagination checks need an inbox longer than one 200-row page. These rows
// go to the immediate acme/web repository and are older than every seeded
// row, so the seeded list order stays as it is. Their ids do not start with
// "n_", so the first sync's seed cleanup leaves them alone.
const extraRows = Number.parseInt(process.env.GHN_E2E_EXTRA_ROWS ?? "0", 10) || 0;
if (extraRows > 0) {
  const oldest = nowMs() - 1000 * 24 * 60 * 60 * 1000;
  const rows = Array.from({ length: extraRows }, (_, i) => ({
    id: `p_${String(i).padStart(3, "0")}`,
    repositoryId: "acme--web",
    subject: `Paged item ${i}`,
    subjectType: "Issue",
    subjectState: "open",
    reason: "subscribed",
    createdAt: oldest - i * 60_000,
    sourceUrl: `https://github.com/acme/web/issues/${5000 + i}`,
  }));
  for (let i = 0; i < rows.length; i += 200) {
    db.insert(schema.notifications).values(rows.slice(i, i + 200)).run();
  }
}

console.log(JSON.stringify({ path, ...result, extraRows }));
sqlite.close();
