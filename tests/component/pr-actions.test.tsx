import { afterEach, describe, expect, test, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithQuery } from "./support/render-with-query";
import { PullRequestActions } from "@/components/inbox/pr-actions";
import type { PullRequestExtra, RepoMergeSettings } from "@/lib/github";

const settingsAll: RepoMergeSettings = {
  allowMergeCommit: true,
  allowSquashMerge: true,
  allowRebaseMerge: true,
  allowAutoMerge: true,
  defaultBranch: "main",
};

const settingsSquash: RepoMergeSettings = {
  allowMergeCommit: false,
  allowSquashMerge: true,
  allowRebaseMerge: false,
  allowAutoMerge: false,
  defaultBranch: "main",
};

function extra(overrides: Partial<PullRequestExtra> = {}): PullRequestExtra {
  return {
    mergeable: true,
    mergeableState: "clean",
    mergedByLogin: null,
    mergeCommitSha: null,
    baseRef: "main",
    baseSha: "base",
    baseRepoFullName: "acme/web",
    headRef: "fix-login",
    headSha: "head",
    headRepoFullName: "acme/web",
    additions: 10,
    deletions: 2,
    changedFiles: 1,
    labels: [],
    nodeId: "PR_node",
    reviewVerdict: "none",
    approvals: 0,
    changesRequested: 0,
    requestedReviewers: [],
    ...overrides,
  };
}

const baseProps = {
  itemId: "n_001",
  sourceUrl: "https://github.com/acme/web/pull/1",
  state: "open",
  merged: false,
  draft: false,
  checksState: "success" as const,
  pull: extra(),
  repoSettings: settingsAll,
};

