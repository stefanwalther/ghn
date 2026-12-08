import { NextResponse } from "next/server";
import { clearTokenCache, probeConnection } from "@/lib/github";
import { readSyncStatus } from "@/lib/sync";

export const dynamic = "force-dynamic";

/**
 * The connection to GitHub and the last sync.
 *
 * The check is cached for a minute, so mounting the inbox and switching
 * routes do not each ask GitHub who the token belongs to. `?fresh=1` reads
 * the credential and asks GitHub again.
 */
export async function GET(request: Request) {
  const { db } = await import("@/db/client");
  const fresh = new URL(request.url).searchParams.get("fresh") === "1";
  // A fresh check reads the credential again too.
  if (fresh) clearTokenCache();
  const probe = await probeConnection(undefined, { fresh });
  const { lastSyncAt, pollIntervalSecs, stale } = await readSyncStatus(db);
  if (!probe.connected) {
    return NextResponse.json({
      connected: false,
      reason: probe.reason ?? "auth",
      hint: "Set GH_TOKEN or run `gh auth login` on the server and refresh.",
      lastSyncAt,
      pollIntervalSecs,
      stale: true,
    });
  }
  return NextResponse.json({
    connected: true,
    viewerLogin: probe.viewerLogin,
    lastSyncAt,
    pollIntervalSecs,
    stale,
  });
}
