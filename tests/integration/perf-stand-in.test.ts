import { afterEach, describe, expect, test } from "vitest";
import type { StandIn } from "../support/github-stand-in";
import { parseStandInArgs, startSyntheticStandIn } from "@/scripts/perf/stand-in";
import { buildSyntheticDataset } from "@/scripts/perf/seed-synthetic";

/**
 * The stand-in the browser profile syncs against.
 *
 * It has to serve exactly the threads the synthetic database holds, with
 * the matching subject payloads, or a sync during a profile would change
 * the inbox being measured.
 */

let standIn: StandIn | null = null;

afterEach(async () => {
  await standIn?.close();
  standIn = null;
});

describe("the synthetic stand-in", () => {
  test("serves every synthetic thread across its pages", async () => {
    standIn = await startSyntheticStandIn({ scale: "medium", token: "t" });
    const ids: string[] = [];
    for (let page = 1; page <= 20; page += 1) {
      const res = await fetch(`${standIn.url}/notifications?all=true&page=${page}`, {
        headers: { authorization: "Bearer t" },
      });
      expect(res.status).toBe(200);
      const threads = (await res.json()) as Array<{ id: string }>;
      if (threads.length === 0) break;
      ids.push(...threads.map((thread) => thread.id));
    }
    const dataset = buildSyntheticDataset("medium");
    expect(ids.sort()).toEqual(dataset.items.map((item) => item.id).sort());
  });

  test("serves each item's own subject payload", async () => {
    standIn = await startSyntheticStandIn({ scale: "medium", token: "t" });
    const item = buildSyntheticDataset("medium").items.find((i) => i.subjectType === "PullRequest")!;
    const res = await fetch(`${standIn.url}/repos/${item.repoFullName}/pulls/${item.number}`, {
      headers: { authorization: "Bearer t" },
    });
    const body = (await res.json()) as { title: string; merged: boolean };
    expect(body.title).toBe(item.subject);
    expect(body.merged).toBe(item.prMerged);
  });

  test("delays thread writes when asked", async () => {
    standIn = await startSyntheticStandIn({ scale: "medium", token: "t", delayMs: 80 });
    const start = performance.now();
    await fetch(`${standIn.url}/notifications/threads/9000000000`, {
      method: "PATCH",
      headers: { authorization: "Bearer t" },
    });
    expect(performance.now() - start).toBeGreaterThanOrEqual(75);
  });

  test("the command line takes a scale, a port, a token and a delay", () => {
    expect(
      parseStandInArgs(["--scale", "xlarge", "--port=4321", "--token", "x", "--delay-ms", "300"])
    ).toEqual({ scale: "xlarge", port: 4321, token: "x", delayMs: 300 });
    expect(() => parseStandInArgs(["--scale", "huge"])).toThrow(/unknown scale/);
    expect(() => parseStandInArgs(["--port"])).toThrow(/needs a value/);
    expect(() => parseStandInArgs(["--nope", "1"])).toThrow(/unknown option/);
  });
});
