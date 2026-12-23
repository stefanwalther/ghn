import type { InboxBucket } from "./notifications-query";
import type { InboxFilters } from "./view-state";

/**
 * Central query key factory. Keys are hierarchical primitives derived from
 * normalized URL filters so every consumer shares the same cache entries.
 */
export const queryKeys = {
  notifications: (
    filters: InboxFilters,
    limit?: number | null,
    bucket?: InboxBucket
  ) => {
    const base = [
      "notifications",
      [...filters.repos].sort(),
      [...filters.states].sort(),
      [...filters.types].sort(),
      [...filters.ages].sort(),
      limit ?? null,
    ] as const;
    return bucket && bucket !== "all" ? ([...base, bucket] as const) : base;
  },
  repositories: () => ["repositories"] as const,
  connection: () => ["connection"] as const,
  thread: (id: string) => ["thread", id] as const,
  rateLimits: () => ["rate-limits"] as const,
  queueHealth: () => ["queue", "health"] as const,
  settings: () => ["settings"] as const,
  settingsDatabase: () => ["settings", "database"] as const,
  settingsGithub: () => ["settings", "github"] as const,
  queue: () => ["queue"] as const,
};
