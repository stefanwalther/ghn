import { getStoredToken } from "@/lib/github";
import { drainWritebacks, markWritebacksFailed, type WritebackAction } from "@/lib/queue";

// Background drains run slower than foreground retries so a 1000-item repo
// cannot trip GitHub secondary rate limits while the user keeps triaging.
const BACKGROUND_CONCURRENCY = 4;

const running = new Set<Promise<void>>();

/**
 * Pushes one bulk's queued rows to GitHub. Failures stay queued with their
 * reason so the next sync retries them; the response has already gone out,
 * so nothing here may throw.
 */
async function drainInBackground(ids: string[], action: WritebackAction): Promise<void> {
  try {
    const { db } = await import("@/db/client");
    const token = await getStoredToken();
    if (!token) {
      await markWritebacksFailed(db, ids, action, "auth");
      return;
    }
    await drainWritebacks(db, token, ids, action, BACKGROUND_CONCURRENCY);
  } catch {
    // Sync retry is the net; never fail the already-sent response.
  }
}

/**
 * Pushes queued rows after the response when the platform supports it, and
 * detached otherwise. Response timing never depends on which path runs.
 */
export function scheduleBackgroundDrain(ids: string[], action: WritebackAction): void {
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  running.add(finished);
  void finished.then(() => running.delete(finished));
  const job = () => drainInBackground(ids, action).finally(finish);
  void (async () => {
    try {
      const mod = (await import("next/server").catch(() => null)) as {
        after?: (fn: () => unknown) => void;
      } | null;
      if (mod && typeof mod.after === "function") {
        try {
          mod.after(job);
          return;
        } catch {
          // after() outside a request scope throws: run detached below.
        }
      }
    } catch {
      // Run detached below.
    }
    void job();
  })();
}

/** Resolves once every scheduled background drain has finished. */
export async function backgroundDrainsSettled(): Promise<void> {
  while (running.size > 0) await Promise.all([...running]);
}
