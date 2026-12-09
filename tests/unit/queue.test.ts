import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";
import { inArray } from "drizzle-orm";
import { db } from "../support/db-client.node";
import { serve } from "../support/http-stub";
import { notifications, repositories, writebackQueue } from "@/db/schema";
import { CHUNK_SIZE as QUEUE_CHUNK_SIZE, chunkIds } from "@/lib/batch";
import {
  DRAIN_COMMIT_BATCH,
  drainWritebacks,
  enqueueWritebacks,
  getQueuedThreadIds,
  queueDepth,
} from "@/lib/queue";

const NOW = Date.parse("2026-01-15T12:00:00Z");

async function queueFor(ids: string[]) {
  const rows = await db
    .select()
    .from(writebackQueue)
    .where(inArray(writebackQueue.threadId, ids));
  return rows;
}

beforeEach(async () => {
  await db.delete(writebackQueue);
  await db.delete(notifications);
  await db.delete(repositories);
});

describe("chunkIds", () => {
  test("splits large lists at the chunk size", () => {
    const ids = Array.from({ length: QUEUE_CHUNK_SIZE + 50 }, (_, i) => `t_${i}`);
    const chunks = chunkIds(ids);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toHaveLength(QUEUE_CHUNK_SIZE);
    expect(chunks[1]).toHaveLength(50);
  });

  test("leaves small lists whole", () => {
    expect(chunkIds(["a", "b"])).toEqual([["a", "b"]]);
    expect(chunkIds([])).toEqual([]);
  });
});

describe("enqueueWritebacks", () => {
  test("inserts one row per id across chunk boundaries", async () => {
    const ids = Array.from({ length: QUEUE_CHUNK_SIZE + 30 }, (_, i) => `bulk_${i}`);
    await enqueueWritebacks(db, ids, "done", null, NOW);

    const rows = await queueFor(ids);
    expect(rows).toHaveLength(ids.length);
    expect(rows.every((r) => r.action === "done")).toBe(true);
    expect(rows.every((r) => r.attempts === 0)).toBe(true);
    expect(rows.every((r) => r.createdAt === NOW)).toBe(true);
  });

  test("commits all chunks in one write transaction", async () => {
    const ids = Array.from({ length: QUEUE_CHUNK_SIZE + 30 }, (_, i) => `tx_${i}`);
    const txSpy = vi.spyOn(db, "transaction");
    try {
      await enqueueWritebacks(db, ids, "done", null, NOW);
      expect(txSpy).toHaveBeenCalledTimes(1);
    } finally {
      txSpy.mockRestore();
    }
    expect(await queueFor(ids)).toHaveLength(ids.length);
  });

  test("replaces superseded retries instead of duplicating them", async () => {
    await enqueueWritebacks(db, ["n_001", "n_002"], "done", "network", NOW);
    await enqueueWritebacks(db, ["n_001", "n_002"], "done", null, NOW);

    const rows = await queueFor(["n_001", "n_002"]);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.lastError === null)).toBe(true);
  });

  test("an empty list writes nothing", async () => {
    await enqueueWritebacks(db, [], "read", null, NOW);
    expect(await db.select().from(writebackQueue)).toHaveLength(0);
  });

  test("depth and pending checks stay fast at 1500 rows", async () => {
    const ids = Array.from({ length: 1500 }, (_, i) => `perf_${i}`);
    await enqueueWritebacks(db, ids, "done", null, NOW);

    const start = Date.now();
    expect(await queueDepth(db)).toBe(1500);
    expect((await getQueuedThreadIds(db)).size).toBe(1500);
    // Smoke bound, not a benchmark: catches accidental full-row
    // materialization if the count query regresses.
    expect(Date.now() - start).toBeLessThan(2000);
  });

  test("two overlapping drains send each row only once", async () => {
    const ids = ["ov_001", "ov_002", "ov_003"];
    await enqueueWritebacks(db, ids, "done", null, NOW);

    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let calls = 0;
    const apply = async () => {
      calls += 1;
      if (calls === ids.length) release();
      await gate;
      return { ok: true as const };
    };
    const { drainQueue } = await import("@/lib/queue");
    await Promise.all([drainQueue(db, apply, 3), drainQueue(db, apply, 3)]);

    expect(calls).toBe(ids.length);
    expect(await db.select().from(writebackQueue)).toHaveLength(0);
  });
});

