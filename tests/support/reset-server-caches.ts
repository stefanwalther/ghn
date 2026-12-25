import { beforeEach, vi } from "vitest";

/**
 * Server-side caches start empty in every test.
 *
 * The credential, the connection check, the worktree slug and the drawer
 * previews are cached for the life of the process. A test that changes the environment or the
 * stand-in's answers would otherwise see what an earlier test left behind.
 * The real modules are cleared even when a test mocks them.
 */
beforeEach(async () => {
  const github = await vi.importActual<typeof import("@/lib/github")>("@/lib/github");
  github.clearTokenCache();
  github.clearConnectionCache();
  const config = await vi.importActual<typeof import("@/lib/config")>("@/lib/config");
  config.clearWorktreeSlugCache();
  const previews = await vi.importActual<typeof import("@/lib/thread-preview-cache")>(
    "@/lib/thread-preview-cache"
  );
  previews.clearThreadCache();
  const queueEvents = await vi.importActual<typeof import("@/lib/queue-events")>(
    "@/lib/queue-events"
  );
  queueEvents.resetQueueEventBus();
});
