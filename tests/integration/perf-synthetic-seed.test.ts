import { describe, expect, test, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "../support/db-client.node";
import {
  assertScratchPath,
  buildSyntheticDataset,
  isPerfScale,
  PERF_NOW,
  PERF_SCALES,
  seedSynthetic,
  syntheticSubjects,
  syntheticThreads,
  type PerfScale,
} from "@/scripts/perf/seed-synthetic";

vi.mock("@/db/client", async () => {
  const mod = await import("../support/db-client.node");
  return { db: mod.db };
});

/**
 * The performance harness's synthetic datasets.
 *
 * Every budget in the performance spec is stated at a scale: 400, 2,000 or
 * 10,000 notifications. These checks pin each dataset to its stated shape,
 * through the same route the inbox reads, so a measurement is always taken
 * against the inbox it claims to measure.
 */

interface InboxResponse {
  totalCount: number;
  hasMore: boolean;
  mainFlow: Array<{ id: string; isDone: number }>;
  collapsedSection: Array<{ pendingCount: number; isSnoozed: boolean; rhythm: string }>;
  facets: { repos: Array<{ id: string }> };
}

async function readInbox(): Promise<InboxResponse> {
  const { GET } = await import("@/app/api/notifications/route");
  const res = await GET(new Request("http://localhost/api/notifications"));
  return (await res.json()) as InboxResponse;
}

describe("the synthetic datasets", () => {
  test.each(["medium", "large", "xlarge"] as PerfScale[])(
    "%s has the stated notification, main-flow and repository counts",
    (scale) => {
      const spec = PERF_SCALES[scale];
      const dataset = buildSyntheticDataset(scale);
      expect(dataset.items).toHaveLength(spec.notifications);
      expect(dataset.items.filter((item) => item.main)).toHaveLength(spec.mainFlow);
      expect(dataset.repos).toHaveLength(spec.repos);
      expect(new Set(dataset.items.map((item) => item.id)).size).toBe(spec.notifications);
      // Every repository holds items, so the sync's empty-repository prune
      // never shrinks the dataset.
      const used = new Set(dataset.items.map((item) => item.repositoryId));
      expect(used.size).toBe(spec.repos);
    }
  );

  test("two builds are identical", () => {
    expect(buildSyntheticDataset("medium")).toEqual(buildSyntheticDataset("medium"));
  });

  test("the dataset mixes rhythms, snoozes and subject types", () => {
    const dataset = buildSyntheticDataset("large");
    const rhythms = new Set(dataset.repos.map((repo) => repo.rhythm));
    expect([...rhythms].sort()).toEqual(["biweekly", "immediate", "monthly", "weekly"]);
    expect(dataset.repos.some((repo) => repo.snoozedUntil !== null)).toBe(true);
    const types = new Set(dataset.items.map((item) => item.subjectType));
    expect(types.size).toBeGreaterThanOrEqual(5);
    expect(dataset.items.some((item) => item.prMerged)).toBe(true);
    expect(dataset.items.some((item) => item.isRead)).toBe(true);
    // The everyday seed's "n_" prefix is deleted on the first live sync.
    expect(dataset.items.some((item) => item.id.startsWith("n_"))).toBe(false);
  });

  test("the stand-in payloads match the stored items", () => {
    const dataset = buildSyntheticDataset("medium");
    const threads = syntheticThreads(dataset, "http://127.0.0.1:1");
    expect(threads).toHaveLength(dataset.items.length);
    const first = dataset.items[0]!;
    expect(threads[0]).toMatchObject({
      id: first.id,
      unread: !first.isRead,
      updated_at: new Date(first.createdAt).toISOString(),
      repository: { full_name: first.repoFullName },
    });
    const subjects = syntheticSubjects(dataset);
    const withSubject = dataset.items.filter(
      (item) => item.subjectType === "PullRequest" || item.subjectType === "Issue"
    );
    expect(subjects.size).toBe(withSubject.length);
  });

  test("only the three scales are accepted", () => {
    expect(isPerfScale("large")).toBe(true);
    expect(isPerfScale("huge")).toBe(false);
    expect(isPerfScale("toString")).toBe(false);
  });
});

describe("a seeded synthetic database", () => {
  test.each(["medium", "large"] as PerfScale[])(
    "the %s inbox shows exactly the stated main flow",
    async (scale) => {
      const spec = PERF_SCALES[scale];
      await seedSynthetic(db, buildSyntheticDataset(scale, PERF_NOW));
      const inbox = await readInbox();
      // The first page holds 200 rows; the total counts every one of them.
      expect(inbox.totalCount).toBe(spec.mainFlow);
      expect(inbox.mainFlow).toHaveLength(Math.min(200, spec.mainFlow));
      expect(inbox.hasMore).toBe(spec.mainFlow > 200);
      const collapsed = inbox.collapsedSection.reduce((sum, group) => sum + group.pendingCount, 0);
      expect(collapsed).toBe(spec.notifications - spec.mainFlow);
      expect(inbox.collapsedSection.some((group) => group.isSnoozed)).toBe(true);
      expect(inbox.collapsedSection.some((group) => !group.isSnoozed)).toBe(true);
      expect(inbox.facets.repos).toHaveLength(spec.repos);
    }
  );
});

describe("the scratch path guard", () => {
  test("a path inside the system temp directory is accepted", () => {
    const path = assertScratchPath(join(tmpdir(), "ghn-perf-guard", "x.db"));
    expect(path.endsWith(join("ghn-perf-guard", "x.db"))).toBe(true);
  });

  test("a path outside the system temp directory is refused", () => {
    expect(() => assertScratchPath(join(process.cwd(), "data", "ghn.db"))).toThrow(
      /refusing to write a synthetic database outside/
    );
  });
});
