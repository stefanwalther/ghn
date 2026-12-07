import { NextResponse } from "next/server";
import { asc } from "drizzle-orm";
import { writebackQueue } from "@/db/schema";
import { nowMs } from "@/lib/clock";
import { queueHealth } from "@/lib/queue";

export const dynamic = "force-dynamic";

/** Capped snapshot: the queue is a retry buffer, not an archive. */
const QUEUE_LIST_LIMIT = 500;

export async function GET() {
  const { db } = await import("@/db/client");
  const now = nowMs();
  const [rows, health] = await Promise.all([
    db
      .select({
        id: writebackQueue.id,
        threadId: writebackQueue.threadId,
        action: writebackQueue.action,
        attempts: writebackQueue.attempts,
        lastError: writebackQueue.lastError,
        createdAt: writebackQueue.createdAt,
      })
      .from(writebackQueue)
      .orderBy(asc(writebackQueue.createdAt), asc(writebackQueue.id))
      .limit(QUEUE_LIST_LIMIT),
    queueHealth(db, now),
  ]);

  return NextResponse.json(
    { items: rows, health, fetchedAt: now },
    { headers: { "Cache-Control": "no-store" } }
  );
}
