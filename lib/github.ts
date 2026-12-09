function apiBase(): string {
  return apiBases().restBase;
}

export interface ApiBases {
  restBase: string;
  graphqlUrl: string;
}

export function apiBases(): ApiBases {
  const override = (process.env.GHN_API_BASE ?? "").trim().replace(/\/+$/, "");
  if (override) {
    const graphqlUrl = override.endsWith("/api/v3")
      ? override.replace(/\/api\/v3$/, "/api/graphql")
      : `${override}/graphql`;
    return { restBase: override, graphqlUrl };
  }
  const host = (process.env.GH_HOST ?? "github.com").trim() || "github.com";
  if (host === "github.com") {
    return { restBase: "https://api.github.com", graphqlUrl: "https://api.github.com/graphql" };
  }
  return { restBase: `https://${host}/api/v3`, graphqlUrl: `https://${host}/api/graphql` };
}
const API_VERSION = "2022-11-28";

// Upper bound for a single GitHub mutating/read call issued from a bulk or
// sync fan-out. Without this, one stalled connection hangs the whole batch
// (and the UI busy state with it); a timeout surfaces as "network" so the
// caller can queue the write-back for retry.
const WRITE_TIMEOUT_MS = 10_000;

/**
 * Upper bound for a single read. A stalled connection used to hang a
 * preview, a sync or a status check with no end; a timeout now ends as the
 * helper's ordinary network failure instead.
 */
export const READ_TIMEOUT_MS = 10_000;

function readSignal(): AbortSignal {
  return AbortSignal.timeout(READ_TIMEOUT_MS);
}

export interface GhThread {
  id: string;
  unread: boolean;
  reason: string;
  updatedAt: number;
  subjectTitle: string;
  subjectType: string;
  subjectApiUrl: string;
  repoFullName: string;
  repoOwnerLogin: string;
  repoHtmlUrl: string;
  threadUrl: string;
}

export type SyncFailureReason = "auth" | "rate_limited" | "network" | "unknown";

export interface GhResult<T> {
  ok: boolean;
  data?: T;
  reason?: SyncFailureReason;
  status?: number;
}

function baseHeaders(token: string): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": API_VERSION,
  };
}

export function classifyStatus(status: number, res?: Response): SyncFailureReason {
  if (status === 401) return "auth";
  if (status === 403) {
    const remaining = res?.headers.get("x-ratelimit-remaining");
    if (remaining === "0") return "rate_limited";
    return "auth";
  }
  if (status === 429) return "rate_limited";
  return "unknown";
}

function envToken(): string | null {
  for (const key of ["GH_TOKEN", "GITHUB_TOKEN"]) {
    const value = process.env[key]?.trim();
    if (value) return value;
  }
  return null;
}

/** How long the `gh` helper's answer is reused before asking it again. */
const TOKEN_TTL_MS = 60_000;

type TokenCacheEntry = { token: string; expiresAt: number };

let tokenEntry: TokenCacheEntry | null = null;
let tokenLookup: Promise<string | null> | null = null;
// Bumped on every clear so a lookup that started before the clear cannot
// store its now outdated answer.
let tokenGeneration = 0;

async function askHelper(): Promise<string | null> {
  try {
    const { $ } = await import("bun");
    const out = await $`gh auth token`.quiet().nothrow().text();
    const token = out.trim();
    return token || null;
  } catch {
    return null;
  }
}

/**
 * The `gh` helper's token, asked at most once a minute.
 *
 * Asking spawns a process, and every status route used to do it on every
 * request. Concurrent callers share one lookup. A missing token is not
 * kept, so the first request after `gh auth login` sees the new login.
 */
function helperToken(): Promise<string | null> {
  if (tokenEntry && tokenEntry.expiresAt > Date.now()) return Promise.resolve(tokenEntry.token);
  if (tokenLookup) return tokenLookup;
  const generation = tokenGeneration;
  const lookup = askHelper()
    .then((token) => {
      if (token && generation === tokenGeneration) {
        tokenEntry = { token, expiresAt: Date.now() + TOKEN_TTL_MS };
      }
      return token;
    })
    .finally(() => {
      if (tokenLookup === lookup) tokenLookup = null;
    });
  tokenLookup = lookup;
  return lookup;
}

/** Forget the cached `gh` helper token so the next read asks again. */
export function clearTokenCache(): void {
  tokenGeneration += 1;
  tokenEntry = null;
  tokenLookup = null;
}

