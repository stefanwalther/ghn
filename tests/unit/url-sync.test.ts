import { afterEach, describe, expect, test, vi } from "vitest";
import { pushInboxUrl, replaceInboxUrl, setInboxUrlWriter } from "@/lib/url-sync";

/**
 * Inbox filter changes write the URL through the browser's history API.
 *
 * `router.replace` asks the server for a new React Server Components
 * payload on every filter click. The App Router keeps `useSearchParams` in
 * sync with `history.replaceState` and `history.pushState`, so writing the
 * URL directly changes the filter with no server round trip.
 */

function stubHistory() {
  const history = { replaceState: vi.fn(), pushState: vi.fn() };
  vi.stubGlobal("window", { history });
  return history;
}

afterEach(() => {
  setInboxUrlWriter(null);
  vi.unstubAllGlobals();
});

describe("the inbox URL writer", () => {
  test("a replace goes through history.replaceState with no state", () => {
    const history = stubHistory();
    replaceInboxUrl("/?repo=acme--web");
    expect(history.replaceState).toHaveBeenCalledWith(null, "", "/?repo=acme--web");
    expect(history.pushState).not.toHaveBeenCalled();
  });

  test("a push goes through history.pushState with no state", () => {
    const history = stubHistory();
    pushInboxUrl("/?type=release");
    expect(history.pushState).toHaveBeenCalledWith(null, "", "/?type=release");
    expect(history.replaceState).not.toHaveBeenCalled();
  });

  test("a writer override receives every write instead of the history API", () => {
    const history = stubHistory();
    const writes: Array<[string, string]> = [];
    setInboxUrlWriter((url, mode) => writes.push([url, mode]));
    replaceInboxUrl("/?age=7d");
    pushInboxUrl("/");
    expect(writes).toEqual([
      ["/?age=7d", "replace"],
      ["/", "push"],
    ]);
    expect(history.replaceState).not.toHaveBeenCalled();
    expect(history.pushState).not.toHaveBeenCalled();
  });

  test("clearing the override restores the history API", () => {
    const history = stubHistory();
    setInboxUrlWriter(() => {});
    setInboxUrlWriter(null);
    replaceInboxUrl("/?state=done");
    expect(history.replaceState).toHaveBeenCalledWith(null, "", "/?state=done");
  });
});
