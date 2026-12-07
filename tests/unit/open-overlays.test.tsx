import { describe, expect, test } from "vitest";
import * as React from "react";
import { renderToString } from "react-dom/server";
import { hasOpenOverlay } from "@/lib/open-overlays";

describe("the open overlay registry", () => {
  // Nothing is open until a menu registers itself.
  test("starts with nothing open", () => {
    expect(hasOpenOverlay()).toBe(false);
  });

  // Server rendering never registers: there is no keyboard to guard.
  test("server rendering leaves the count alone", async () => {
    const { useOpenOverlay } = await import("@/lib/open-overlays");
    function Menu() {
      useOpenOverlay(true);
      return React.createElement("div");
    }
    renderToString(React.createElement(Menu));
    expect(hasOpenOverlay()).toBe(false);
  });
});
