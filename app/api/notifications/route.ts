import { NextResponse } from "next/server";
import { nowMs } from "@/lib/clock";
import { decodeCursor, parseBucket, parsePageLimit, readInboxPage } from "@/lib/notifications-query";
import { parseInboxFilters } from "@/lib/view-state";
import { readSyncStatus } from "@/lib/sync";
import { failedWritebackDepth } from "@/lib/queue";

export const dynamic = "force-dynamic";

/**
 * One page of the inbox. `limit` sets the page size (1..400, 200 by
 * default) and `cursor` continues from the `nextCursor` of the page before.
 * The facets, the digest groups and `totalCount` cover every matching row
 * on every page.
 */
export async function GET(request: Request) {
  const { db } = await import("@/db/client");
  const url = new URL(request.url);
  const rawCursor = url.searchParams.get("cursor");
  const cursor = rawCursor === null ? null : decodeCursor(rawCursor);
  if (rawCursor !== null && cursor === null) {
    return NextResponse.json({ error: "invalid cursor" }, { status: 400 });
  }
  const filters = parseInboxFilters(url.searchParams);
  const bucket = parseBucket(url.searchParams.get("bucket"));
  const limit = parsePageLimit(url.searchParams.get("limit"));
  const now = nowMs();

  const { lastSyncAt, stale } = await readSyncStatus(db, now);
  // Only pushes that already failed are waiting on GitHub. Rows queued by a
  // triage action a moment ago are still being delivered in the background.
  const queueDepth = await failedWritebackDepth(db);
  const page = await readInboxPage(db, { filters, now, bucket }, { limit, cursor });

  return NextResponse.json({ now, lastSyncAt, stale, queueDepth, ...page });
}
