/**
 * Writes inbox filter URLs without a server round trip.
 *
 * `router.replace` and `router.push` fetch a fresh React Server Components
 * payload for the route on every call, which made each filter click wait on
 * the server. The App Router keeps `useSearchParams` and `usePathname` in
 * sync with the browser's own `history.replaceState` and `pushState`, so an
 * inbox filter change only needs the history API. Cross-route navigation
 * still goes through the router.
 */

export type InboxUrlMode = "replace" | "push";
type InboxUrlWriter = (url: string, mode: InboxUrlMode) => void;

let writer: InboxUrlWriter | null = null;

function write(url: string, mode: InboxUrlMode): void {
  if (writer) {
    writer(url, mode);
    return;
  }
  if (mode === "push") window.history.pushState(null, "", url);
  else window.history.replaceState(null, "", url);
}

/** Replaces the current inbox URL, for filter changes. */
export function replaceInboxUrl(url: string): void {
  write(url, "replace");
}

/** Adds an inbox URL to the history, for filter changes Back should undo. */
export function pushInboxUrl(url: string): void {
  write(url, "push");
}

/**
 * Routes every inbox URL write through `next` instead of the history API,
 * or restores the history API with null. The test suites use it to feed
 * the writes into their stand-in router.
 */
export function setInboxUrlWriter(next: InboxUrlWriter | null): void {
  writer = next;
}
