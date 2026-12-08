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
});
