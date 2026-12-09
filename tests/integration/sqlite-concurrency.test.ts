import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { eq } from "drizzle-orm";
import { mutedSubjects, notifications, repositories, writebackQueue } from "@/db/schema";
import { ensureSchema } from "@/db/ensure-schema";
import { checkpointWalNonBlocking, readTransaction, writeTransaction } from "@/db/tx";
import { drainWritebacks, enqueueWritebacks } from "@/lib/queue";
import { createDb, type TestDb } from "../support/db-client.node";
import { serve } from "../support/http-stub";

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
    expect(pragma(sqlite, "wal_autocheckpoint")).toBe(250);
    // MEMORY is 2: keeps transient sorting/grouping B-trees off disk.
    expect(pragma(sqlite, "temp_store")).toBe(2);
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

    const repoIndexes = indexes(sqlite, "repositories").map((i) => i.name);
    expect(repoIndexes).not.toContain("repositories_rhythm_idx");

    const queueIndexes = indexes(sqlite, "writeback_queue").map((i) => i.name);
    expect(queueIndexes).toEqual(
      expect.arrayContaining([
        "writeback_queue_thread_action_idx",
        "writeback_queue_created_idx",
        "writeback_queue_failed_idx",
      ])
    );
  });

  test("upgrading a legacy database drops repositories_rhythm_idx and adds queue indexes idempotently", () => {
    const path = join(dir, "legacy.db");
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE repositories (
        id TEXT PRIMARY KEY,
        full_name TEXT NOT NULL UNIQUE,
        ownership TEXT NOT NULL,
        rhythm TEXT NOT NULL,
        last_promoted_at INTEGER,
        next_due_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX repositories_rhythm_idx ON repositories (rhythm);
      INSERT INTO repositories (id, full_name, ownership, rhythm, created_at)
        VALUES ('acme--web', 'acme/web', 'owned', 'immediate', 1);
    `);

    ensureSchema(legacy);
    ensureSchema(legacy);

    expect(indexes(legacy, "repositories").map((i) => i.name)).not.toContain(
      "repositories_rhythm_idx"
    );
    expect(indexes(legacy, "writeback_queue").map((i) => i.name)).toEqual(
      expect.arrayContaining([
        "writeback_queue_thread_action_idx",
        "writeback_queue_created_idx",
        "writeback_queue_failed_idx",
      ])
    );
    const rows = legacy.prepare("SELECT id FROM repositories").all();
    expect(rows).toEqual([{ id: "acme--web" }]);
    legacy.close();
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

describe("a read transaction", () => {
  test("returns one consistent snapshot even if a concurrent writer commits mid-read", async () => {
    const first = connect("snapshot.db");
    const second = connect("snapshot.db");
    await seedRepository(first);

    const snapshot = readTransaction(first.db, (tx) => {
      const before = tx.select().from(notifications).all();
      // Another connection writes and commits while our deferred read snapshot is open.
      writeTransaction(second.db, (wtx) => {
        wtx.update(notifications).set({ isDone: 1 }).where(eq(notifications.id, "t1")).run();
      });
      const after = tx.select().from(notifications).all();
      return { before, after };
    });

    expect(snapshot.before[0]?.isDone).toBe(0);
    expect(snapshot.after[0]?.isDone).toBe(0);
    const latest = await first.db.select().from(notifications);
    expect(latest[0]?.isDone).toBe(1);
  });

  test("an async callback is refused and rolled back", async () => {
    const handle = connect();
    await seedRepository(handle);
    expect(() =>
      readTransaction(handle.db, (() => Promise.resolve()) as never)
    ).toThrow(/readTransaction callbacks must be synchronous/);
    expect(handle.sqlite.isTransaction).toBe(false);
  });

  test("a throwing callback rolls back the read transaction cleanly", async () => {
    const handle = connect();
    await seedRepository(handle);
    expect(() =>
      readTransaction(handle.db, (tx) => {
        tx.select().from(notifications).all();
        throw new Error("boom");
      })
    ).toThrow(/boom/);
    expect(handle.sqlite.isTransaction).toBe(false);
  });
});

describe("bounded WAL footprint under bulk drain", () => {
  function walBytes(dbPath: string): number {
    const walPath = `${dbPath}-wal`;
    return existsSync(walPath) ? statSync(walPath).size : 0;
  }

  function shmBytes(dbPath: string): number {
    const shmPath = `${dbPath}-shm`;
    return existsSync(shmPath) ? statSync(shmPath).size : 0;
  }

  test("400-item drainWritebacks keeps WAL growth under 100 KB and stops on rate_limited", async () => {
    const dbPath = join(dir, "drain-wal.db");
    const handle = connect("drain-wal.db");
    const ids = Array.from({ length: 400 }, (_, i) => `t_${String(i).padStart(4, "0")}`);

    let mode: "ok" | "rate_limited" = "ok";
    let requests = 0;
    const server = await serve(async (req) => {
      if (req.method === "DELETE") {
        requests += 1;
        return mode === "ok"
          ? new Response(null, { status: 204 })
          : new Response("rate limited", { status: 429 });
      }
      return new Response("not found", { status: 404 });
    });
    const prevBase = process.env.GHN_API_BASE;
    process.env.GHN_API_BASE = server.url;
    try {
      // Case 1: 400 succeeding deletes stay under 100 KB pre-checkpoint WAL
      // and settle back to 0 bytes after the non-blocking checkpoint.
      await enqueueWritebacks(handle.db, ids, "done", null, 1_700_000_000_000);
      handle.sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      expect(walBytes(dbPath)).toBe(0);

      let preCheckpointOkWal = 0;
      const okResult = await drainWritebacks(handle.db, "tok", ids, "done", 4, {
        onBeforeCheckpoint: () => {
          preCheckpointOkWal = walBytes(dbPath);
        },
      });
      expect(okResult).toEqual({ succeeded: 400, failed: 0, skipped: 0 });
      expect(preCheckpointOkWal).toBeGreaterThan(0);
      expect(preCheckpointOkWal).toBeLessThan(100 * 1024);
      expect(walBytes(dbPath)).toBe(0);

      // Case 2: 400 items hitting rate_limited stops early with minimal pre-checkpoint WAL
      // and settles cleanly afterward.
      mode = "rate_limited";
      requests = 0;
      await enqueueWritebacks(handle.db, ids, "done", null, 1_700_000_000_000);
      handle.sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      let preCheckpointRlWal = 0;
      const rlResult = await drainWritebacks(handle.db, "tok", ids, "done", 4, {
        onBeforeCheckpoint: () => {
          preCheckpointRlWal = walBytes(dbPath);
        },
      });
      expect(requests).toBeLessThanOrEqual(4);
      expect(rlResult.failed).toBe(requests);
      expect(preCheckpointRlWal).toBeGreaterThan(0);
      expect(preCheckpointRlWal).toBeLessThan(100 * 1024);
      expect(walBytes(dbPath)).toBe(0);
      const remaining = await handle.db.select().from(writebackQueue);
      expect(remaining).toHaveLength(400);
      expect(remaining.filter((r) => r.attempts === 0)).toHaveLength(400 - requests);
    } finally {
      if (prevBase === undefined) delete process.env.GHN_API_BASE;
      else process.env.GHN_API_BASE = prevBase;
      await server.stop(true);
    }
  });

  test("small database settles within 1.25x footprint via non-blocking WAL checkpoint", async () => {
    const dbPath = join(dir, "small-wal.db");
    const handle = connect("small-wal.db");

    await handle.db.insert(repositories).values({
      id: "acme--web",
      fullName: "acme/web",
      ownership: "owned",
      rhythm: "immediate",
      createdAt: 1,
    });

    // Seed a small database (~350 KB) and accumulate WAL frames below the
    // 250-page autocheckpoint threshold.
    const rows = Array.from({ length: 120 }, (_, i) => ({
      id: `n_${String(i).padStart(4, "0")}`,
      repositoryId: "acme--web",
      subject: `Notification ${i} ${"x".repeat(2000)}`,
      reason: "subscribed",
      subjectType: "Issue",
      sourceUrl: `https://github.com/acme/web/issues/${i}`,
      createdAt: 1_700_000_000_000 + i,
      isRead: 0,
      isDone: 0,
      localUnread: 0,
    }));
    for (const row of rows) {
      await handle.db.insert(notifications).values(row);
    }

    const dbBytesBefore = statSync(dbPath).size;
    const walBytesBefore = walBytes(dbPath);
    expect(walBytesBefore).toBeGreaterThan(dbBytesBefore * 0.25);

    expect(checkpointWalNonBlocking(handle.db)).toBe(true);
    const dbBytesAfter = statSync(dbPath).size;
    const walBytesAfter = walBytes(dbPath);
    const shmBytesAfter = shmBytes(dbPath);
    expect(walBytesAfter).toBe(0);
    // Include `-shm` as well as `-wal` to match lib/database-size.ts (Settings).
    expect((dbBytesAfter + walBytesAfter + shmBytesAfter) / dbBytesAfter).toBeLessThanOrEqual(
      1.25
    );
  });

  test("non-blocking WAL checkpoint skips truncation on an active reader and retries automatically once released", async () => {
    const dbPath = join(dir, "reader-wal.db");
    const handle = connect("reader-wal.db");

    await handle.db.insert(repositories).values({
      id: "acme--web",
      fullName: "acme/web",
      ownership: "owned",
      rhythm: "immediate",
      createdAt: 1,
    });
    expect(checkpointWalNonBlocking(handle.db)).toBe(true);

    const reader = new DatabaseSync(dbPath);
    try {
      reader.exec("BEGIN DEFERRED; SELECT count(*) FROM repositories;");
      for (let i = 0; i < 10; i++) {
        await handle.db.insert(notifications).values({
          id: `r_${i}`,
          repositoryId: "acme--web",
          subject: `Subject ${i} ${"y".repeat(2000)}`,
          reason: "mention",
          subjectType: "Issue",
          sourceUrl: `https://github.com/acme/web/issues/${i}`,
          createdAt: 1_700_000_000_000 + i,
          isRead: 0,
          isDone: 0,
          localUnread: 0,
        });
      }

      const origPrepare = handle.sqlite.prepare.bind(handle.sqlite);
      let passiveCalls = 0;
      const prepareSpy = vi.spyOn(handle.sqlite, "prepare").mockImplementation((sqlText: string) => {
        if (sqlText.includes("wal_checkpoint(PASSIVE)")) passiveCalls += 1;
        return origPrepare(sqlText);
      });

      try {
        const t0 = performance.now();
        const truncated = checkpointWalNonBlocking(handle.db, {
          retryDelayMs: 5,
          maxRetryDelayMs: 10,
        });
        const elapsedMs = performance.now() - t0;

        expect(truncated).toBe(false);
        expect(elapsedMs).toBeLessThan(500);
        expect(pragma(handle.sqlite, "busy_timeout")).toBe(5000);
        expect(walBytes(dbPath)).toBeGreaterThan(0);

        // Hold the reader past >6 retry attempts to prove capped backoff keeps
        // retrying instead of giving up early.
        await vi.waitFor(
          () => {
            expect(passiveCalls).toBeGreaterThanOrEqual(8);
          },
          { timeout: 2_000, interval: 10 }
        );
        expect(walBytes(dbPath)).toBeGreaterThan(0);

        // Releasing the reader lets the ongoing retry truncate the WAL
        // automatically without any manual second checkpoint call.
        reader.exec("COMMIT;");
        await vi.waitFor(
          () => {
            expect(walBytes(dbPath)).toBe(0);
          },
          { timeout: 2_000, interval: 10 }
        );
      } finally {
        prepareSpy.mockRestore();
      }
    } finally {
      if (reader.isTransaction) reader.exec("ROLLBACK;");
      reader.close();
    }
  });

  test("non-blocking WAL checkpoint retry stops cleanly when the database handle closes", async () => {
    const dbPath = join(dir, "closed-retry-wal.db");
    const tempHandle = createDb(dbPath);
    const reader = new DatabaseSync(dbPath);
    try {
      await tempHandle.db.insert(repositories).values({
        id: "acme--web",
        fullName: "acme/web",
        ownership: "owned",
        rhythm: "immediate",
        createdAt: 1,
      });
      expect(checkpointWalNonBlocking(tempHandle.db)).toBe(true);

      reader.exec("BEGIN DEFERRED; SELECT count(*) FROM repositories;");
      await tempHandle.db.insert(notifications).values({
        id: "c_1",
        repositoryId: "acme--web",
        subject: `Closed retry ${"z".repeat(2000)}`,
        reason: "mention",
        subjectType: "Issue",
        sourceUrl: "https://github.com/acme/web/issues/1",
        createdAt: 1_700_000_000_001,
        isRead: 0,
        isDone: 0,
        localUnread: 0,
      });

      const origPrepare = tempHandle.sqlite.prepare.bind(tempHandle.sqlite);
      let passiveCalls = 0;
      const prepareSpy = vi
        .spyOn(tempHandle.sqlite, "prepare")
        .mockImplementation((sqlText: string) => {
          if (sqlText.includes("wal_checkpoint(PASSIVE)")) passiveCalls += 1;
          return origPrepare(sqlText);
        });

      expect(
        checkpointWalNonBlocking(tempHandle.db, { retryDelayMs: 5, maxRetryDelayMs: 10 })
      ).toBe(false);
      await vi.waitFor(() => expect(passiveCalls).toBeGreaterThanOrEqual(2), {
        timeout: 1_000,
        interval: 5,
      });

      tempHandle.close();
      const callsAtClose = passiveCalls;
      await new Promise((resolve) => setTimeout(resolve, 40));
      // At most one already-scheduled tick may hit the closed handle and stop quietly.
      expect(passiveCalls - callsAtClose).toBeLessThanOrEqual(1);
      prepareSpy.mockRestore();
    } finally {
      if (reader.isTransaction) reader.exec("ROLLBACK;");
      reader.close();
      try {
        tempHandle.close();
      } catch {
        // Already closed above.
      }
    }
  });

  test("non-blocking WAL checkpoint parses tuple-shaped PRAGMA rows returned by bun:sqlite", () => {
    const calls: string[] = [];
    const fakeDb = {
      get: (query: unknown) => {
        const text = String(query);
        calls.push(text);
        return calls.length === 1 ? [0, 12, 12] : [0, 0, 0];
      },
      run: () => undefined,
    };
    expect(checkpointWalNonBlocking(fakeDb as never)).toBe(true);
    expect(calls).toHaveLength(2);
  });

  test("non-blocking WAL checkpoint treats busy=1 with negative counters as blocked and busy=0 with negative counters as inactive", async () => {
    // Checkpoint-lock contention: { busy: 1, log: -1, checkpointed: -1 } must retry.
    let busyCalls = 0;
    const contendedDb = {
      get: () => {
        busyCalls += 1;
        return busyCalls === 1
          ? { busy: 1, log: -1, checkpointed: -1 }
          : { busy: 0, log: 0, checkpointed: 0 };
      },
      run: () => undefined,
    };
    expect(
      checkpointWalNonBlocking(contendedDb as never, { retryDelayMs: 5, maxRetryDelayMs: 10 })
    ).toBe(false);
    await vi.waitFor(() => expect(busyCalls).toBe(2), { timeout: 1_000, interval: 5 });

    // Non-WAL database: { busy: 0, log: -1, checkpointed: -1 } is inactive and schedules no retry.
    let inactiveCalls = 0;
    const nonWalDb = {
      get: () => {
        inactiveCalls += 1;
        return { busy: 0, log: -1, checkpointed: -1 };
      },
      run: () => undefined,
    };
    expect(
      checkpointWalNonBlocking(nonWalDb as never, { retryDelayMs: 5, maxRetryDelayMs: 10 })
    ).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(inactiveCalls).toBe(1);

    // opts.retry = false suppresses scheduling a retry even when blocked.
    let noRetryCalls = 0;
    const noRetryDb = {
      get: () => {
        noRetryCalls += 1;
        return { busy: 1, log: -1, checkpointed: -1 };
      },
      run: () => undefined,
    };
    expect(checkpointWalNonBlocking(noRetryDb as never, { retry: false })).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(noRetryCalls).toBe(1);
  });
});
