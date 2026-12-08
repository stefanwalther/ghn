import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { notifications } from "@/db/schema";
import {
  apiBases,
  fetchCheckSummary,
  fetchDependabotAlert,
  fetchRelease,
  fetchReleaseWithUrl,
  fetchSubjectContent,
  fetchThread,
  fetchThreadComments,
  fetchWorkflowRuns,
  getStoredToken,
  isReleaseApiUrl,
  parseBranchFromTitle,
  parseDependabotAlertCoords,
  parsePullCoords,
  parseRepoCoords,
  releaseApiUrlFromHtml,
  resolveSubject,
  subjectApiUrlFromHtml,
  subjectCommentsUrlFromHtml,
} from "@/lib/github";
import { readThreadPreview, rememberThreadPreview } from "@/lib/thread-preview-cache";

export const dynamic = "force-dynamic";

function isDependabotRow(row: { subjectType?: string | null; reason: string; sourceUrl: string }): boolean {
  if (
    row.subjectType === "RepositoryDependabotAlertsThread" ||
    row.subjectType === "RepositoryVulnerabilityAlert" ||
    row.subjectType === "DependabotAlert"
  ) {
    return true;
  }
  if (row.reason === "security_alert") return true;
  return parseDependabotAlertCoords(row.sourceUrl) !== null;
}

type Row = typeof notifications.$inferSelect;
type Db = Awaited<typeof import("@/db/client")>["db"];

/**
 * The drawer preview of one notification.
 *
 * Independent GitHub reads run at the same time, so a pull request costs at
 * most two round trips: the subject and its comments together, then the
 * checks for its head commit. Successful previews are cached for a minute.
 */
export async function GET(request: Request) {
  const { db } = await import("@/db/client");
  const id = new URL(request.url).searchParams.get("id");
  if (!id) {
    return NextResponse.json({ error: "missing id" }, { status: 400 });
  }
  const rows = await db.select().from(notifications).where(eq(notifications.id, id));
  const row = rows[0];
  if (!row) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const token = await getStoredToken();
  if (!token) {
    return NextResponse.json({ error: "auth" }, { status: 503 });
  }
  const { restBase } = apiBases();
  const cached = readThreadPreview(restBase, row.id);
  if (cached !== undefined) return NextResponse.json(cached);
  const preview = await buildPreview(db, token, row);
  if (preview.status === 200) rememberThreadPreview(restBase, row.id, preview.body);
  return NextResponse.json(preview.body, { status: preview.status });
}

type Preview = { status: number; body: unknown };

const ok = (body: unknown): Preview => ({ status: 200, body });
const unavailable: Preview = { status: 422, body: { error: "preview_unavailable" } };
const fetchFailed: Preview = { status: 502, body: { error: "fetch_failed" } };

async function buildPreview(db: Db, token: string, row: Row): Promise<Preview> {
  if (row.subjectType === "CheckSuite") {
    const coords = parseRepoCoords(row.sourceUrl);
    const runs = coords
      ? await fetchWorkflowRuns(token, {
          ...coords,
          branch: parseBranchFromTitle(row.subject),
        })
      : [];
    return ok({ content: null, comments: [], checks: null, runs });
  }
  if (isDependabotRow(row)) {
    const fromHtml = subjectApiUrlFromHtml(row.sourceUrl);
    let resolvedApi =
      fromHtml && fromHtml.includes("/dependabot/alerts/")
        ? fromHtml
        : parseDependabotAlertCoords(row.sourceUrl)
          ? row.sourceUrl
          : null;
    if (!resolvedApi) {
      // Heal rows synced before alert urls were supported: re-fetch the
      // thread to recover the subject url, then persist the fixed sourceUrl.
      const fetched = await fetchThread(token, row.id);
      if (fetched.ok && fetched.data?.subjectApiUrl) {
        const snapshot = await resolveSubject(token, fetched.data);
        const html = snapshot.url;
        const api = subjectApiUrlFromHtml(html);
        if (api && api.includes("/dependabot/alerts/")) {
          resolvedApi = api;
          await db
            .update(notifications)
            .set({ sourceUrl: html })
            .where(eq(notifications.id, row.id));
        }
      }
    }
    if (!resolvedApi) return unavailable;
    const alert = await fetchDependabotAlert(token, resolvedApi);
    if (!alert) return fetchFailed;
    return ok({ content: null, comments: [], checks: null, runs: [], alert });
  }
  if (row.subjectType === "Release") {
    // The live thread carries the exact release API url (by id); the stored
    // source url carries the tag page, which maps to the get-by-tag
    // endpoint. Both are read at the same time. The live url wins: when it
    // names the release the tag read already returned, that answer is
    // reused, otherwise the live release is read.
    const tagApi = releaseApiUrlFromHtml(row.sourceUrl);
    const [fetched, byTag] = await Promise.all([
      fetchThread(token, row.id),
      tagApi ? fetchReleaseWithUrl(token, tagApi) : Promise.resolve(null),
    ]);
    const liveApi =
      fetched.ok && fetched.data?.subjectApiUrl && isReleaseApiUrl(fetched.data.subjectApiUrl)
        ? fetched.data.subjectApiUrl
        : null;
    if (!liveApi && !tagApi) return unavailable;
    const release =
      liveApi && liveApi !== byTag?.apiUrl
        ? await fetchRelease(token, liveApi)
        : (byTag?.details ?? null);
    if (!release) return fetchFailed;
    return ok({ content: null, comments: [], checks: null, runs: [], release });
  }
  const apiUrl = subjectApiUrlFromHtml(row.sourceUrl);
  if (!apiUrl) return unavailable;
  const commentsUrl = subjectCommentsUrlFromHtml(row.sourceUrl);
  const [content, comments] = await Promise.all([
    fetchSubjectContent(token, apiUrl),
    commentsUrl ? fetchThreadComments(token, commentsUrl) : Promise.resolve([]),
  ]);
  if (!content) return fetchFailed;
  const coords = parsePullCoords(apiUrl);
  const checks =
    coords && content.headSha
      ? await fetchCheckSummary(token, { ...coords, sha: content.headSha })
      : null;
  return ok({ ...content, comments, checks });
}
