/**
 * Recently opened drawer previews, kept for a minute.
 *
 * Stepping back and forth through the inbox reopens the same few threads.
 * Each preview costs up to three GitHub reads, so a successful answer is
 * reused for 60 seconds. Only successful previews are kept; an error is
 * asked again next time. An explicit thread sync drops the thread's entry,
 * and a full sync drops them all.
 */

/** Previews kept at most; the least recently used goes first. */
export const THREAD_CACHE_LIMIT = 100;
/** How long a preview is reused. */
export const THREAD_CACHE_TTL_MS = 60_000;

type Entry = { payload: unknown; expiresAt: number };

const cache = new Map<string, Entry>();

function cacheKey(apiBase: string, id: string): string {
  return `${apiBase}\0${id}`;
}

/** The cached preview for a thread, or undefined when none is fresh. */
export function readThreadPreview(apiBase: string, id: string): unknown {
  const key = cacheKey(apiBase, id);
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  // Refresh its place in the eviction order.
  cache.delete(key);
  cache.set(key, entry);
  return entry.payload;
}

/** Keeps a successful preview. */
export function rememberThreadPreview(apiBase: string, id: string, payload: unknown): void {
  const key = cacheKey(apiBase, id);
  cache.delete(key);
  while (cache.size >= THREAD_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(key, { payload, expiresAt: Date.now() + THREAD_CACHE_TTL_MS });
}

/** Drops the cached preview of one thread, for every API base. */
export function invalidateThreadCache(id: string): void {
  const suffix = `\0${id}`;
  for (const key of [...cache.keys()]) {
    if (key.endsWith(suffix)) cache.delete(key);
  }
}

/** Drops every cached preview. */
export function clearThreadCache(): void {
  cache.clear();
}