function readToken(): Promise<string | null> {
  // An explicit override wins over everything else. An explicitly empty
  // value means "no token at all" and never falls back, which is how the
  // test suite guarantees it cannot reach a real GitHub account on a
  // machine where `gh` is authenticated.
  if ("GHN_TOKEN" in process.env) {
    const override = process.env.GHN_TOKEN?.trim() ?? "";
    return Promise.resolve(override || null);
  }
  // Tokens from the environment are cheap to read and may change between
  // requests, so they are never cached.
  const fromEnv = envToken();
  if (fromEnv) return Promise.resolve(fromEnv);
  return helperToken();
}

export async function getStoredToken(): Promise<string | null> {
  return readToken();
}

/**
 * Whether the credential was explicitly switched off.
 *
 * The test suite sets an empty token so that no check can reach a real
 * GitHub account. Code that falls back to the local `gh` helper has to
 * honour that, otherwise the fallback walks straight past the switch.
 */
export function tokenDisabled(): boolean {
  return "GHN_TOKEN" in process.env && !process.env.GHN_TOKEN?.trim();
}

export interface ConnectionProbe {
  connected: boolean;
  viewerLogin: string | null;
  reason?: SyncFailureReason;
}

/** How long a successful connection check is reused. */
const PROBE_TTL_MS = 60_000;
/** How long a failed check is reused, so a flapping network is retried soon. */
const PROBE_FAILURE_TTL_MS = 5_000;
/** Distinct (API base, token) pairs kept; there is normally just one. */
const PROBE_CACHE_LIMIT = 16;

type ProbeCacheEntry = { result: ConnectionProbe; expiresAt: number };

const probeCache = new Map<string, ProbeCacheEntry>();
let probeGeneration = 0;

/**
 * The connection cache key for an API base and token: a SHA-256 digest, so
 * the token itself is never held as a map key.
 */
