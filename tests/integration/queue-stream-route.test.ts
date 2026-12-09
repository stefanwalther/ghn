import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { db } from "../support/db-client.node";
import { withEnv } from "../support/test-env";
import { writebackQueue } from "@/db/schema";
import { writeTransaction } from "@/db/tx";
import {
  clearQueuedWritebacksSync,
  drainQueue,
  enqueueWriteback,
  enqueueWritebacks,
  markWritebacksFailed,
} from "@/lib/queue";
import {
  QUEUE_STREAM_HEARTBEAT_MS,
  getQueueListenerCount,
  notifyQueueChanged,
} from "@/lib/queue-events";

vi.mock("@/db/client", async () => {
  const mod = await import("../support/db-client.node");
  return { db: mod.db };
});

const NOW = Date.parse("2026-01-15T12:00:00Z");

let restoreEnv: (() => void) | null = null;

interface SseFrame {
  raw: string;
  id?: string;
  event?: string;
  data?: string;
  comment?: string;
}

class SseReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private buffer = "";

  constructor(body: ReadableStream<Uint8Array>) {
    this.reader = body.getReader();
  }

  async nextFrame(): Promise<SseFrame> {
    for (;;) {
      const idx = this.buffer.indexOf("\n\n");
      if (idx !== -1) {
        const block = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 2);
        return parseFrame(block);
      }
      const { value, done } = await this.reader.read();
      if (done) throw new Error("SSE stream ended before next frame");
      this.buffer += this.decoder.decode(value, { stream: true });
    }
  }

  async nextSnapshot(): Promise<{ id: string; payload: Record<string, unknown> }> {
    for (;;) {
      const frame = await this.nextFrame();
      if (frame.event === "snapshot" && frame.data) {
        return {
          id: frame.id ?? "",
          payload: JSON.parse(frame.data) as Record<string, unknown>,
        };
      }
    }
  }

  async cancel(): Promise<void> {
    await this.reader.cancel();
  }
}

function parseFrame(block: string): SseFrame {
  const frame: SseFrame = { raw: block };
  for (const line of block.split("\n")) {
    if (line.startsWith(":")) {
      frame.comment = line.slice(1).trim();
    } else if (line.startsWith("id:")) {
      frame.id = line.slice(3).trim();
    } else if (line.startsWith("event:")) {
      frame.event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      frame.data = line.slice(5).trim();
    }
  }
  return frame;
}

async function openStream(controller = new AbortController()) {
  const { GET } = await import("@/app/api/queue/stream/route");
  const req = new Request("http://localhost/api/queue/stream", {
    signal: controller.signal,
  });
  const res = await GET(req);
  return { res, controller, reader: new SseReader(res.body!) };
}

beforeEach(async () => {
  restoreEnv = withEnv({ GHN_NOW: String(NOW) });
  await db.delete(writebackQueue);
});

afterEach(() => {
  vi.useRealTimers();
  restoreEnv?.();
  restoreEnv = null;
});