function stubActions(result: unknown = { ok: true }, status = 200) {
  const calls: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(JSON.parse(String(init?.body ?? "{}")));
      return Response.json(result, { status });
    })
  );
  return calls;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("PullRequestActions", () => {
  test("the primary button merges with the remembered method", async () => {
    window.localStorage.setItem("ghn:last-merge-method", "rebase");
    const calls = stubActions();
    renderWithQuery(<PullRequestActions {...baseProps} />);
    expect(screen.getByRole("button", { name: "Rebase and merge" })).toBeInTheDocument();
    expect(screen.getByText(/Repo allows: Merge, Squash and merge, Rebase and merge/)).toBeInTheDocument();
  });

  test("two taps on the primary button fire the merge", async () => {
    const calls = stubActions();
    renderWithQuery(<PullRequestActions {...baseProps} />);
    const primary = screen.getByRole("button", { name: "Squash and merge" });
    fireEvent.click(primary);
    expect(
      await screen.findByRole("button", { name: "Confirm Squash and merge?" })
    ).toBeInTheDocument();
    expect(calls).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Confirm Squash and merge?" }));
    await waitFor(() =>
      expect(calls).toEqual([{ id: "n_001", action: "merge", method: "squash", sha: "head" }])
    );
    expect(await screen.findByText("Merged.")).toBeInTheDocument();
  });

  test("disallowed methods stay visible but greyed out with the reason", async () => {
    stubActions();
    renderWithQuery(<PullRequestActions {...baseProps} repoSettings={settingsSquash} />);
    fireEvent.click(screen.getByRole("button", { name: "More pull request actions" }));
    const menu = await screen.findByRole("menu");
    expect(menu.className).toContain("left-0");
    expect(menu.className).not.toContain("right-0");
    expect(menu.style.left).toBe("0px");
    let ancestor: HTMLElement | null = menu.parentElement;
    while (ancestor) {
      expect(ancestor.className).not.toContain("overflow-hidden");
      ancestor = ancestor.parentElement;
    }
    const merge = within(menu).getByRole("menuitem", { name: /Merge Disabled in this repo's settings/ });
    expect(merge).toHaveAttribute("disabled");
    expect(within(menu).getByRole("menuitem", { name: "Squash and merge" })).not.toHaveAttribute("disabled");
  });

  test("choosing a method in the menu relabels the primary button", async () => {
    stubActions();
    renderWithQuery(<PullRequestActions {...baseProps} />);
    fireEvent.click(screen.getByRole("button", { name: "More pull request actions" }));
    const menu = await screen.findByRole("menu");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Merge" }));
    expect(await screen.findByRole("button", { name: "Merge" })).toBeInTheDocument();
    expect(window.localStorage.getItem("ghn:last-merge-method")).toBe("merge");
  });

  test("switching merge method disarms two-tap confirmation", async () => {
    const calls = stubActions();
    renderWithQuery(<PullRequestActions {...baseProps} />);
    fireEvent.click(screen.getByRole("button", { name: "Squash and merge" }));
    expect(
      await screen.findByRole("button", { name: "Confirm Squash and merge?" })
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "More pull request actions" }));
    const menu = await screen.findByRole("menu");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Merge" }));
    const nextPrimary = await screen.findByRole("button", { name: "Merge" });
    fireEvent.click(nextPrimary);
    expect(await screen.findByRole("button", { name: "Confirm Merge?" })).toBeInTheDocument();
    expect(calls).toEqual([]);
  });

  test("refreshing to a new head sha disarms merge confirmation", async () => {
    const calls = stubActions();
    const { client, rerender } = renderWithQuery(
      <PullRequestActions {...baseProps} pull={extra({ headSha: "sha-a" })} />
    );
    fireEvent.click(screen.getByRole("button", { name: "Squash and merge" }));
    expect(
      await screen.findByRole("button", { name: "Confirm Squash and merge?" })
    ).toBeInTheDocument();
    rerender(
      <QueryClientProvider client={client}>
        <PullRequestActions {...baseProps} pull={extra({ headSha: "sha-b" })} />
      </QueryClientProvider>
    );
    const disarmed = await screen.findByRole("button", { name: "Squash and merge" });
    fireEvent.click(disarmed);
    expect(
      await screen.findByRole("button", { name: "Confirm Squash and merge?" })
    ).toBeInTheDocument();
    expect(calls).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Confirm Squash and merge?" }));
    await waitFor(() =>
      expect(calls).toEqual([{ id: "n_001", action: "merge", method: "squash", sha: "sha-b" }])
    );
  });

  test("a merged pull offers branch deletion", async () => {
    stubActions();
    renderWithQuery(
      <PullRequestActions
        {...baseProps}
        merged
        state="closed"
        pull={extra({ mergedByLogin: "octo", mergeCommitSha: "abc" })}
      />
    );
    expect(screen.getByRole("button", { name: "Merged" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "More pull request actions" }));
    const menu = await screen.findByRole("menu");
    expect(
      within(menu).getByRole("menuitem", { name: "Delete branch fix-login" })
    ).toBeInTheDocument();
  });

  test("a merged fork pull does not offer branch deletion", () => {
    stubActions();
    renderWithQuery(
      <PullRequestActions
        {...baseProps}
        merged
        state="closed"
        pull={extra({
          mergedByLogin: "octo",
          mergeCommitSha: "abc",
          headRepoFullName: "contributor/web",
        })}
      />
    );
    expect(screen.getByRole("button", { name: "More pull request actions" })).toBeDisabled();
  });

  test("a refused action surfaces the error on HTTP 502", async () => {
    stubActions({ ok: false, message: "Merge failed (405)." }, 502);
    renderWithQuery(<PullRequestActions {...baseProps} />);
    fireEvent.click(screen.getByRole("button", { name: "Squash and merge" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm Squash and merge?" }));
    expect(await screen.findByText("Merge failed (405).")).toBeInTheDocument();
  });

  test("a stale head sha rejection shows the notice and refreshes the thread preview", async () => {
    stubActions(
      { ok: false, staleHead: true, message: "Head branch was modified." },
      409
    );
    const { client } = renderWithQuery(<PullRequestActions {...baseProps} />);
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    fireEvent.click(screen.getByRole("button", { name: "Squash and merge" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm Squash and merge?" }));
    expect(await screen.findByText("Head branch was modified.")).toBeInTheDocument();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["thread", "n_001"] });
  });

  test("a pre-action error keeps the generic transport notice", async () => {
    stubActions({ error: "auth" }, 503);
    renderWithQuery(<PullRequestActions {...baseProps} />);
    fireEvent.click(screen.getByRole("button", { name: "Squash and merge" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm Squash and merge?" }));
    expect(await screen.findByText("The action did not reach GitHub.")).toBeInTheDocument();
  });

  test("a blocked pull explains itself and disables the primary button", async () => {
    stubActions();
    renderWithQuery(
      <PullRequestActions
        {...baseProps}
        checksState="failure"
        repoSettings={{ ...settingsSquash, allowAutoMerge: false }}
        pull={extra({ mergeableState: "blocked" })}
      />
    );
    expect(screen.getByRole("button", { name: "Squash and merge" })).toBeDisabled();
    expect(screen.getByText(/It unlocks automatically/)).toBeInTheDocument();
  });

  test("enable auto-merge fires with one press", async () => {
    const calls = stubActions();
    renderWithQuery(
      <PullRequestActions {...baseProps} checksState="failure" />
    );
    fireEvent.click(screen.getByRole("button", { name: "Enable auto-merge" }));
    await waitFor(() =>
      expect(calls).toEqual([{ id: "n_001", action: "enable_auto_merge", method: "squash" }])
    );
    expect(await screen.findByText(/Auto-merge enabled/)).toBeInTheDocument();
  });

  test("enable auto-merge stays enabled in the menu while checks are pending", async () => {
    const calls = stubActions();
    renderWithQuery(<PullRequestActions {...baseProps} checksState="pending" />);
    expect(screen.getByRole("button", { name: "Squash and merge" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "More pull request actions" }));
    const menu = await screen.findByRole("menu");
    const autoMerge = within(menu).getByRole("menuitem", { name: "Enable auto-merge" });
    expect(autoMerge).not.toBeDisabled();
    fireEvent.click(autoMerge);
    await waitFor(() =>
      expect(calls).toEqual([{ id: "n_001", action: "enable_auto_merge", method: "squash" }])
    );
  });

  test("convert to draft fires from the menu on an open non-draft pull", async () => {
    const calls = stubActions();
    renderWithQuery(<PullRequestActions {...baseProps} />);
    fireEvent.click(screen.getByRole("button", { name: "More pull request actions" }));
    const menu = await screen.findByRole("menu");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Convert to draft" }));
    await waitFor(() => expect(calls).toEqual([{ id: "n_001", action: "convert_to_draft" }]));
    expect(await screen.findByText("Converted to draft.")).toBeInTheDocument();
  });

  test("close from the menu fires after arming", async () => {
    const calls = stubActions();
    renderWithQuery(<PullRequestActions {...baseProps} />);
    fireEvent.click(screen.getByRole("button", { name: "More pull request actions" }));
    const menu = await screen.findByRole("menu");
    const close = within(menu).getByRole("menuitem", { name: "Close without merging" });
    fireEvent.click(close);
    expect(calls).toEqual([]);
    fireEvent.click(
      await within(menu).findByRole("menuitem", { name: "Confirm close without merging?" })
    );
    await waitFor(() => expect(calls).toEqual([{ id: "n_001", action: "close" }]));
    expect(await screen.findByText("Closed.")).toBeInTheDocument();
  });
});