export async function connectionCacheKey(base: string, token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${base}\0${token}`));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Forget every cached connection check. */
export function clearConnectionCache(): void {
  probeGeneration += 1;
  probeCache.clear();
}

function rememberProbe(key: string, result: ConnectionProbe): void {
  const now = Date.now();
  for (const [k, entry] of probeCache) {
    if (entry.expiresAt <= now) probeCache.delete(k);
  }
  probeCache.delete(key);
  while (probeCache.size >= PROBE_CACHE_LIMIT) {
    const oldest = probeCache.keys().next().value;
    if (oldest === undefined) break;
    probeCache.delete(oldest);
  }
  const ttl = result.connected ? PROBE_TTL_MS : PROBE_FAILURE_TTL_MS;
  probeCache.set(key, { result, expiresAt: now + ttl });
}

async function requestViewer(base: string, token: string): Promise<ConnectionProbe> {
  try {
    const res = await fetch(`${base}/user`, { headers: baseHeaders(token), signal: readSignal() });
    if (!res.ok) {
      return { connected: false, viewerLogin: null, reason: classifyStatus(res.status, res) };
    }
    const payload = (await res.json()) as { login?: string };
    return { connected: true, viewerLogin: payload.login ?? null };
  } catch {
    return { connected: false, viewerLogin: null, reason: "network" };
  }
}

/**
 * Asks GitHub who the token belongs to.
 *
 * A connected answer is reused for a minute and a failure for five seconds.
 * An auth rejection is never reused: it drops the cached answer and the
 * cached helper token, so a re-authenticated `gh` is picked up at once.
 * Pass `fresh` to skip the cache, as an explicit sync does.
 */
export async function probeConnection(
  tokenOverride?: string | null,
  options: { fresh?: boolean } = {}
): Promise<ConnectionProbe> {
  const token = tokenOverride === undefined ? await readToken() : tokenOverride;
  if (!token) {
    return { connected: false, viewerLogin: null, reason: "auth" };
  }
  const base = apiBase();
  const key = await connectionCacheKey(base, token);
  if (!options.fresh) {
    const hit = probeCache.get(key);
    if (hit && hit.expiresAt > Date.now()) return { ...hit.result };
  }
  const generation = probeGeneration;
  const result = await requestViewer(base, token);
  if (result.reason === "auth") {
    probeCache.delete(key);
    clearTokenCache();
  } else if (generation === probeGeneration) {
    rememberProbe(key, result);
  }
  return { ...result };
}

function parseThread(raw: Record<string, unknown>): GhThread | null {
  const id = raw.id;
  const subject = raw.subject as Record<string, unknown> | undefined;
  const repository = raw.repository as Record<string, unknown> | undefined;
  const owner = repository?.owner as Record<string, unknown> | undefined;
  if (typeof id !== "string" && typeof id !== "number") return null;
  if (!subject || !repository) return null;
  const updatedAt = Date.parse(String(raw.updated_at ?? ""));
  if (Number.isNaN(updatedAt)) return null;
  return {
    id: String(id),
    unread: raw.unread === true,
    reason: String(raw.reason ?? "subscribed"),
    updatedAt,
    subjectTitle: String(subject.title ?? "Untitled"),
    subjectType: String(subject.type ?? "Issue"),
    subjectApiUrl: String(subject.url ?? ""),
    repoFullName: String(repository.full_name ?? ""),
    repoOwnerLogin: String(owner?.login ?? ""),
    repoHtmlUrl: String(repository.html_url ?? ""),
    threadUrl: String(raw.url ?? ""),
  };
}

function nextPageUrl(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="next"/);
    if (match?.[1]) return match[1];
  }
  return null;
}

export interface ListNotificationsResult {
  threads: GhThread[];
  notModified: boolean;
  lastModified: string | null;
  pollIntervalSecs: number;
}

async function listNotificationsAt(
  token: string,
  initialUrl: string,
  ifModifiedSince?: string | null
): Promise<GhResult<ListNotificationsResult>> {
  try {
    let url: string | null = initialUrl;
    const threads: GhThread[] = [];
    let lastModified: string | null = null;
    let pollIntervalSecs = 60;
    let firstPage = true;
    while (url) {
      const headers: Record<string, string> = baseHeaders(token);
      if (firstPage && ifModifiedSince) {
        headers["If-Modified-Since"] = ifModifiedSince;
      }
      const res = await fetch(url, { headers, signal: readSignal() });
      if (res.status === 304) {
        return {
          ok: true,
          data: {
            threads: [],
            notModified: true,
            lastModified: ifModifiedSince ?? null,
            pollIntervalSecs,
          },
        };
      }
      if (!res.ok) {
        return { ok: false, reason: classifyStatus(res.status, res), status: res.status };
      }
      lastModified = res.headers.get("last-modified") ?? lastModified;
      const poll = res.headers.get("x-poll-interval");
      if (poll) {
        const n = Number.parseInt(poll, 10);
        if (!Number.isNaN(n) && n > 0) pollIntervalSecs = n;
      }
      const payload = (await res.json()) as Record<string, unknown>[];
      if (Array.isArray(payload)) {
        for (const raw of payload) {
          const thread = parseThread(raw);
          if (thread) threads.push(thread);
        }
      }
      firstPage = false;
      url = nextPageUrl(res.headers.get("link"));
    }
    return { ok: true, data: { threads, notModified: false, lastModified, pollIntervalSecs } };
  } catch {
    return { ok: false, reason: "network" };
  }
}

export async function listNotifications(
  token: string,
  opts: { since?: string | null; ifModifiedSince?: string | null; full?: boolean }
): Promise<GhResult<ListNotificationsResult>> {
  const params = new URLSearchParams({
    all: "true",
    per_page: "50",
  });
  if (!opts.full && opts.since) params.set("since", opts.since);
  const initialUrl = `${apiBase()}/notifications?${params.toString()}`;
  return listNotificationsAt(token, initialUrl, opts.full ? null : opts.ifModifiedSince);
}

/**
 * Lists every notification thread (read and unread) for a single repository,
 * omitting `since` and conditional headers so a force sync always reconciles
 * that repository against GitHub's live state.
 */
export async function listRepoNotifications(
  token: string,
  fullName: string
): Promise<GhResult<ListNotificationsResult>> {
  const parts = fullName.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, reason: "unknown", status: 400 };
  }
  const params = new URLSearchParams({
    all: "true",
    per_page: "50",
  });
  const owner = encodeURIComponent(parts[0]);
  const repo = encodeURIComponent(parts[1]);
  const initialUrl = `${apiBase()}/repos/${owner}/${repo}/notifications?${params.toString()}`;
  return listNotificationsAt(token, initialUrl, null);
}

export async function fetchThread(
  token: string,
  threadId: string
): Promise<GhResult<GhThread>> {
  try {
    const res = await fetch(`${apiBase()}/notifications/threads/${threadId}`, {
      headers: baseHeaders(token),
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    });
    if (!res.ok) {
      return { ok: false, reason: classifyStatus(res.status, res), status: res.status };
    }
    const payload = (await res.json()) as Record<string, unknown>;
    const thread = parseThread(payload);
    if (!thread) {
      return { ok: false, reason: "unknown", status: res.status };
    }
    return { ok: true, data: thread };
  } catch {
    return { ok: false, reason: "network" };
  }
}

async function writeThread(
  token: string,
  threadId: string,
  method: "PATCH" | "DELETE"
): Promise<GhResult<void>> {
  try {
    const res = await fetch(`${apiBase()}/notifications/threads/${threadId}`, {
      method,
      headers: baseHeaders(token),
      // Bound each write so one stalled connection cannot hang a bulk
      // triage (which would leave the UI's busy state stuck on).
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    });
    if (res.status === 205 || res.status === 204 || res.status === 200) {
      return { ok: true };
    }
    return { ok: false, reason: classifyStatus(res.status, res), status: res.status };
  } catch {
    return { ok: false, reason: "network" };
  }
}

export function markThreadRead(token: string, threadId: string): Promise<GhResult<void>> {
  return writeThread(token, threadId, "PATCH");
}

export function markThreadDone(token: string, threadId: string): Promise<GhResult<void>> {
  return writeThread(token, threadId, "DELETE");
}

export async function setSubscriptionIgnored(
  token: string,
  threadId: string,
  ignored: boolean
): Promise<GhResult<void>> {
  try {
    const res = await fetch(`${apiBase()}/notifications/threads/${threadId}/subscription`, {
      method: "PUT",
      headers: { ...baseHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({ ignored }),
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    });
    if (res.ok) return { ok: true };
    return { ok: false, reason: classifyStatus(res.status, res), status: res.status };
  } catch {
    return { ok: false, reason: "network" };
  }
}

function deriveFallbackUrl(thread: GhThread): string {
  if (thread.subjectApiUrl) {
    const dependabot = thread.subjectApiUrl.match(
      /\/repos\/([^/]+\/[^/]+)\/dependabot\/alerts\/(\d+)/
    );
    if (dependabot?.[1] && dependabot?.[2]) {
      return `https://github.com/${dependabot[1]}/security/dependabot/${dependabot[2]}`;
    }
    const match = thread.subjectApiUrl.match(
      /\/repos\/([^/]+\/[^/]+)\/(issues|pulls)\/(\d+)/
    );
    if (match?.[1] && match?.[2] && match?.[3]) {
      const kind = match[2] === "pulls" ? "pull" : "issues";
      return `https://github.com/${match[1]}/${kind}/${match[3]}`;
    }
  }
  return thread.repoHtmlUrl || `https://github.com/${thread.repoFullName}`;
}

