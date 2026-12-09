"use client";

import * as React from "react";
import { RepoRow, type RepoRowData } from "@/components/repos/repo-row";
import type { SnoozePreset } from "@/lib/snooze";
import { useWindowRows } from "@/lib/use-window-rows";

/** A repository row with its controls wraps to roughly this height. */
const ROW_ESTIMATE = 72;
/** Matches the `gap-4` between rows. */
const ROW_GAP = 16;

type Props = {
  repos: RepoRowData[];
  presets: SnoozePreset[];
  onRhythm: (id: string, rhythm: string) => void;
  onSnooze: (id: string, snoozedUntil: number | null) => void;
  onDismissWoke?: (id: string) => void;
  onPin: (id: string, pinned: boolean) => void;
  busy: boolean;
  /** The repository whose Pin button should get focus once it renders. */
  focusTarget: React.RefObject<{ fullName: string } | null>;
  /** Runs after every render so the page can move focus to a new row. */
  onRendered: () => void;
};

/**
 * One list of repository rows. Past fifty rows it renders only the rows near
 * the window, so a long list mounts and scrolls without building every row.
 */
export function RepoList({
  repos,
  presets,
  onRhythm,
  onSnooze,
  onDismissWoke,
  onPin,
  busy,
  focusTarget,
  onRendered,
}: Props) {
  const getItemKey = React.useCallback(
    (index: number) => repos[index]?.id ?? String(index),
    [repos]
  );
  const { listRef, virtualizer, scrollMargin } = useWindowRows({
    count: repos.length,
    estimateSize: ROW_ESTIMATE,
    gap: ROW_GAP,
    getItemKey,
  });

  React.useEffect(() => {
    onRendered();
    // A pinned or unpinned repo can land outside the rendered window. Bring
    // it in so its button exists for the page to focus on the next render.
    const target = focusTarget.current;
    if (!virtualizer || !target) return;
    const index = repos.findIndex((r) => r.fullName === target.fullName);
    if (index < 0) return;
    if (!virtualizer.getVirtualItems().some((item) => item.index === index)) {
      virtualizer.scrollToIndex(index, { align: "auto" });
    }
  });

  const row = (repo: RepoRowData) => (
    <RepoRow
      key={repo.id}
      repo={repo}
      presets={presets}
      onRhythm={onRhythm}
      onSnooze={onSnooze}
      onDismissWoke={onDismissWoke}
      onPin={onPin}
      busy={busy}
    />
  );

  if (!virtualizer) {
    return (
      <div ref={listRef} className="flex flex-col gap-4">
        {repos.map(row)}
      </div>
    );
  }

  return (
    <div ref={listRef} className="relative" style={{ height: virtualizer.getTotalSize() }}>
      {virtualizer.getVirtualItems().map((item) => {
        const repo = repos[item.index];
        if (!repo) return null;
        return (
          <div
            key={item.key}
            data-index={item.index}
            ref={virtualizer.measureElement}
            className="absolute left-0 top-0 w-full"
            style={{ transform: `translateY(${item.start - scrollMargin}px)` }}
          >
            {row(repo)}
          </div>
        );
      })}
    </div>
  );
}
