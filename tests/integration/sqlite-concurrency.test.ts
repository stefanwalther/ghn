import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { eq } from "drizzle-orm";
import { mutedSubjects, notifications, repositories } from "@/db/schema";
import { ensureSchema } from "@/db/ensure-schema";
import { writeTransaction } from "@/db/tx";
import { createDb, type TestDb } from "../support/db-client.node";

/**
 * SQLite under contention.
 *
 * A sync, the inbox reads and a bulk triage can all reach the database at
 * once, and a second process (a benchmark, a second server) can hold the
 * write lock. Every connection waits up to five seconds for a lock instead
 * of failing at once, reads never wait for a writer, and a subject is muted
 * at most once per repository.
 */

let dir: string;
let open: TestDb[] = [];
let holder: ChildProcess | null = null;

function connect(name = "inbox.db"): TestDb {
  const handle = createDb(join(dir, name));
  open.push(handle);
  return handle;
}

function pragma(sqlite: DatabaseSync, name: string): unknown {
  const row = sqlite.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>;
  return Object.values(row)[0];
}

function indexes(sqlite: DatabaseSync, table: string): Array<{ name: string; unique: number }> {
  return sqlite.prepare(`PRAGMA index_list(${table})`).all() as Array<{
    name: string;
    unique: number;
  }>;
}

async function seedRepository(handle: TestDb): Promise<void> {
  await handle.db.insert(repositories).values({
    id: "acme--web",
    fullName: "acme/web",
    ownership: "owned",
    rhythm: "immediate",
    createdAt: 1,
  });
  await handle.db.insert(notifications).values({
    id: "t1",
    repositoryId: "acme--web",
    subject: "Fix the build",
    reason: "subscribed",
    createdAt: 1,
    sourceUrl: "https://github.com/acme/web/pull/1",
  });
}

/**
 * Holds the write lock of `path` from another process for `ms`
 * milliseconds, and resolves once the lock is taken.
 */
