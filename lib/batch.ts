/**
 * Small batching helpers shared by the sync, the write-back queue and the
 * subject refresh.
 */

/** Ids per statement: well under SQLite's variable cap, and fast batches. */
export const CHUNK_SIZE = 200;

/** Splits a list into consecutive chunks of at most `size` items. */
export function chunkIds<T = string>(ids: readonly T[], size: number = CHUNK_SIZE): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}

/** Maps `items` through `fn` with at most `limit` calls in flight, keeping order. */
export async function mapWithLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx] as T);
    }
  }
  const workers = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}
