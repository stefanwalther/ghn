import * as React from "react";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? React.useLayoutEffect : React.useEffect;

/**
 * A function whose identity never changes but always calls the latest
 * `fn`. Handlers passed to memoized rows and panels use it, so a parent
 * render does not hand every row a fresh callback and defeat the memo.
 * Only call the result from events and effects, never during render.
 */
export function useStableCallback<Args extends unknown[], R>(
  fn: (...args: Args) => R
): (...args: Args) => R {
  const ref = React.useRef(fn);
  useIsomorphicLayoutEffect(() => {
    ref.current = fn;
  });
  return React.useCallback((...args: Args) => ref.current(...args), []);
}
