import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { db, sqlite } from "../support/db-client.node";
import { withEnv } from "../support/test-env";
import { writebackQueue } from "@/db/schema";
import { enqueueWriteback, failedWritebackDepth, queueHealth } from "@/lib/queue";

vi.mock("@/db/client", async () => {
  const mod = await import("../support/db-client.node");
  return { db: mod.db, sqlite: mod.sqlite };
});

/**
 * `GET /api/queue`.
 *
 * The event queue page reads the pending writeback rows plus a health
 * snapshot (depth, oldest wait, failure mix) in one call.
 */

const NOW = Date.parse("2026-01-15T12:00:00Z");

let restoreEnv: (() => void) | null = null;

async function queue(): Promise<{ status: number; body: Record<string, unknown> }> {
  const { GET } = await import("@/app/api/queue/route");
  const res = await GET();
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

beforeEach(async () => {
  restoreEnv = withEnv({ GHN_NOW: String(NOW) });
  await db.delete(writebackQueue);
});

afterEach(() => {
  restoreEnv?.();
  restoreEnv = null;
});

describe("GET /api/queue", () => {
  test("an empty queue reports zero depth and no items", async () => {
    const { status, body } = await queue();
    expect(status).toBe(200);
    expect(body.items).toEqual([]);
    expect(body.health).toMatchObject({ depth: 0, oldestAgeMs: 0, reasonBreakdown: {} });
    expect(typeof body.fetchedAt).toBe("number");
  });

  test("queued rows come back oldest first with their retry state", async () => {
    await enqueueWriteback(db, "thread-b", "done", "rate_limited", NOW - 60_000);
    await enqueueWriteback(db, "thread-a", "read", null, NOW - 120_000);
    // A retried enqueue replaces the row instead of stacking a duplicate.
    await enqueueWriteback(db, "thread-b", "done", "timeout", NOW - 30_000);

    const { status, body } = await queue();
    expect(status).toBe(200);
    const items = body.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ threadId: "thread-a", action: "read", attempts: 0 });
    expect(items[1]).toMatchObject({ threadId: "thread-b", action: "done", lastError: "timeout" });
    expect(body.health).toMatchObject({
      depth: 2,
      reasonBreakdown: { unknown: 1, timeout: 1 },
    });
  });

  test("queueHealth runs a single grouped query and queue listing avoids TEMP B-TREE sort", async () => {
    await enqueueWriteback(db, "thread-b", "done", "rate_limited", NOW - 60_000);
    await enqueueWriteback(db, "thread-a", "read", null, NOW - 120_000);

    const healthSpy = vi.spyOn(sqlite, "prepare");
    try {
      const snapshot = await queueHealth(db, NOW);
      expect(snapshot).toEqual({
        depth: 2,
        oldestAgeMs: 120_000,
        reasonBreakdown: { rate_limited: 1, unknown: 1 },
      });
      expect(healthSpy).toHaveBeenCalledTimes(1);
    } finally {
      healthSpy.mockRestore();
    }

    const listSpy = vi.spyOn(sqlite, "prepare");
    try {
      const { status } = await queue();
      expect(status).toBe(200);
      const listSql = listSpy.mock.calls
        .map(([s]) => String(s))
        .find((s) => s.toLowerCase().includes("order by"));
      expect(listSql).toBeDefined();
      listSpy.mockRestore();

      const plan = (
        sqlite.prepare(`EXPLAIN QUERY PLAN ${listSql!}`).all(500) as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join("\n");
      expect(plan).toMatch(/writeback_queue USING INDEX writeback_queue_created_idx/);
      expect(plan).not.toContain("TEMP B-TREE");
    } finally {
      listSpy.mockRestore();
    }

    const failedSpy = vi.spyOn(sqlite, "prepare");
    try {
      expect(await failedWritebackDepth(db)).toBe(1);
      const failedSql = String(failedSpy.mock.calls[0]?.[0] ?? "");
      failedSpy.mockRestore();

      const plan = (
        sqlite.prepare(`EXPLAIN QUERY PLAN ${failedSql}`).all() as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join("\n");
      expect(plan).toMatch(/writeback_queue USING INDEX writeback_queue_failed_idx/);
    } finally {
      failedSpy.mockRestore();
    }
  });
});
