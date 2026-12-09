import { NextResponse } from "next/server";
import { nowMs } from "@/lib/clock";
import { readQueueSnapshot } from "@/lib/queue";

export const dynamic = "force-dynamic";

export async function GET() {
  const { db } = await import("@/db/client");
  const snapshot = await readQueueSnapshot(db, nowMs());

  return NextResponse.json(snapshot, {
    headers: { "Cache-Control": "no-store" },
  });
}
