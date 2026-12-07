import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { db } from "../support/db-client.node";
import { withEnv } from "../support/test-env";
import { writebackQueue } from "@/db/schema";
import { enqueueWriteback } from "@/lib/queue";

vi.mock("@/db/client", async () => {
  const mod = await import("../support/db-client.node");
  return { db: mod.db };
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
});