function holdWriteLock(path: string, ms: number): Promise<void> {
  const script = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(${JSON.stringify(path)});
    db.exec("BEGIN IMMEDIATE");
    db.exec("UPDATE notifications SET reason = 'held' WHERE id = 't1'");
    process.stdout.write("locked\\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms});
    db.exec("COMMIT");
    db.close();
  `;
  holder = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((resolve, reject) => {
    holder!.stdout!.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("locked")) resolve();
    });
    holder!.once("exit", (code) => {
      if (code !== 0) reject(new Error(`lock holder exited with ${code}`));
    });
  });
}

function holderExited(): Promise<void> {
  return new Promise((resolve) => {
    if (!holder || holder.exitCode !== null) return resolve();
    holder.once("exit", () => resolve());
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ghn-sqlite-"));
});

afterEach(async () => {
  holder?.kill();
  await holderExited();
  holder = null;
  for (const handle of open) handle.close();
  open = [];
  rmSync(dir, { recursive: true, force: true });
});

describe("every connection", () => {
  test("waits five seconds for a lock and syncs in WAL mode", () => {
    const { sqlite } = connect();
    expect(pragma(sqlite, "busy_timeout")).toBe(5000);
    expect(pragma(sqlite, "journal_mode")).toBe("wal");
    // NORMAL is 1. With WAL it never corrupts; a power cut can lose only
    // the last commits.
    expect(pragma(sqlite, "synchronous")).toBe(1);
  });

  test("the inbox order, the repository filters and the facets have their indexes", () => {
    const { sqlite } = connect();
    const names = indexes(sqlite, "notifications").map((i) => i.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "notifications_done_created_idx",
        "notifications_repo_done_created_idx",
        "notifications_created_idx",
        "notifications_facets_idx",
      ])
    );
    // The single-column indexes are prefixes of the composite ones, and the
    // repository read index served a count the facets no longer have.
    expect(names).not.toContain("notifications_repo_idx");
    expect(names).not.toContain("notifications_done_idx");
    expect(names).not.toContain("notifications_repo_read_idx");
  });
});

describe("muted subjects", () => {
  test("duplicates from before the unique index collapse on upgrade", () => {
    const path = join(dir, "old.db");
    const old = new DatabaseSync(path);
    old.exec("CREATE TABLE muted_subjects (repository_id TEXT NOT NULL, subject TEXT NOT NULL)");
    const insert = old.prepare("INSERT INTO muted_subjects VALUES (?, ?)");
    insert.run("acme--web", "CI failed");
    insert.run("acme--web", "CI failed");
    insert.run("acme--web", "CI failed");
    insert.run("acme--web", "Release v2");
    insert.run("acme--api", "CI failed");

    ensureSchema(old);
    // A second open finds the index and leaves the rows alone.
    ensureSchema(old);

    const rows = old
      .prepare("SELECT repository_id, subject FROM muted_subjects ORDER BY 1, 2")
      .all();
    expect(rows).toEqual([
      { repository_id: "acme--api", subject: "CI failed" },
      { repository_id: "acme--web", subject: "CI failed" },
      { repository_id: "acme--web", subject: "Release v2" },
    ]);
    expect(indexes(old, "muted_subjects")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "muted_subjects_repo_subject_uniq", unique: 1 }),
      ])
    );
    old.close();
  });

  test("muting a subject twice keeps one row", async () => {
    const { db } = connect();
    const mute = { repositoryId: "acme--web", subject: "CI failed" };
    await db.insert(mutedSubjects).values(mute).onConflictDoNothing();
    await db.insert(mutedSubjects).values(mute).onConflictDoNothing();
    expect(await db.select().from(mutedSubjects)).toEqual([mute]);
    await expect(db.insert(mutedSubjects).values(mute)).rejects.toThrow(/UNIQUE/);
  });
});

describe("while another process holds the write lock", () => {
  test("a read answers at once and a write waits instead of failing", async () => {
    const handle = connect();
    await seedRepository(handle);
    await holdWriteLock(join(dir, "inbox.db"), 300);

    const readStart = performance.now();
    const rows = await handle.db.select().from(notifications);
    expect(rows).toHaveLength(1);
    expect(performance.now() - readStart).toBeLessThan(100);

    const writeStart = performance.now();
    writeTransaction(handle.db, (tx) => {
      tx.update(notifications).set({ isDone: 1 }).where(eq(notifications.id, "t1")).run();
    });
    const waited = performance.now() - writeStart;
    expect(waited).toBeGreaterThan(100);
    expect(waited).toBeLessThan(5_000);

    await holderExited();
    const [row] = await handle.db.select().from(notifications);
    expect(row).toMatchObject({ isDone: 1, reason: "held" });
  });
});

describe("a write transaction", () => {
  test("commits every statement together", async () => {
    const handle = connect();
    await seedRepository(handle);
    writeTransaction(handle.db, (tx) => {
      tx.update(notifications).set({ isDone: 1 }).where(eq(notifications.id, "t1")).run();
      tx.insert(mutedSubjects).values({ repositoryId: "acme--web", subject: "x" }).run();
    });
    const [row] = await handle.db.select().from(notifications);
    expect(row?.isDone).toBe(1);
    expect(await handle.db.select().from(mutedSubjects)).toHaveLength(1);
  });

  test("a failing statement rolls every statement back", async () => {
    const handle = connect();
    await seedRepository(handle);
    const mute = { repositoryId: "acme--web", subject: "x" };
    await handle.db.insert(mutedSubjects).values(mute);
    expect(() =>
      writeTransaction(handle.db, (tx) => {
        tx.update(notifications).set({ isDone: 1 }).where(eq(notifications.id, "t1")).run();
        tx.insert(mutedSubjects).values(mute).run();
      })
    ).toThrow(/UNIQUE/);
    const [row] = await handle.db.select().from(notifications);
    expect(row?.isDone).toBe(0);
  });

  test("an async callback is refused and rolled back", async () => {
    const handle = connect();
    await seedRepository(handle);
    expect(() =>
      writeTransaction(handle.db, ((tx: Parameters<Parameters<typeof writeTransaction>[1]>[0]) => {
        tx.update(notifications).set({ isDone: 1 }).where(eq(notifications.id, "t1")).run();
        return Promise.resolve();
      }) as never)
    ).toThrow(/synchronous/);
    const [row] = await handle.db.select().from(notifications);
    expect(row?.isDone).toBe(0);
  });

  test("returns what the callback returns", async () => {
    const handle = connect();
    await seedRepository(handle);
    const count = writeTransaction(handle.db, (tx) =>
      tx.select().from(notifications).all().length
    );
    expect(count).toBe(1);
  });
});
