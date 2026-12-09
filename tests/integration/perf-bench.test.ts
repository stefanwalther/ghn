import { describe, expect, test, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { notifications } from "@/db/schema";
import { db } from "../support/db-client.node";
import {
  benchSize,
  benchSkewed,
  formatSkewedTable,
  formatTable,
  median,
  parseBenchArgs,
} from "@/scripts/perf/bench-sqlite";

vi.mock("@/db/client", async () => {
  const mod = await import("../support/db-client.node");
  return { db: mod.db };
});

/**
 * The SQLite and API micro-benchmark.
 *
 * The timings themselves vary by machine and are never asserted. What is
 * pinned is that every phase measures what it names: the upsert writes
 * every row, the inbox read returns a payload, the drain processes every
 * queued intent, and the muted-subject probe reports the duplicate the
 * missing unique index lets through.
 */

describe("one benchmark size", () => {
  test("every phase runs against the requested number of rows", async () => {
    const result = await benchSize(db, 60);
    expect(result.size).toBe(60);
    expect(result.upserted).toBe(60);
    expect(result.updated).toBe(60);
    expect(result.inboxItems).toBe(51);
    expect(result.inboxBytes).toBeGreaterThan(1_000);
    expect(result.drained).toBe(60);
    for (const ms of [
      result.upsertInsertMs,
      result.upsertUpdateMs,
      result.inboxMs,
      result.drainMs,
    ]) {
      expect(ms).toBeGreaterThanOrEqual(0);
    }
    // Each sync writes inside a transaction, which is part of its run.
    expect(result.upsertInsertLockMs).toBeGreaterThan(0);
    expect(result.upsertInsertLockMs).toBeLessThanOrEqual(result.upsertInsertMs);
    expect(result.upsertUpdateLockMs).toBeGreaterThan(0);
    expect(result.upsertUpdateLockMs).toBeLessThanOrEqual(result.upsertUpdateMs);
    // Two identical mutes leave one row: the unique index turns the second
    // into a no-op.
    expect(result.mutedRows).toBe(1);
  });

  test("skewed benchmark measures bulk read, queue health, quiet order, age facets, and rate-limit stop", async () => {
    const skewed = await benchSkewed(db, { totalRows: 400, drainCount: 40 });
    expect(skewed.totalRows).toBe(400);
    const doneRows = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(eq(notifications.isDone, 1));
    const doneUnreadRows = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(eq(notifications.isDone, 1), eq(notifications.isRead, 0)));
    expect(doneRows.length / skewed.totalRows).toBeGreaterThanOrEqual(0.85);
    expect(doneUnreadRows.length / skewed.totalRows).toBeGreaterThanOrEqual(0.5);
    expect(skewed.scopedBulkReadMs).toBeGreaterThanOrEqual(0);
    expect(skewed.queueHealthSummaryMs).toBeGreaterThanOrEqual(0);
    expect(skewed.failedDepthMs).toBeGreaterThanOrEqual(0);
    expect(skewed.quietOrderMs).toBeGreaterThanOrEqual(0);
    expect(skewed.openPageMs).toBeGreaterThanOrEqual(0);
    expect(skewed.legacyOpenPageMs).toBeGreaterThanOrEqual(0);
    expect(skewed.age7dFacetMs).toBeGreaterThanOrEqual(0);
    expect(skewed.sevenRepoInboxMs).toBeGreaterThanOrEqual(0);
    expect(skewed.legacySevenRepoInboxMs).toBeGreaterThanOrEqual(0);
    expect(skewed.drain400Ms).toBeGreaterThanOrEqual(0);
    expect(skewed.rateLimitStopped).toBe(true);
    expect(skewed.rateLimitUntouched).toBeGreaterThan(0);

    const formatted = formatSkewedTable(skewed);
    expect(formatted).toContain("scoped bulk read (5 repos)");
    expect(formatted).toContain("quiet-digest order (25 repos)");
    expect(formatted).toContain("open-page (70% quiet)");
    expect(formatted).toContain("age=7d covering facets");
    expect(formatted).toContain("7-repo multi-select inbox");
    expect(formatted).toContain("legacy");
    expect(formatted).toContain("rate-limit cutoff");
    expect(formatted).toContain("stopped");
  });
});

describe("the report", () => {
  test("the median of an even sample is the mean of the middle pair", () => {
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([5])).toBe(5);
  });

  test("the table has one row per size", () => {
    const table = formatTable([
      {
        size: 500,
        upserted: 500,
        updated: 500,
        upsertInsertMs: 12.34,
        upsertUpdateMs: 5,
        upsertInsertLockMs: 7.81,
        upsertUpdateLockMs: 2,
        inboxItems: 425,
        inboxMs: 3.2,
        inboxBytes: 154_000,
        drained: 500,
        drainMs: 9,
        mutedRows: 2,
        busyErrors: 3,
        busyMaxWaitMs: 0.4,
      },
    ]);
    const lines = table.trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("upsert insert");
    expect(lines[0]).toContain("insert lock");
    expect(lines[2]).toContain("7.8 ms");
    expect(lines[2]).toContain("500");
    expect(lines[2]).toContain("12.3 ms");
    expect(lines[2]).toContain("150.4 KB");
  });

  test("the sizes and the JSON switch are parsed", () => {
    expect(parseBenchArgs([])).toEqual({ sizes: [500, 2_500, 10_000], json: false });
    expect(parseBenchArgs(["--sizes", "100,200", "--json"])).toEqual({
      sizes: [100, 200],
      json: true,
    });
    expect(parseBenchArgs(["--sizes=50"])).toEqual({ sizes: [50], json: false });
    expect(() => parseBenchArgs(["--sizes", "0"])).toThrow(/size/);
    expect(() => parseBenchArgs(["--nope"])).toThrow(/unknown option/);
  });
});
