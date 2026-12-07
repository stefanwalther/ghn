import { describe, expect, test } from "vitest";
import {
  BULK_CONFIRM_THRESHOLD,
  describeBulkResult,
  describeRepoActionResult,
  describeRepoDoneResult,
  queuedBannerText,
} from "@/lib/bulk";

/**
 * Every triage action commits locally and pushes to GitHub in the
 * background. Routine actions stay quiet so keyboard triage is not buried in
 * notices; large batches and rows the user could not see are summarized.
 */

describe("describeBulkResult", () => {
  test("routine background actions of up to 25 items stay quiet", () => {
    for (const action of ["done", "read", "unsubscribe"]) {
      expect(describeBulkResult(action, { updated: 1, queued: 1, remote: "background" })).toBeNull();
      expect(
        describeBulkResult(action, {
          updated: BULK_CONFIRM_THRESHOLD,
          queued: BULK_CONFIRM_THRESHOLD,
          remote: "background",
        })
      ).toBeNull();
    }
  });

  test("a batch over 25 items is summarized", () => {
    expect(describeBulkResult("done", { updated: 26, queued: 26, remote: "background" })).toBe(
      "26 marked done, syncing to GitHub in background."
    );
    expect(describeBulkResult("read", { updated: 115, queued: 115, remote: "background" })).toBe(
      "115 marked read, syncing to GitHub in background."
    );
    expect(
      describeBulkResult("unsubscribe", { updated: 40, queued: 40, remote: "background" })
    ).toBe("40 unsubscribed, syncing to GitHub in background.");
  });

  test("a local-only action has nothing to report", () => {
    expect(describeBulkResult("unread", { updated: 30, queued: 0 })).toBeNull();
    expect(describeBulkResult("done", { updated: 0, queued: 0, remote: "background" })).toBeNull();
  });
});

describe("describeRepoActionResult", () => {
  test("a routine repo action with every row visible stays quiet", () => {
    expect(describeRepoActionResult("done", { updated: 4, visible: 4 })).toBeNull();
    expect(describeRepoActionResult("read", { updated: 25, visible: 25 })).toBeNull();
    expect(describeRepoActionResult("done", { updated: 0, visible: 0 })).toBeNull();
  });

  test("rows the user could not see are spelled out", () => {
    expect(describeRepoActionResult("read", { updated: 4, visible: 1 })).toBe(
      "4 marked read (1 visible + 3 quiet), syncing to GitHub in background."
    );
    expect(describeRepoActionResult("done", { updated: 30, visible: 1 })).toBe(
      "30 marked done (1 visible + 29 quiet), syncing to GitHub in background."
    );
  });

  test("a large repo action is summarized even when every row was visible", () => {
    expect(describeRepoActionResult("done", { updated: 30, visible: 30 })).toBe(
      "30 marked done, syncing to GitHub in background."
    );
  });
});

describe("describeRepoDoneResult", () => {
  test("falls back to the repo summary when nothing was hidden", () => {
    expect(
      describeRepoDoneResult("acme/api", { updated: 2, visible: 2, hiddenPending: 0 })
    ).toBeNull();
    expect(
      describeRepoDoneResult("acme/api", { updated: 30, visible: 30, hiddenPending: 0 })
    ).toBe("30 marked done, syncing to GitHub in background.");
  });

  test("states the hidden pending items that were cleared", () => {
    expect(
      describeRepoDoneResult("acme/api", { updated: 2, visible: 0, hiddenPending: 2 })
    ).toBe("acme/api marked done, including 2 hidden pending items.");
    expect(
      describeRepoDoneResult("acme/api", { updated: 1, visible: 0, hiddenPending: 1 })
    ).toBe("acme/api marked done, including 1 hidden pending item.");
  });
});

describe("queuedBannerText", () => {
  test("returns null when the queue is empty", () => {
    expect(queuedBannerText(0)).toBeNull();
    expect(queuedBannerText(-1)).toBeNull();
  });

  test("names the waiting pushes without busy wording", () => {
    expect(queuedBannerText(1)).toBe(
      "1 change waiting for GitHub. Hidden rows stay hidden until the push succeeds."
    );
    expect(queuedBannerText(3)).toBe(
      "3 changes waiting for GitHub. Hidden rows stay hidden until the push succeeds."
    );
  });
});
