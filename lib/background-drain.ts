import { getStoredToken } from "@/lib/github";
import { drainWritebacks, markWritebacksFailed, type WritebackAction } from "@/lib/queue";

// Background drains run slower than foreground retries so a 1000-item repo
// cannot trip GitHub secondary rate limits while the user keeps triaging.
const BACKGROUND_CONCURRENCY = 4;

/** Default grace window before a sweep pushes `done` write-backs to GitHub. */
export const SWEEP_UNDO_WINDOW_MS = 10_000;
/** Upper bound on client-requested drain delays. */
export const MAX_DRAIN_DELAY_MS = 15_000;

const running = new Set<Promise<void>>();

interface DelayedDrain {
  ids: Set<string>;
  action: WritebackAction;
  timer: ReturnType<typeof setTimeout>;
  trigger: () => void;
}

const delayedDrains = new Set<DelayedDrain>();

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

function startImmediateDrain(ids: string[], action: WritebackAction): void {
  if (ids.length === 0) return;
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

/**
 * Pushes queued rows after the response when the platform supports it, and
 * detached otherwise. When `delayMs > 0` (used by Resolved & FYI sweeps), the
 * push waits out the undo grace window so a quick Undo can withdraw rows from
 * `writeback_queue` before GitHub is ever called.
 */
export function scheduleBackgroundDrain(
  ids: string[],
  action: WritebackAction,
  opts?: { delayMs?: number }
): void {
  if (ids.length === 0) return;
  // Drop any superseded delayed drain entries for these threads before
  // scheduling the newer write-back intent.
  cancelDelayedDrainsForIds(ids);
  const rawDelay = opts?.delayMs ?? 0;
  const delayMs =
    Number.isFinite(rawDelay) && rawDelay > 0
      ? Math.min(MAX_DRAIN_DELAY_MS, Math.round(rawDelay))
      : 0;
  if (delayMs <= 0) {
    startImmediateDrain(ids, action);
    return;
  }

  const remaining = new Set(ids);
  const entry: DelayedDrain = {
    ids: remaining,
    action,
    timer: undefined as unknown as ReturnType<typeof setTimeout>,
    trigger() {
      if (!delayedDrains.has(entry)) return;
      delayedDrains.delete(entry);
      clearTimeout(entry.timer);
      const pendingIds = [...remaining];
      if (pendingIds.length > 0) {
        startImmediateDrain(pendingIds, action);
      }
    },
  };
  entry.timer = setTimeout(() => entry.trigger(), delayMs);
  if (typeof entry.timer === "object" && typeof entry.timer.unref === "function") {
    entry.timer.unref();
  }
  delayedDrains.add(entry);
}

/**
 * Thread ids currently held inside an unfired undo delay window. Sync routes
 * skip these ids during queue drains so an automatic poll or manual refresh
 * never pushes a swept thread to GitHub before its undo grace window ends.
 */
export function delayedDrainIds(): Set<string> {
  const ids = new Set<string>();
  for (const entry of delayedDrains) {
    for (const id of entry.ids) ids.add(id);
  }
  return ids;
}

/**
 * Withdraws `ids` from any delayed drain still waiting out its undo window
 * and returns the ids actually intercepted before firing.
 * Cancels the timer outright when every id in that batch was undone.
 */
export function cancelDelayedDrainsForIds(ids: readonly string[]): Set<string> {
  const withdrawn = new Set<string>();
  if (ids.length === 0 || delayedDrains.size === 0) return withdrawn;
  for (const entry of [...delayedDrains]) {
    for (const id of ids) {
      if (entry.ids.delete(id)) withdrawn.add(id);
    }
    if (entry.ids.size === 0) {
      clearTimeout(entry.timer);
      delayedDrains.delete(entry);
    }
  }
  return withdrawn;
}

/** Fires every delayed drain immediately without waiting out its timer. */
export function flushDelayedDrains(): void {
  for (const entry of [...delayedDrains]) {
    entry.trigger();
  }
}

/** Cancels every waiting delayed drain timer (used by test cleanup). */
export function cancelAllDelayedDrains(): void {
  for (const entry of [...delayedDrains]) {
    clearTimeout(entry.timer);
    delayedDrains.delete(entry);
  }
}

/** Resolves once every active background drain has finished. */
export async function backgroundDrainsSettled(): Promise<void> {
  while (running.size > 0) await Promise.all([...running]);
}
