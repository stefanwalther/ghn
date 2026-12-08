import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import * as React from "react";

// Count live Radix tooltip providers. Each provider carries its own
// contexts, timers and listeners, so the app must mount exactly one.
const providers = vi.hoisted(() => ({ live: 0 }));

vi.mock("@radix-ui/react-tooltip", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@radix-ui/react-tooltip")>();
  function CountingProvider(props: React.ComponentProps<typeof actual.Provider>) {
    React.useEffect(() => {
      providers.live += 1;
      return () => {
        providers.live -= 1;
      };
    }, []);
    return <actual.Provider {...props} />;
  }
  return { ...actual, Provider: CountingProvider, TooltipProvider: CountingProvider };
});

import { Providers } from "@/app/providers";
import { HintTooltip } from "@/components/ui/hint-tooltip";
import { TooltipProvider } from "@/components/ui/tooltip";

afterEach(() => {
  cleanup();
  providers.live = 0;
});

function Hints({ count }: { count: number }) {
  return (
    <>
      {Array.from({ length: count }, (_, i) => (
        <HintTooltip key={i} label={`Hint ${i}`}>
          <button type="button">Target {i}</button>
        </HintTooltip>
      ))}
    </>
  );
}

describe("the tooltip provider", () => {
  // Many tooltips under the app providers share one root provider.
  test("the app mounts one provider for every tooltip", () => {
    render(
      <Providers>
        <Hints count={12} />
      </Providers>
    );
    expect(screen.getAllByRole("button")).toHaveLength(12);
    expect(providers.live).toBe(1);
  });

  // An explicit provider is reused, not nested once per tooltip.
  test("tooltips inside a provider reuse it", () => {
    render(
      <TooltipProvider>
        <Hints count={5} />
      </TooltipProvider>
    );
    expect(providers.live).toBe(1);
  });

  // A component rendered on its own, without the app providers, still
  // works: the tooltip falls back to a private provider instead of
  // throwing.
  test("a bare tooltip falls back without throwing", async () => {
    render(<Hints count={1} />);
    const target = screen.getByRole("button", { name: "Target 0" });
    fireEvent.focus(target);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Hint 0");
    expect(providers.live).toBe(1);
  });
});
