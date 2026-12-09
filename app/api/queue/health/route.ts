import { NextResponse } from "next/server";
import { nowMs } from "@/lib/clock";
import { queueHealthSummary } from "@/lib/queue";

export const dynamic = "force-dynamic";

/**
 * Lightweight health snapshot for the top progressbar. The full
 * `/api/queue` viewer (event-queue thread) returns up to 500 rows; a
 * 3px activity bar polling every 15s must not pay for that.
 */
export async function GET() {
  const { db } = await import("@/db/client");
  const now = nowMs();
  const health = await queueHealthSummary(db, now);
  return NextResponse.json(
    { depth: health.depth, oldestAgeMs: health.oldestAgeMs, fetchedAt: now },
    { headers: { "Cache-Control": "no-store" } }
  );
}
