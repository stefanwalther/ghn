import { afterEach, describe, expect, test, vi } from "vitest";
import {
  QUEUE_NOTIFY_COALESCE_MS,
  QueueEventBus,
  getQueueEventBus,
  getQueueListenerCount,
  notifyQueueChanged,
  resetQueueEventBus,
  subscribeQueueChanges,
} from "@/lib/queue-events";

afterEach(() => {
  vi.useRealTimers();
  resetQueueEventBus();
});

describe("QueueEventBus", () => {
  test("emits immediately on leading notify, coalesces bursts, and flushes trailing once", () => {
    vi.useFakeTimers();
    const bus = new QueueEventBus(200);
    const listener = vi.fn();
    bus.subscribe(listener);

    // Leading notification fires synchronously.
    bus.notify();
    expect(listener).toHaveBeenCalledTimes(1);

    // Burst notifications within the 200 ms cooldown coalesce into one trailing emit.
    vi.advanceTimersByTime(50);
    bus.notify();
    vi.advanceTimersByTime(50);
    bus.notify();
    bus.notify();
    expect(listener).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(100);
    expect(listener).toHaveBeenCalledTimes(2);

    // Once quiet, no further trailing emits occur.
    vi.advanceTimersByTime(1_000);
    expect(listener).toHaveBeenCalledTimes(2);

    // After cooldown expires, the next notify fires immediately again.
    bus.notify();
    expect(listener).toHaveBeenCalledTimes(3);
  });

  test("subscribe returns an idempotent unsubscribe and tracks listener count", () => {
    const bus = new QueueEventBus(50);
    const a = vi.fn();
    const b = vi.fn();

    const unsubA = bus.subscribe(a);
    const unsubB = bus.subscribe(b);
    expect(bus.listenerCount()).toBe(2);

    bus.notify();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);

    unsubA();
    unsubA();
    expect(bus.listenerCount()).toBe(1);

    bus.reset();
    expect(bus.listenerCount()).toBe(0);
    unsubB();
    expect(bus.listenerCount()).toBe(0);
  });

  test("isolates listener errors so remaining subscribers still receive notifications", () => {
    const bus = new QueueEventBus(0);
    const bad = vi.fn(() => {
      throw new Error("listener boom");
    });
    const good = vi.fn();
    bus.subscribe(bad);
    bus.subscribe(good);

    expect(() => bus.notify()).not.toThrow();
    expect(good).toHaveBeenCalledTimes(1);
  });

  test("calls unref on trailing timer and reset cancels pending trailing emits", () => {
    vi.useFakeTimers();
    const unref = vi.fn();
    const realSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number
    ) => {
      const handle = realSetTimeout(fn, ms);
      return Object.assign(handle, { unref });
    }) as unknown as typeof setTimeout);

    try {
      const bus = new QueueEventBus(200);
      const listener = vi.fn();
      bus.subscribe(listener);
      bus.notify();
      bus.notify();

      expect(unref).toHaveBeenCalled();
      bus.reset();
      vi.advanceTimersByTime(500);
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  test("anchors the singleton bus on globalThis.__ghnQueueEvents with default 200 ms window", () => {
    expect(QUEUE_NOTIFY_COALESCE_MS).toBe(200);
    const bus = getQueueEventBus();
    expect(
      (globalThis as { __ghnQueueEvents?: QueueEventBus }).__ghnQueueEvents
    ).toBe(bus);

    const listener = vi.fn();
    const unsub = subscribeQueueChanges(listener);
    expect(getQueueListenerCount()).toBe(1);
    notifyQueueChanged();
    expect(listener).toHaveBeenCalledTimes(1);

    unsub();
    expect(getQueueListenerCount()).toBe(0);
  });
});