export async function checkRepoExists(token: string, fullName: string): Promise<boolean | null> {
  try {
    const res = await fetch(`${apiBase()}/repos/${fullName}`, { headers: baseHeaders(token), signal: readSignal() });
    if (res.status === 404) return false;
    if (res.ok) return true;
    return null;
  } catch {
    return null;
  }
}

export function subjectApiUrlFromHtml(htmlUrl: string): string | null {
  const dependabot = htmlUrl.match(
    /^https:\/\/github\.com\/([^/]+\/[^/]+)\/security\/dependabot\/(\d+)/
  );
  if (dependabot?.[1] && dependabot?.[2]) {
    return `${apiBase()}/repos/${dependabot[1]}/dependabot/alerts/${dependabot[2]}`;
  }
  const match = htmlUrl.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/(pull|issues)\/(\d+)/);
  if (!match?.[1] || !match?.[2] || !match?.[3]) return null;
  const kind = match[2] === "pull" ? "pulls" : "issues";
  return `${apiBase()}/repos/${match[1]}/${kind}/${match[3]}`;
}

export interface DependabotAlertCoords {
  owner: string;
  repo: string;
  number: number;
}

export function parseDependabotAlertCoordsFromApi(apiUrl: string): DependabotAlertCoords | null {
  // Host agnostic on purpose: the API base is overridable, and this parser
  // has to recognise the url the configured base produces.
  const match = apiUrl.match(
    /^(?:https?:\/\/[^/]+)?(?:\/api\/v3)?\/repos\/([^/]+)\/([^/]+)\/dependabot\/alerts\/(\d+)/
  );
  if (!match?.[1] || !match?.[2] || !match?.[3]) return null;
  return { owner: match[1], repo: match[2], number: Number.parseInt(match[3], 10) };
}

export function parseDependabotAlertCoordsFromHtml(htmlUrl: string): DependabotAlertCoords | null {
  const match = htmlUrl.match(
    /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/security\/dependabot\/(\d+)/
  );
  if (!match?.[1] || !match?.[2] || !match?.[3]) return null;
  return { owner: match[1], repo: match[2], number: Number.parseInt(match[3], 10) };
}