describe("GET /api/queue/stream", () => {
  test("returns SSE headers, retry preamble, immediate initial snapshot, and cleans up on abort", async () => {
    const { res, controller, reader } = await openStream();

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("no-cache, no-transform");
    expect(res.headers.get("Connection")).toBe("keep-alive");
    expect(res.headers.get("X-Accel-Buffering")).toBe("no");
    expect(getQueueListenerCount()).toBe(1);

    const preamble = await reader.nextFrame();
    expect(preamble.raw).toBe("retry: 3000");

    const initial = await reader.nextFrame();
    expect(initial.id).toBe("1");
    expect(initial.event).toBe("snapshot");
    expect(JSON.parse(initial.data!)).toEqual({
      items: [],
      health: { depth: 0, oldestAgeMs: 0, reasonBreakdown: {} },
      fetchedAt: NOW,
    });

    controller.abort();
    expect(getQueueListenerCount()).toBe(0);
  });

  test("pushes live snapshots on enqueue, failure, unread withdrawal, and drain", async () => {
    vi.useFakeTimers();
    const { controller, reader } = await openStream();

    try {
      const first = await reader.nextSnapshot();
      expect(first.id).toBe("1");
      expect(first.payload.items).toEqual([]);

      // Enqueue -> leading push fires immediately.
      await enqueueWriteback(db, "t_1", "done", null, NOW - 10_000);
      const afterEnqueue = await reader.nextSnapshot();
      expect(afterEnqueue.id).toBe("2");
      expect((afterEnqueue.payload.items as Array<{ threadId: string }>).map((i) => i.threadId)).toEqual([
        "t_1",
      ]);

      // Advance past coalescing window so next mutation pushes immediately.
      await vi.advanceTimersByTimeAsync(250);
      await markWritebacksFailed(db, ["t_1"], "done", "timeout");
      const afterFail = await reader.nextSnapshot();
      expect(afterFail.payload.health).toMatchObject({
        depth: 1,
        reasonBreakdown: { timeout: 1 },
      });

      // Unread withdrawal clears the row.
      await vi.advanceTimersByTimeAsync(250);
      const removed = writeTransaction(db, (tx) => clearQueuedWritebacksSync(tx, ["t_1"]));
      expect(removed).toBe(1);
      notifyQueueChanged();
      const afterUnread = await reader.nextSnapshot();
      expect(afterUnread.payload.items).toEqual([]);

      // Enqueue then drain -> settles to empty.
      await vi.advanceTimersByTimeAsync(250);
      await enqueueWritebacks(db, ["t_2", "t_3"], "read", null, NOW);
      const afterBulk = await reader.nextSnapshot();
      expect(afterBulk.payload.health).toMatchObject({ depth: 2 });

      await vi.advanceTimersByTimeAsync(250);
      await drainQueue(db, async () => ({ ok: true as const }), 2);
      const afterDrain = await reader.nextSnapshot();
      expect(afterDrain.payload.items).toEqual([]);
      expect(afterDrain.payload.health).toMatchObject({ depth: 0 });
    } finally {
      controller.abort();
    }
  });

  test("coalesces burst mutations and always settles on the final state", async () => {
    vi.useFakeTimers();
    const { controller, reader } = await openStream();

    try {
      await reader.nextSnapshot();

      // Rapid burst inside one 200 ms coalescing window.
      await enqueueWriteback(db, "b_1", "done", null, NOW - 3_000);
      await enqueueWriteback(db, "b_2", "done", null, NOW - 2_000);
      await enqueueWriteback(db, "b_3", "done", null, NOW - 1_000);

      // Leading push captured b_1 (or up to what committed before snapshot ran).
      const leading = await reader.nextSnapshot();
      expect((leading.payload.health as { depth: number }).depth).toBeGreaterThanOrEqual(1);

      // Advancing past cooldown flushes the trailing snapshot with all 3 rows.
      await vi.advanceTimersByTimeAsync(250);
      const settled = await reader.nextSnapshot();
      expect((settled.payload.items as Array<{ threadId: string }>).map((i) => i.threadId)).toEqual([
        "b_1",
        "b_2",
        "b_3",
      ]);
      expect(settled.payload.health).toMatchObject({ depth: 3 });
    } finally {
      controller.abort();
    }
  });

  test("sends keepalive comments while idle without pushing redundant snapshots", async () => {
    vi.useFakeTimers();
    const { controller, reader } = await openStream();

    try {
      await reader.nextFrame(); // retry: 3000
      const initial = await reader.nextFrame();
      expect(initial.event).toBe("snapshot");

      await vi.advanceTimersByTimeAsync(QUEUE_STREAM_HEARTBEAT_MS);
      const heartbeat = await reader.nextFrame();
      expect(heartbeat.comment).toBe("keepalive");
      expect(heartbeat.event).toBeUndefined();
      expect(heartbeat.data).toBeUndefined();
    } finally {
      controller.abort();
    }
  });

  test("cleans up listener when stream is cancelled or opened already aborted", async () => {
    const { reader, controller } = await openStream();
    expect(getQueueListenerCount()).toBe(1);
    await reader.cancel();
    // Calling abort after cancel exercises idempotent close().
    controller.abort();
    expect(getQueueListenerCount()).toBe(0);

    const aborted = new AbortController();
    aborted.abort();
    await openStream(aborted);
    expect(getQueueListenerCount()).toBe(0);
  });

  test("serializes overlapping notifications while a snapshot read is in flight", async () => {
    const queueMod = await import("@/lib/queue");
    const realRead = queueMod.readQueueSnapshot;
    let releaseFirst!: () => void;
    let calls = 0;
    const spy = vi.spyOn(queueMod, "readQueueSnapshot").mockImplementation(async (d, now) => {
      calls += 1;
      if (calls === 1) {
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
      }
      return realRead(d, now);
    });

    const controller = new AbortController();
    try {
      const { reader } = await openStream(controller);
      // Wait for first readQueueSnapshot call to enter inFlight state.
      await Promise.resolve();
      // Trigger a change while the initial snapshot read is still in flight.
      await enqueueWriteback(db, "in_flight_row", "done", null, NOW);
      releaseFirst();

      const first = await reader.nextSnapshot();
      const second = await reader.nextSnapshot();
      expect(first.id).toBe("1");
      expect(second.id).toBe("2");
      expect(
        (second.payload.items as Array<{ threadId: string }>).map((i) => i.threadId)
      ).toContain("in_flight_row");
    } finally {
      controller.abort();
      spy.mockRestore();
    }
  });

  test("closes the stream and removes its listener if snapshot reading throws", async () => {
    const queueMod = await import("@/lib/queue");
    const spy = vi
      .spyOn(queueMod, "readQueueSnapshot")
      .mockRejectedValueOnce(new Error("sqlite busy"));

    const controller = new AbortController();
    try {
      const { reader } = await openStream(controller);
      await expect(reader.nextSnapshot()).rejects.toThrow(/SSE stream ended/);
      expect(getQueueListenerCount()).toBe(0);
    } finally {
      controller.abort();
      spy.mockRestore();
    }
  });

  test("bounds buffered frames for stalled readers and flushes only the latest snapshot on resume", async () => {
    vi.useFakeTimers();
    const { controller, reader } = await openStream();

    try {
      const initial = await reader.nextSnapshot();
      expect(initial.id).toBe("1");

      // Reader stalls here; fire 4 separate notifications past the coalescing window.
      await enqueueWriteback(db, "stall_1", "done", null, NOW - 4_000);
      await vi.advanceTimersByTimeAsync(250);
      await enqueueWriteback(db, "stall_2", "done", null, NOW - 3_000);
      await vi.advanceTimersByTimeAsync(250);
      await enqueueWriteback(db, "stall_3", "done", null, NOW - 2_000);
      await vi.advanceTimersByTimeAsync(250);
      await enqueueWriteback(db, "stall_4", "done", null, NOW - 1_000);
      await vi.advanceTimersByTimeAsync(QUEUE_STREAM_HEARTBEAT_MS);

      // Only the single buffered frame (id: 2) was queued during the stall,
      // and resuming triggers one fresh snapshot (id: 3) containing all 4 rows
      // without replaying intermediate snapshots or stale keepalives.
      const buffered = await reader.nextSnapshot();
      expect(buffered.id).toBe("2");
      const resumed = await reader.nextSnapshot();
      expect(resumed.id).toBe("3");
      expect((resumed.payload.items as Array<{ threadId: string }>).map((i) => i.threadId)).toEqual([
        "stall_1",
        "stall_2",
        "stall_3",
        "stall_4",
      ]);
    } finally {
      controller.abort();
    }
  });
});