describe("drainWritebacks", () => {
  let stopApi: (() => Promise<void>) | null = null;
  const deletedThreads: string[] = [];
  const requested: string[] = [];
  let gate: Promise<void> | null = null;

  beforeEach(async () => {
    const server = await serve(async (req) => {
      const url = new URL(req.url);
      if (req.method === "DELETE" && url.pathname.startsWith("/notifications/threads/")) {
        const id = url.pathname.split("/").pop() ?? "";
        if (id === "w_003") return new Response("boom", { status: 500 });
        if (id === "w_404") return new Response("gone", { status: 404 });
        if (id === "w_410") return new Response("gone", { status: 410 });
        if (id.startsWith("rl_")) {
          requested.push(id);
          return new Response("too many requests", { status: 429 });
        }
        requested.push(id);
        if (gate) await gate;
        deletedThreads.push(id);
        return new Response(null, { status: 204 });
      }
      return new Response("unexpected call", { status: 500 });
    });
    process.env.GHN_API_BASE = server.url;
    stopApi = async () => {
      delete process.env.GHN_API_BASE;
      await server.stop(true);
      stopApi = null;
    };
  });

  afterEach(async () => {
    await stopApi?.();
    deletedThreads.length = 0;
    requested.length = 0;
    gate = null;
  });

  async function waitForRequest(id: string): Promise<void> {
    const deadline = Date.now() + 5_000;
    for (;;) {
      if (requested.includes(id)) return;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${id}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  test("skips ids withdrawn by mark-unread before their call", async () => {
    await enqueueWritebacks(db, ["w_001", "w_002"], "done", null, NOW);
    // A mark-unread withdraws the row; the drain must not fire for it.
    await db
      .delete(writebackQueue)
      .where(inArray(writebackQueue.threadId, ["w_002"]));

    const result = await drainWritebacks(db, "test-token", ["w_001", "w_002"], "done", 1);

    expect(result).toEqual({ succeeded: 1, failed: 0, skipped: 1 });
    expect(deletedThreads).toEqual(["w_001"]);
    expect(await db.select().from(writebackQueue)).toHaveLength(0);
  });

  test("a replacement row arriving mid-flight survives the drain", async () => {
    await enqueueWritebacks(db, ["m_001"], "done", null, NOW);
    let release!: () => void;
    gate = new Promise<void>((r) => {
      release = r;
    });
    const draining = drainWritebacks(db, "test-token", ["m_001"], "done", 1);
    await waitForRequest("m_001");
    // A second large request replaces the row while the call is in flight.
    await enqueueWritebacks(db, ["m_001"], "done", null, NOW);
    release();
    await draining;

    expect(deletedThreads).toEqual(["m_001"]);
    const rows = await queueFor(["m_001"]);
    expect(rows).toHaveLength(1);
  });

  test("leaves failures queued for the sync retry", async () => {
    await enqueueWritebacks(db, ["w_003"], "done", null, NOW);
    const result = await drainWritebacks(db, "bad-token", ["w_003"], "done", 1);

    expect(result.succeeded).toBe(0);
    expect(result.failed).toBe(1);
    const rows = await queueFor(["w_003"]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.attempts).toBe(1);
  });

  test("drops terminal 404 and 410 threads cleanly inside batched commits", async () => {
    await enqueueWritebacks(db, ["w_404", "w_410", "w_ok"], "done", null, NOW);
    const result = await drainWritebacks(db, "test-token", ["w_404", "w_410", "w_ok"], "done", 2);

    expect(result).toEqual({ succeeded: 1, failed: 0, skipped: 0 });
    expect(await db.select().from(writebackQueue)).toHaveLength(0);
  });

  test("stops claiming queued items immediately on rate_limited", async () => {
    const ids = Array.from({ length: 40 }, (_, i) => `rl_${String(i).padStart(3, "0")}`);
    await enqueueWritebacks(db, ids, "done", null, NOW);

    const result = await drainWritebacks(db, "test-token", ids, "done", 2);

    // At most concurrency (2) in-flight calls run before the shared cutoff stops claims.
    expect(requested.length).toBeLessThanOrEqual(2);
    expect(result.failed).toBe(requested.length);
    expect(result.succeeded).toBe(0);

    const rows = await queueFor(ids);
    expect(rows).toHaveLength(ids.length);
    const touched = rows.filter((r) => r.attempts > 0);
    const untouched = rows.filter((r) => r.attempts === 0 && r.lastError === null);
    expect(touched).toHaveLength(requested.length);
    expect(untouched).toHaveLength(ids.length - requested.length);
  });

  test("commits outcomes in bounded batches of DRAIN_COMMIT_BATCH", async () => {
    expect(DRAIN_COMMIT_BATCH).toBe(200);
    const ids = Array.from({ length: 450 }, (_, i) => `batch_${String(i).padStart(3, "0")}`);
    await enqueueWritebacks(db, ids, "done", null, NOW);

    const txSpy = vi.spyOn(db, "transaction");
    try {
      const result = await drainWritebacks(db, "test-token", ids, "done", 4);
      expect(result).toEqual({ succeeded: 450, failed: 0, skipped: 0 });
      // 450 items flushed in batches of 200 take at most 3 write transactions.
      expect(txSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(txSpy.mock.calls.length).toBeLessThanOrEqual(Math.ceil(450 / DRAIN_COMMIT_BATCH));
    } finally {
      txSpy.mockRestore();
    }
    expect(await db.select().from(writebackQueue)).toHaveLength(0);
  });
});