export function parseDependabotAlertCoords(input: string): DependabotAlertCoords | null {
  return parseDependabotAlertCoordsFromApi(input) ?? parseDependabotAlertCoordsFromHtml(input);
}

export interface DependabotAlertDetails {
  number: number;
  state: string | null;
  htmlUrl: string;
  packageName: string | null;
  ecosystem: string | null;
  manifestPath: string | null;
  scope: string | null;
  severity: string | null;
  summary: string | null;
  description: string | null;
  cveId: string | null;
  ghsaId: string | null;
  vulnerableRange: string | null;
  patchedVersion: string | null;
  createdAt: number | null;
  fixedAt: number | null;
  dismissedAt: number | null;
  dismissedReason: string | null;
}

export async function fetchDependabotAlert(
  token: string,
  apiUrl: string
): Promise<DependabotAlertDetails | null> {
  try {
    const res = await fetch(apiUrl, { headers: baseHeaders(token), signal: readSignal() });
    if (!res.ok) return null;
    const payload = (await res.json()) as {
      number?: unknown;
      state?: unknown;
      html_url?: unknown;
      dependency?: unknown;
      security_advisory?: unknown;
      security_vulnerability?: unknown;
      created_at?: unknown;
      fixed_at?: unknown;
      dismissed_at?: unknown;
      dismissed_reason?: unknown;
    };
    if (typeof payload.number !== "number" || typeof payload.html_url !== "string") {
      return null;
    }
    const dependency = payload.dependency as {
      package?: { ecosystem?: unknown; name?: unknown };
      manifest_path?: unknown;
      scope?: unknown;
    } | null | undefined;
    const advisory = payload.security_advisory as {
      summary?: unknown;
      description?: unknown;
      severity?: unknown;
      cve_id?: unknown;
      ghsa_id?: unknown;
    } | null | undefined;
    const vuln = payload.security_vulnerability as {
      vulnerable_version_range?: unknown;
      first_patched_version?: { identifier?: unknown } | null;
    } | null | undefined;
    const toMs = (v: unknown): number | null => {
      if (typeof v !== "string") return null;
      const ms = Date.parse(v);
      return Number.isNaN(ms) ? null : ms;
    };
    return {
      number: payload.number,
      state: typeof payload.state === "string" ? payload.state : null,
      htmlUrl: payload.html_url,
      packageName:
        typeof dependency?.package?.name === "string" ? dependency.package.name : null,
      ecosystem:
        typeof dependency?.package?.ecosystem === "string"
          ? dependency.package.ecosystem
          : null,
      manifestPath:
        typeof dependency?.manifest_path === "string" ? dependency.manifest_path : null,
      scope: typeof dependency?.scope === "string" ? dependency.scope : null,
      severity: typeof advisory?.severity === "string" ? advisory.severity : null,
      summary: typeof advisory?.summary === "string" ? advisory.summary : null,
      description: typeof advisory?.description === "string" ? advisory.description : null,
      cveId: typeof advisory?.cve_id === "string" ? advisory.cve_id : null,
      ghsaId: typeof advisory?.ghsa_id === "string" ? advisory.ghsa_id : null,
      vulnerableRange:
        typeof vuln?.vulnerable_version_range === "string"
          ? vuln.vulnerable_version_range
          : null,
      patchedVersion:
        typeof vuln?.first_patched_version?.identifier === "string"
          ? vuln.first_patched_version.identifier
          : null,
      createdAt: toMs(payload.created_at),
      fixedAt: toMs(payload.fixed_at),
      dismissedAt: toMs(payload.dismissed_at),
      dismissedReason:
        typeof payload.dismissed_reason === "string" ? payload.dismissed_reason : null,
    };
  } catch {
    return null;
  }
}

export interface ReleaseCoords {
  owner: string;
  repo: string;
  tag: string;
}

export function parseReleaseTagFromHtml(htmlUrl: string): ReleaseCoords | null {
  const match = htmlUrl.match(
    /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/tag\/(.+)/
  );
  if (!match?.[1] || !match?.[2] || !match?.[3]) return null;
  return { owner: match[1], repo: match[2], tag: match[3] };
}

export function releaseApiUrlFromHtml(htmlUrl: string): string | null {
  const coords = parseReleaseTagFromHtml(htmlUrl);
  if (!coords) return null;
  return `${apiBase()}/repos/${coords.owner}/${coords.repo}/releases/tags/${coords.tag}`;
}

