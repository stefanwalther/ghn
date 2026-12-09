import { nowMs } from "@/lib/clock";
import { readQueueSnapshot } from "@/lib/queue";
import {
  QUEUE_STREAM_HEARTBEAT_MS,
  QUEUE_STREAM_RETRY_MS,
  subscribeQueueChanges,
} from "@/lib/queue-events";

export const dynamic = "force-dynamic";

const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
} as const;

export async function GET(request: Request) {
  const { db } = await import("@/db/client");
  const encoder = new TextEncoder();

  let cleanup: (() => void) | null = null;
  let onPull: (() => void) | null = null;

  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        let closed = false;
        let inFlight = false;
        let dirty = false;
        let seq = 0;
        let unsubscribe: (() => void) | null = null;
        let heartbeat: ReturnType<typeof setInterval> | null = null;

        const close = () => {
          if (closed) return;
          closed = true;
          if (unsubscribe) {
            unsubscribe();
            unsubscribe = null;
          }
          if (heartbeat !== null) {
            clearInterval(heartbeat);
            heartbeat = null;
          }
          request.signal.removeEventListener("abort", close);
          try {
            controller.close();
          } catch {
            // Controller may already be closed or cancelled.
          }
        };

        cleanup = close;

        if (request.signal.aborted) {
          close();
          return;
        }

        const hasDemand = (): boolean =>
          !closed && (controller.desiredSize === null || controller.desiredSize > 0);

        const enqueueText = (text: string): boolean => {
          if (closed) return false;
          try {
            controller.enqueue(encoder.encode(text));
            return true;
          } catch {
            close();
            return false;
          }
        };

        const pump = async () => {
          if (closed) return;
          if (inFlight || !hasDemand()) {
            dirty = true;
            return;
          }
          inFlight = true;
          try {
            while (!closed && hasDemand()) {
              dirty = false;
              const snapshot = await readQueueSnapshot(db, nowMs());
              if (closed) return;
              seq += 1;
              const preamble = seq === 1 ? `retry: ${QUEUE_STREAM_RETRY_MS}\n\n` : "";
              const ok = enqueueText(
                `${preamble}id: ${seq}\nevent: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`
              );
              if (!ok) return;
              if (!dirty) break;
            }
          } catch {
            close();
          } finally {
            inFlight = false;
          }
        };

        onPull = () => {
          if (dirty && !closed) {
            void pump();
          }
        };

        request.signal.addEventListener("abort", close, { once: true });
        unsubscribe = subscribeQueueChanges(() => {
          void pump();
        });

        void pump();

        heartbeat = setInterval(() => {
          if (hasDemand()) {
            enqueueText(": keepalive\n\n");
          }
        }, QUEUE_STREAM_HEARTBEAT_MS);
        (heartbeat as { unref?: () => void }).unref?.();
      },
      pull() {
        onPull?.();
      },
      cancel() {
        cleanup?.();
      },
    },
    { highWaterMark: 1 }
  );

  return new Response(stream, { headers: SSE_HEADERS });
}
