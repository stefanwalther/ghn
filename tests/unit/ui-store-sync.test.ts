import { beforeEach, describe, expect, test } from "vitest";
import { resetUIStore, useUIStore } from "@/lib/ui-store";

describe("UI store sync state", () => {
  beforeEach(() => {
    resetUIStore();
  });

  test("requestRefresh and requestFullSync increment counters and queue pendingSync", () => {
    useUIStore.getState().requestRefresh();
    const afterRefresh = useUIStore.getState();
    expect(afterRefresh.refreshRequest).toBe(1);
    expect(afterRefresh.fullSyncRequest).toBe(0);
    expect(afterRefresh.pendingSync).toEqual({
      full: false,
      n: expect.any(Number),
    });

    const firstSeq = afterRefresh.pendingSync!.n;
    useUIStore.getState().requestFullSync();
    const afterFull = useUIStore.getState();
    expect(afterFull.refreshRequest).toBe(1);
    expect(afterFull.fullSyncRequest).toBe(1);
    expect(afterFull.pendingSync).toEqual({ full: true, n: firstSeq + 1 });
  });

  test("consumePendingSync claims a request atomically at most once", () => {
    useUIStore.getState().requestRefresh();
    const seq = useUIStore.getState().pendingSync!.n;

    expect(useUIStore.getState().consumePendingSync(seq + 999)).toBe(false);
    expect(useUIStore.getState().pendingSync?.n).toBe(seq);

    expect(useUIStore.getState().consumePendingSync(seq)).toBe(true);
    expect(useUIStore.getState().pendingSync).toBeNull();

    // A second consumer or StrictMode re-invocation cannot double-claim it.
    expect(useUIStore.getState().consumePendingSync(seq)).toBe(false);
  });

  test("beginSync and finishSync record refresh and full sync outcomes", () => {
    const refreshId = useUIStore.getState().beginSync("refresh");
    expect(useUIStore.getState().activeSyncRuns).toEqual([refreshId]);
    expect(useUIStore.getState().activeSyncMode).toBe("refresh");

    useUIStore.getState().finishSync(refreshId, {
      mode: "refresh",
      ok: true,
      error: null,
      pollSecs: 90,
    });
    expect(useUIStore.getState().activeSyncRuns).toEqual([]);
    expect(useUIStore.getState().activeSyncMode).toBeNull();
    expect(useUIStore.getState().syncPollSecs).toBe(90);
    expect(useUIStore.getState().syncError).toBeNull();
    expect(useUIStore.getState().syncFeedback).toMatchObject({
      kind: "success",
      mode: "refresh",
      message: "Synced from GitHub.",
    });

    const fullId = useUIStore.getState().beginSync("full");
    expect(useUIStore.getState().syncFeedback).toBeNull();
    useUIStore.getState().finishSync(fullId, {
      mode: "full",
      ok: true,
      error: null,
    });
    expect(useUIStore.getState().syncPollSecs).toBe(90);
    expect(useUIStore.getState().syncFeedback).toMatchObject({
      kind: "success",
      mode: "full",
      message: "Full sync complete.",
    });
  });

  test("finishSync records explicit and fallback error messages", () => {
    const first = useUIStore.getState().beginSync("refresh");
    useUIStore.getState().finishSync(first, {
      mode: "refresh",
      ok: false,
      error: "GitHub rate limit reached. Retry shortly; cached inbox shown.",
    });
    expect(useUIStore.getState().syncError).toBe(
      "GitHub rate limit reached. Retry shortly; cached inbox shown."
    );
    expect(useUIStore.getState().syncFeedback).toMatchObject({
      kind: "error",
      mode: "refresh",
      message: "GitHub rate limit reached. Retry shortly; cached inbox shown.",
    });

    const second = useUIStore.getState().beginSync("full");
    useUIStore.getState().finishSync(second, {
      mode: "full",
      ok: false,
      error: null,
    });
    expect(useUIStore.getState().syncError).toBe(
      "Sync failed. Showing last loaded data."
    );
    expect(useUIStore.getState().syncFeedback).toMatchObject({
      kind: "error",
      mode: "full",
      message: "Sync failed. Showing last loaded data.",
    });
  });

  test("older overlapping runs do not clobber newer sync state", () => {
    const older = useUIStore.getState().beginSync("refresh");
    const newer = useUIStore.getState().beginSync("full");
    expect(useUIStore.getState().activeSyncRuns).toEqual([older, newer]);
    expect(useUIStore.getState().activeSyncMode).toBe("full");

    // Older run settles with an error while the newer full sync is still active.
    useUIStore.getState().finishSync(older, {
      mode: "refresh",
      ok: false,
      error: "stale failure",
    });
    expect(useUIStore.getState().activeSyncRuns).toEqual([newer]);
    expect(useUIStore.getState().activeSyncMode).toBe("full");
    expect(useUIStore.getState().syncError).toBeNull();
    expect(useUIStore.getState().syncFeedback).toBeNull();

    // Newer run finishes cleanly.
    useUIStore.getState().finishSync(newer, {
      mode: "full",
      ok: true,
      error: null,
      pollSecs: 120,
    });
    expect(useUIStore.getState().activeSyncRuns).toEqual([]);
    expect(useUIStore.getState().activeSyncMode).toBeNull();
    expect(useUIStore.getState().syncPollSecs).toBe(120);
    expect(useUIStore.getState().syncFeedback?.message).toBe("Full sync complete.");

    // Newer run settling before an older slow run still clears activeSyncMode once the older finishes.
    const slow = useUIStore.getState().beginSync("refresh");
    const fast = useUIStore.getState().beginSync("full");
    useUIStore.getState().finishSync(fast, { mode: "full", ok: true, error: null });
    expect(useUIStore.getState().activeSyncRuns).toEqual([slow]);
    expect(useUIStore.getState().activeSyncMode).toBe("full");
    useUIStore.getState().finishSync(slow, { mode: "refresh", ok: false, error: "ignored" });
    expect(useUIStore.getState().activeSyncRuns).toEqual([]);
    expect(useUIStore.getState().activeSyncMode).toBeNull();
    expect(useUIStore.getState().syncError).toBeNull();
  });

  test("stale finishSync after resetUIStore is ignored", () => {
    const runId = useUIStore.getState().beginSync("refresh");
    resetUIStore();

    useUIStore.getState().finishSync(runId, {
      mode: "refresh",
      ok: false,
      error: "late failure",
    });
    expect(useUIStore.getState().activeSyncRuns).toEqual([]);
    expect(useUIStore.getState().syncError).toBeNull();
    expect(useUIStore.getState().syncFeedback).toBeNull();
  });

  test("dismissSyncFeedback and clearSyncFeedback scope cleanup accurately", () => {
    const first = useUIStore.getState().beginSync("refresh");
    useUIStore.getState().finishSync(first, {
      mode: "refresh",
      ok: true,
      error: null,
    });
    const firstN = useUIStore.getState().syncFeedback!.n;

    // Stale clear id does nothing.
    useUIStore.getState().clearSyncFeedback(firstN + 1);
    expect(useUIStore.getState().syncFeedback?.n).toBe(firstN);

    // Matching clear id removes the feedback.
    useUIStore.getState().clearSyncFeedback(firstN);
    expect(useUIStore.getState().syncFeedback).toBeNull();

    // Dismissing an error clears both feedback and syncError.
    const errRun = useUIStore.getState().beginSync("full");
    useUIStore.getState().finishSync(errRun, {
      mode: "full",
      ok: false,
      error: "boom",
    });
    expect(useUIStore.getState().syncError).toBe("boom");
    useUIStore.getState().dismissSyncFeedback();
    expect(useUIStore.getState().syncFeedback).toBeNull();
    expect(useUIStore.getState().syncError).toBeNull();

    // Dismissing a success clears feedback without touching unrelated state.
    const okRun = useUIStore.getState().beginSync("refresh");
    useUIStore.getState().finishSync(okRun, { mode: "refresh", ok: true, error: null });
    useUIStore.getState().dismissSyncFeedback();
    expect(useUIStore.getState().syncFeedback).toBeNull();
  });

  test("silent automatic syncs skip syncFeedback and any sync failure records backoff", () => {
    const okRun = useUIStore.getState().beginSync("refresh");
    useUIStore.getState().finishSync(okRun, {
      mode: "refresh",
      ok: true,
      error: null,
      silent: true,
    });
    expect(useUIStore.getState().syncFeedback).toBeNull();
    expect(useUIStore.getState().syncError).toBeNull();
    expect(useUIStore.getState().lastSyncFailureAt).toBeNull();
    const firstCompletedAt = useUIStore.getState().lastSyncCompletedAt;
    expect(firstCompletedAt).not.toBeNull();

    const failRun = useUIStore.getState().beginSync("refresh");
    useUIStore.getState().finishSync(failRun, {
      mode: "refresh",
      ok: false,
      error: "GitHub unreachable.",
      silent: true,
    });
    expect(useUIStore.getState().syncFeedback).toBeNull();
    expect(useUIStore.getState().syncError).toBe("GitHub unreachable.");
    expect(useUIStore.getState().lastSyncFailureAt).not.toBeNull();
    expect(useUIStore.getState().lastSyncCompletedAt).toBe(firstCompletedAt);

    const recoveryRun = useUIStore.getState().beginSync("refresh");
    useUIStore.getState().finishSync(recoveryRun, {
      mode: "refresh",
      ok: true,
      error: null,
      silent: true,
    });
    expect(useUIStore.getState().syncError).toBeNull();
    expect(useUIStore.getState().lastSyncFailureAt).toBeNull();

    // A manual sync failure also records backoff so tab focus does not retry immediately.
    const manualFail = useUIStore.getState().beginSync("refresh");
    useUIStore.getState().finishSync(manualFail, {
      mode: "refresh",
      ok: false,
      error: "GitHub rate limit reached.",
    });
    expect(useUIStore.getState().syncFeedback?.kind).toBe("error");
    expect(useUIStore.getState().lastSyncFailureAt).not.toBeNull();
  });
});