export function isReleaseApiUrl(apiUrl: string): boolean {
  // Host agnostic on purpose: the API base is overridable, and the release
  // check has to work against the local GitHub stand-in too.
  return /\/repos\/[^/]+\/[^/]+\/releases\/.+/.test(apiUrl);
}

export interface ReleaseAsset {
  name: string;
  size: number | null;
  downloadUrl: string | null;
}

export interface ReleaseDetails {
  name: string | null;
  tagName: string;
  body: string | null;
  draft: boolean;
  prerelease: boolean;
  authorLogin: string | null;
  publishedAt: number | null;
  htmlUrl: string;
  targetRef: string | null;
  assets: ReleaseAsset[];
}

export function releaseBadgeKind(input: {
  draft: boolean;
  prerelease: boolean;
}): "draft" | "pre-release" | null {
  if (input.draft) return "draft";
  if (input.prerelease) return "pre-release";
  return null;
}

export async function fetchRelease(
  token: string,
  apiUrl: string
): Promise<ReleaseDetails | null> {
  return (await fetchReleaseWithUrl(token, apiUrl))?.details ?? null;
}

/**
 * A release plus the API url GitHub names it by. A release read by tag
 * reports its by-id url, which is what a notification thread links to, so
 * the two can be matched without reading the release twice.
 */
export async function fetchReleaseWithUrl(
  token: string,
  apiUrl: string
): Promise<{ details: ReleaseDetails; apiUrl: string | null } | null> {
  try {
    const res = await fetch(apiUrl, { headers: baseHeaders(token), signal: readSignal() });
    if (!res.ok) return null;
    const payload = (await res.json()) as {
      url?: unknown;
      tag_name?: unknown;
      name?: unknown;
      body?: unknown;
      draft?: unknown;
      prerelease?: unknown;
      author?: unknown;
      html_url?: unknown;
      published_at?: unknown;
      created_at?: unknown;
      target_commitish?: unknown;
      assets?: unknown;
    };
    if (
      typeof payload.tag_name !== "string" ||
      !payload.tag_name ||
      typeof payload.html_url !== "string"
    ) {
      return null;
    }
    const author = payload.author as { login?: unknown } | null | undefined;
    const toMs = (v: unknown): number | null => {
      if (typeof v !== "string") return null;
      const ms = Date.parse(v);
      return Number.isNaN(ms) ? null : ms;
    };
    const rawAssets = Array.isArray(payload.assets) ? payload.assets : [];
    const assets: ReleaseAsset[] = [];
    for (const raw of rawAssets) {
      if (typeof raw !== "object" || raw === null) continue;
      const entry = raw as {
        name?: unknown;
        size?: unknown;
        browser_download_url?: unknown;
      };
      if (typeof entry.name !== "string" || !entry.name) continue;
      assets.push({
        name: entry.name,
        size: typeof entry.size === "number" ? entry.size : null,
        downloadUrl:
          typeof entry.browser_download_url === "string"
            ? entry.browser_download_url
            : null,
      });
    }
    const details: ReleaseDetails = {
      name: typeof payload.name === "string" && payload.name ? payload.name : null,
      tagName: payload.tag_name,
      body: typeof payload.body === "string" && payload.body ? payload.body : null,
      draft: payload.draft === true,
      prerelease: payload.prerelease === true,
      authorLogin:
        typeof author?.login === "string" && author.login ? author.login : null,
      publishedAt: toMs(payload.published_at) ?? toMs(payload.created_at),
      htmlUrl: payload.html_url,
      targetRef:
        typeof payload.target_commitish === "string" && payload.target_commitish
          ? payload.target_commitish
          : null,
      assets,
    };
    return { details, apiUrl: typeof payload.url === "string" && payload.url ? payload.url : null };
  } catch {
    return null;
  }
}

export interface SubjectContent {
  title: string;
  body: string | null;
  state: string | null;
  authorLogin: string | null;
  htmlUrl: string;
  draft: boolean | null;
  merged: boolean | null;
  headSha: string | null;
}

