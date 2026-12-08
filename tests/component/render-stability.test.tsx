import { afterEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import * as React from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { BrandMark } from "@/components/brand-mark";
import { queryKeys } from "@/lib/query-keys";
import { renderWithQuery } from "./support/render-with-query";

/**
 * Small per-render costs multiply across 2,000 rows. These checks pin the
 * ones that used to repeat on every render: a checkbox ref that detached
 * and re-attached, and a brand mark interval torn down and rebuilt.
 */

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the checkbox ref", () => {
  // A parent render must not detach and re-attach the forwarded ref.
  test("the forwarded ref is not re-attached on re-render", () => {
    const calls: (HTMLInputElement | null)[] = [];
    const ref = (node: HTMLInputElement | null) => {
      calls.push(node);
    };
    function Parent() {
      const [n, setN] = React.useState(0);
      return (
        <>
          <button type="button" onClick={() => setN(n + 1)}>
            again
          </button>
          <Checkbox ref={ref} aria-label="pick" checked={n % 2 === 1} onChange={() => {}} />
        </>
      );
    }
    render(<Parent />);
    expect(calls).toHaveLength(1);
    for (let i = 0; i < 3; i++) {
      act(() => screen.getByRole("button", { name: "again" }).click());
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe(screen.getByRole("checkbox", { name: "pick" }));
  });

  // Indeterminate still reaches the DOM node through the stable ref.
  test("indeterminate reaches the input", () => {
    render(<Checkbox aria-label="mixed" indeterminate onChange={() => {}} />);
    const box = screen.getByRole("checkbox", { name: "mixed" }) as HTMLInputElement;
    expect(box.indeterminate).toBe(true);
  });
});

describe("the brand mark", () => {
  // New connection data re-renders the mark, but its 30-second staleness
  // tick keeps running instead of being torn down and rebuilt.
  test("connection updates do not rebuild the staleness interval", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ connected: true, lastSyncAt: Date.now(), pollIntervalSecs: 60 })
      )
    );
    const setIntervalSpy = vi.spyOn(window, "setInterval");
    const { client } = renderWithQuery(<BrandMark />);
    await screen.findByRole("link", { name: /synced/ });
    const thirtySecond = () =>
      setIntervalSpy.mock.calls.filter(([, ms]) => ms === 30000).length;
    const before = thirtySecond();
    expect(before).toBe(1);

    for (let i = 1; i <= 3; i++) {
      act(() => {
        client.setQueryData(queryKeys.connection(), {
          connected: true,
          lastSyncAt: Date.now() - i * 1000,
          pollIntervalSecs: 60,
        });
      });
    }
    expect(thirtySecond()).toBe(before);
  });
});
