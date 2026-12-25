import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { db, sqlite } from "../support/db-client.node";
import { withEnv } from "../support/test-env";
import { writebackQueue } from "@/db/schema";
import { enqueueWriteback, queueHealthSummary } from "@/lib/queue";

vi.mock("@/db/client", async () => {
  const mod = await import("../support/db-client.node");
  return { db: mod.db, sqlite: mod.sqlite };
});

/**
 * `GET /api/queue/health`.
 *
 * Lightweight snapshot for the experimental top progressbar: depth plus
 * the oldest wait, without the 500-row list the full queue viewer needs.
 */

const NOW = Date.parse("2026-01-15T12:00:00Z");

let restoreEnv: (() => void) | null = null;

async function health(): Promise<{
  status: number;
  body: Record<string, unknown>;
}> {
  const { GET } = await import("@/app/api/queue/health/route");
  const res = await GET();
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

beforeEach(async () => {
  restoreEnv = withEnv({ GHN_NOW: String(NOW) });
  await db.delete(writebackQueue);
});

afterEach(() => {
  restoreEnv?.();
  restoreEnv = null;
});

describe("GET /api/queue/health", () => {
  test("an empty queue reports zero depth", async () => {
    const { status, body } = await health();
    expect(status).toBe(200);
    expect(body).toMatchObject({ depth: 0, oldestAgeMs: 0 });
    expect(typeof body.fetchedAt).toBe("number");
  });

  test("queued rows report depth and the oldest wait", async () => {
    await enqueueWriteback(db, "thread-b", "done", "rate_limited", NOW - 60_000);
    await enqueueWriteback(db, "thread-a", "read", null, NOW - 120_000);

    const { status, body } = await health();
    expect(status).toBe(200);
    expect(body).toMatchObject({ depth: 2, oldestAgeMs: 120_000 });
  });

  test("executes a single covering index query without GROUP BY or TEMP B-TREE", async () => {
    await enqueueWriteback(db, "thread-b", "done", "rate_limited", NOW - 60_000);
    await enqueueWriteback(db, "thread-a", "read", "timeout", NOW - 120_000);

    const prepareSpy = vi.spyOn(sqlite, "prepare");
    try {
      const { status, body } = await health();
      expect(status).toBe(200);
      expect(body).toMatchObject({ depth: 2, oldestAgeMs: 120_000 });
      expect(prepareSpy).toHaveBeenCalledTimes(1);
      const executedSql = String(prepareSpy.mock.calls[0]?.[0] ?? "");
      expect(executedSql.toLowerCase()).not.toContain("group by");
      prepareSpy.mockRestore();

      const plan = (
        sqlite.prepare(`EXPLAIN QUERY PLAN ${executedSql}`).all() as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join("\n");
      expect(plan).toMatch(/writeback_queue USING COVERING INDEX writeback_queue_created_idx/);
      expect(plan).not.toContain("TEMP B-TREE");
    } finally {
      prepareSpy.mockRestore();
    }

    expect(await queueHealthSummary(db, NOW)).toEqual({ depth: 2, oldestAgeMs: 120_000 });
  });
});