export async function fetchSubjectContent(
  token: string,
  apiUrl: string
): Promise<SubjectContent | null> {
  try {
    const res = await fetch(apiUrl, { headers: baseHeaders(token), signal: readSignal() });
    if (!res.ok) return null;
    const payload = (await res.json()) as {
      title?: unknown;
      body?: unknown;
      state?: unknown;
      user?: unknown;
      html_url?: unknown;
      draft?: unknown;
      merged?: unknown;
      head?: unknown;
    };
    if (typeof payload.title !== "string" || typeof payload.html_url !== "string") {
      return null;
    }
    const user = payload.user as { login?: unknown } | null | undefined;
    const head = payload.head as { sha?: unknown } | null | undefined;
    return {
      title: payload.title,
      body: typeof payload.body === "string" ? payload.body : null,
      state: typeof payload.state === "string" ? payload.state : null,
      authorLogin: typeof user?.login === "string" ? user.login : null,
      htmlUrl: payload.html_url,
      draft: typeof payload.draft === "boolean" ? payload.draft : null,
      merged: typeof payload.merged === "boolean" ? payload.merged : null,
      headSha: typeof head?.sha === "string" ? head.sha : null,
    };
  } catch {
    return null;
  }
}

export function subjectCommentsUrlFromHtml(htmlUrl: string): string | null {  const match = htmlUrl.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/(pull|issues)\/(\d+)/);
  if (!match?.[1] || !match?.[3]) return null;
  return `${apiBase()}/repos/${match[1]}/issues/${match[3]}/comments`;
}

export interface ThreadComment {
  authorLogin: string;
  body: string;
  createdAt: number;
}

export async function fetchThreadComments(
  token: string,
  commentsUrl: string
): Promise<ThreadComment[]> {
  try {
    const res = await fetch(commentsUrl, { headers: baseHeaders(token), signal: readSignal() });
    if (!res.ok) return [];
    const payload = (await res.json()) as Array<{
      user?: unknown;
      body?: unknown;
      created_at?: unknown;
    }>;
    if (!Array.isArray(payload)) return [];
    const comments: ThreadComment[] = [];
    for (const raw of payload) {
      const user = raw.user as { login?: unknown } | null | undefined;
      const createdAt =
        typeof raw.created_at === "string" ? Date.parse(raw.created_at) : Number.NaN;
      if (typeof user?.login !== "string" || typeof raw.body !== "string") continue;
      if (Number.isNaN(createdAt)) continue;
      comments.push({ authorLogin: user.login, body: raw.body, createdAt });
    }
    return comments;
  } catch {
    return [];
  }
}

export interface PullCoords {
  owner: string;
  repo: string;
  number: number;
}

export interface RepoCoords {
  owner: string;
  repo: string;
}

export function parseRepoCoords(htmlUrl: string): RepoCoords | null {
  const match = htmlUrl.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/?$/);
  if (!match?.[1] || !match?.[2]) return null;
  return { owner: match[1], repo: match[2] };
}

export function parseBranchFromTitle(title: string): string | null {
  const match = title.match(/ for ([^\s]+) branch$/);
  return match?.[1] ?? null;
}

export function parseWorkflowNameFromTitle(title: string): string | null {
  const match = title.match(/^(.*) workflow run .* for .* branch$/);
  const name = match?.[1]?.trim();
  return name ? name : null;
}

export function findPinnedRun(
  runs: WorkflowRun[],
  workflowName: string | null,
  notificationTime: number
): WorkflowRun | null {
  if (!workflowName) return null;
  const wanted = workflowName.toLowerCase();
  const slackMs = 120_000;
  let best: WorkflowRun | null = null;
  for (const run of runs) {
    if (run.name.toLowerCase() !== wanted) continue;
    if (run.createdAt > notificationTime + slackMs) continue;
    if (!best || run.createdAt > best.createdAt) best = run;
  }
  return best;
}

