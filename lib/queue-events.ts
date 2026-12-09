/**
 * In-process event bus for `writeback_queue` mutations.
 *
 * Anchored on `globalThis` (matching `db/client.ts`) so Next.js dev HMR
 * and route chunks share one listener registry. Leading-plus-trailing
 * coalescing delivers the first change immediately and caps burst drains
 * so subscribers never flood SQLite or the browser.
 */

export const QUEUE_NOTIFY_COALESCE_MS = 200;
export const QUEUE_STREAM_HEARTBEAT_MS = 25_000;
export const QUEUE_STREAM_RETRY_MS = 3_000;

export type QueueChangeListener = () => void;

export class QueueEventBus {
  private readonly listeners = new Set<QueueChangeListener>();
  private readonly coalesceMs: number;
  private lastEmitAt: number | null = null;
  private pending = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(coalesceMs: number = QUEUE_NOTIFY_COALESCE_MS) {
    this.coalesceMs = coalesceMs;
  }

  subscribe(listener: QueueChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  listenerCount(): number {
    return this.listeners.size;
  }

  notify(): void {
    if (this.listeners.size === 0) return;

    if (this.coalesceMs <= 0) {
      this.emit();
      return;
    }

    const now = Date.now();
    const elapsed = this.lastEmitAt === null ? this.coalesceMs : now - this.lastEmitAt;

    if (this.timer === null && elapsed >= this.coalesceMs) {
      this.lastEmitAt = now;
      this.emit();
      return;
    }

    this.pending = true;
    if (this.timer === null) {
      const delay = Math.max(0, this.coalesceMs - elapsed);
      this.timer = setTimeout(() => {
        this.timer = null;
        if (!this.pending) return;
        this.pending = false;
        this.lastEmitAt = Date.now();
        this.emit();
      }, delay);
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  reset(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.listeners.clear();
    this.pending = false;
    this.lastEmitAt = null;
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors so remaining listeners still receive updates.
      }
    }
  }
}

declare global {
  var __ghnQueueEvents: QueueEventBus | undefined;
}

export function getQueueEventBus(): QueueEventBus {
  globalThis.__ghnQueueEvents ??= new QueueEventBus(QUEUE_NOTIFY_COALESCE_MS);
  return globalThis.__ghnQueueEvents;
}

export function subscribeQueueChanges(listener: QueueChangeListener): () => void {
  return getQueueEventBus().subscribe(listener);
}

export function notifyQueueChanged(): void {
  getQueueEventBus().notify();
}

export function getQueueListenerCount(): number {
  return getQueueEventBus().listenerCount();
}

export function resetQueueEventBus(): void {
  getQueueEventBus().reset();
}
