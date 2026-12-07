import * as React from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanup, screen } from "@testing-library/react";
import { renderWithQuery } from "./support/render-with-query";

/**
 * Heavy, rarely opened UI loads on demand, and the repositories page shares
 * work across rows instead of repeating it per row.
 */

const presets = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@/lib/snooze", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/snooze")>();
  return {
    ...actual,
    snoozePresets: (now: number) => {
      presets.calls += 1;
      return actual.snoozePresets(now);
    },
  };
});

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/repos",
}));

import ReposPage from "@/app/repos/page";

function repositories(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `org--repo-${i}`,
    fullName: `org/repo-${i}`,
    ownership: "watched",
    rhythm: "weekly",
    nextDueLabel: "Jan 20",
    pendingCount: 1,
    snoozedUntil: null,
    isSnoozed: false,
    snoozeLabel: "Not snoozed",
    pinned: i < 2,
  }));
}

function installFetch(count: number) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith("/api/repositories")) {
        return Response.json({ repositories: repositories(count) });
      }
      return Response.json({});
    })
  );
}

beforeEach(() => {
  presets.calls = 0;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the repositories page", () => {
  // Every row offers the same snooze presets; the page computes them once
  // and shares them instead of formatting six dates per row.
  test("rows share one set of snooze presets", async () => {
    installFetch(30);
    renderWithQuery(<ReposPage />);
    expect(await screen.findByRole("combobox", { name: "Snooze org/repo-29" })).toBeInTheDocument();
    expect(presets.calls).toBeLessThanOrEqual(1);
    const options = screen.getAllByRole("option", { name: /^In 1 hour/ });
    expect(options.length).toBe(30);
  });
});