export function formatRunAge(createdAt: number, now: number = Date.now()): string {
  const mins = Math.max(1, Math.round((now - createdAt) / 60000));
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

export interface WorkflowRun {
  name: string;
  htmlUrl: string;
  status: string;
  conclusion: string | null;
  branch: string | null;
  createdAt: number;
}

export async function fetchWorkflowRuns(
  token: string,
  input: { owner: string; repo: string; branch: string | null; apiBase?: string }
): Promise<WorkflowRun[]> {
  try {
    const base = input.apiBase ?? apiBase();
    const params = new URLSearchParams({ per_page: "20" });
    if (input.branch) params.set("branch", input.branch);
    const res = await fetch(
      `${base}/repos/${input.owner}/${input.repo}/actions/runs?${params.toString()}`,
      { headers: baseHeaders(token), signal: readSignal() }
    );
    if (!res.ok) return [];
    const payload = (await res.json()) as { workflow_runs?: unknown };
    if (!Array.isArray(payload.workflow_runs)) return [];
    const runs: WorkflowRun[] = [];
    for (const raw of payload.workflow_runs) {
      const r = raw as {
        name?: unknown;
        html_url?: unknown;
        status?: unknown;
        conclusion?: unknown;
        head_branch?: unknown;
        created_at?: unknown;
      };
      const createdAt =
        typeof r.created_at === "string" ? Date.parse(r.created_at) : Number.NaN;
      if (
        typeof r.name !== "string" ||
        typeof r.html_url !== "string" ||
        typeof r.status !== "string" ||
        Number.isNaN(createdAt)
      ) {
        continue;
      }
      runs.push({
        name: r.name,
        htmlUrl: r.html_url,
        status: r.status,
        conclusion: typeof r.conclusion === "string" ? r.conclusion : null,
        branch: typeof r.head_branch === "string" ? r.head_branch : null,
        createdAt,
      });
    }
    return runs;
  } catch {
    return [];
  }
}

export function parsePullCoords(apiUrl: string): PullCoords | null {
  // Host agnostic on purpose: the API base is overridable, so the check
  // summary has to work against the local GitHub stand-in too.
  const match = apiUrl.match(
    /^(?:https?:\/\/[^/]+)?\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)/
  );
  if (!match?.[1] || !match?.[2] || !match?.[3]) return null;
  return { owner: match[1], repo: match[2], number: Number.parseInt(match[3], 10) };
}

export interface CheckSummary {
  state: "success" | "failure" | "pending" | "error";
  passing: number;
  total: number;
}

export async function fetchCheckSummary(
  token: string,
  input: { owner: string; repo: string; sha: string; apiBase?: string }
): Promise<CheckSummary | null> {
  try {
    const base = input.apiBase ?? apiBase();
    const headers = baseHeaders(token);
    const [statusRes, runsRes] = await Promise.all([
      fetch(
        `${base}/repos/${input.owner}/${input.repo}/commits/${input.sha}/status`,
        { headers, signal: readSignal() }
      ).catch(() => null),
      fetch(
        `${base}/repos/${input.owner}/${input.repo}/commits/${input.sha}/check-runs`,
        { headers, signal: readSignal() }
      ).catch(() => null),
    ]);
    const states: string[] = [];
    if (statusRes && statusRes.ok) {
      const payload = (await statusRes.json()) as { statuses?: unknown };
      if (Array.isArray(payload.statuses)) {
        for (const s of payload.statuses) {
          const state = (s as { state?: unknown }).state;
          states.push(state === "success" || state === "failure" || state === "error" ? state : "pending");
        }
      }
    }
    if (runsRes && runsRes.ok) {
      const payload = (await runsRes.json()) as { check_runs?: unknown };
      if (Array.isArray(payload.check_runs)) {
        for (const run of payload.check_runs) {
          const r = run as { status?: unknown; conclusion?: unknown };
          if (r.status === "completed" && r.conclusion === "success") states.push("success");
          else if (
            r.status === "completed" &&
            (r.conclusion === "failure" ||
              r.conclusion === "timed_out" ||
              r.conclusion === "cancelled" ||
              r.conclusion === "action_required")
          )
            states.push("failure");
          else states.push("pending");
        }
      }
    } else if (!statusRes || !statusRes.ok) {
      return null;
    }
    const passing = states.filter((s) => s === "success").length;
    const state = states.includes("failure")
      ? "failure"
      : states.length > 0 && passing === states.length
        ? "success"
        : "pending";
    return { state, passing, total: states.length };
  } catch {
    return null;
  }
}

export interface SubjectSnapshot {
  ok: boolean;
  url: string;
  state: string | null;
  merged: boolean | null;
}

export async function resolveSubject(
  token: string,
  thread: GhThread
): Promise<SubjectSnapshot> {
  const fallback: SubjectSnapshot = {
    ok: false,
    url: deriveFallbackUrl(thread),
    state: null,
    merged: null,
  };
  if (!thread.subjectApiUrl) return fallback;
  try {
    const res = await fetch(thread.subjectApiUrl, { headers: baseHeaders(token), signal: readSignal() });
    if (!res.ok) return fallback;
    const body: unknown = await res.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) return fallback;
    const payload = body as { html_url?: unknown; merged?: unknown; state?: unknown };
    return {
      ok: true,
      url: typeof payload.html_url === "string" ? payload.html_url : fallback.url,
      state: typeof payload.state === "string" ? payload.state : null,
      merged: thread.subjectType === "PullRequest" ? payload.merged === true : null,
    };
  } catch {
    return fallback;
  }
}
