import { afterEach, describe, expect, test, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import * as React from "react";

// Stand in for the markdown pipeline: each call is one full parse of the
// body (remark, rehype-raw, parse5, sanitize) in the real component.
const parses = vi.hoisted(() => ({ calls: [] as Record<string, unknown>[] }));
vi.mock("react-markdown", () => ({
  default: (props: Record<string, unknown>) => {
    parses.calls.push(props);
    return <div data-testid="md">{String(props.children)}</div>;
  },
}));

import { Markdown } from "@/components/inbox/markdown";

afterEach(() => {
  cleanup();
  parses.calls = [];
});

function Parent({ text, repositoryUrl }: { text: string; repositoryUrl?: string }) {
  const [, setTick] = React.useState(0);
  return (
    <>
      <button type="button" onClick={() => setTick((n) => n + 1)}>
        tick
      </button>
      <Markdown text={text} repositoryUrl={repositoryUrl} />
    </>
  );
}

describe("the markdown body", () => {
  // A parent render with the same text does not parse the body again.
  test("an unrelated parent render does not re-parse", () => {
    render(<Parent text="Hello **there**" repositoryUrl="https://github.com/acme/web" />);
    expect(parses.calls).toHaveLength(1);
    act(() => {
      screen.getByRole("button", { name: "tick" }).click();
    });
    act(() => {
      screen.getByRole("button", { name: "tick" }).click();
    });
    expect(parses.calls).toHaveLength(1);
  });

  // New text parses again, with the same plugin and component objects, so
  // the pipeline is never rebuilt for the same repository.
  test("new text re-parses with stable plugins and components", () => {
    const repo = "https://github.com/acme/web";
    const { rerender } = render(<Parent text="one" repositoryUrl={repo} />);
    rerender(<Parent text="two" repositoryUrl={repo} />);
    expect(parses.calls).toHaveLength(2);
    const [a, b] = parses.calls;
    expect(b?.rehypePlugins).toBe(a?.rehypePlugins);
    expect(b?.components).toBe(a?.components);
    expect(b?.remarkPlugins).toBe(a?.remarkPlugins);
  });
});
