"use client";

import * as React from "react";
import { Badge } from "@/components/ui/badge";
import { Collapsible } from "@/components/ui/collapsible";
import { SyncSpinner } from "@/components/ui/sync-spinner";
import { RepoSnoozeMenu } from "@/components/inbox/repo-snooze-menu";
import { WokeIndicator } from "@/components/woke-indicator";

export interface DigestGroup {
  repositoryId: string;
  repositoryName: string;
  rhythm: string;
  nextDueAt: number | null;
  nextDueLabel: string;
  pendingCount: number;
  /** Unread rows among the collapsed items; drives the read button. */
  unreadCount?: number;
  isSnoozed?: boolean;
  snoozeLabel?: string;
  isWoke?: boolean;
  wokeAt?: number | null;
  pinned?: boolean;
}

/** Collapsed quiet-digest repositories waiting for their due date. */
export function DigestSection({
  groups,
  onPin,
  pinDisabled,
  onSnooze,
  onDismissWoke,
  snoozeDisabled,
  onRhythm,
  rhythmDisabled,
  onMarkAllDone,
  markAllDoneBusy,
  busyRepoIds,
  onMarkAllRead,
  markAllReadBusy,
  onForceSync,
  syncingRepoIds,
  onCopied,
}: {
  groups: DigestGroup[];
  onPin?: (id: string, pinned: boolean) => void;
  pinDisabled?: boolean;
  onSnooze?: (id: string, snoozedUntil: number | null) => void;
  onDismissWoke?: (id: string) => void;
  snoozeDisabled?: boolean;
  onRhythm?: (id: string, rhythm: string) => void;
  rhythmDisabled?: boolean;
  onMarkAllDone?: (id: string) => void;
  markAllDoneBusy?: boolean;
  /** Per-repo pending set; when provided it replaces the global busy flag. */
  busyRepoIds?: Set<string>;
  onMarkAllRead?: (id: string) => void;
  markAllReadBusy?: boolean;
  onForceSync?: (id: string) => void;
  /** Per-repo force-sync pending set. */
  syncingRepoIds?: Set<string>;
  onCopied?: (id: string, ok: boolean) => void;
}) {
  if (groups.length === 0) return null;
  const total = groups.reduce((n, g) => n + g.pendingCount, 0);
  return (
    <section aria-label="Quiet digests" className="flex flex-col gap-2 opacity-70">
      <h2 className="text-xs font-medium text-muted-foreground">
        Quiet until due ({total} pending)
      </h2>
      {groups.map((g) => (
        <DigestRow
          key={g.repositoryId}
          group={g}
          onPin={onPin}
          pinDisabled={pinDisabled}
          onSnooze={onSnooze}
          onDismissWoke={onDismissWoke}
          snoozeDisabled={snoozeDisabled}
          onRhythm={onRhythm}
          rhythmDisabled={rhythmDisabled}
          onMarkAllDone={onMarkAllDone}
          markAllDoneBusy={markAllDoneBusy}
          busyRepoIds={busyRepoIds}
          onMarkAllRead={onMarkAllRead}
          markAllReadBusy={markAllReadBusy}
          onForceSync={onForceSync}
          syncingRepoIds={syncingRepoIds}
          onCopied={onCopied}
        />
      ))}
    </section>
  );
}

/** One quiet repository row with hover actions and a right-click menu. */
function DigestRow({
  group: g,
  onPin,
  pinDisabled,
  onSnooze,
  onDismissWoke,
  snoozeDisabled,
  onRhythm,
  rhythmDisabled,
  onMarkAllDone,
  markAllDoneBusy,
  busyRepoIds,
  onMarkAllRead,
  markAllReadBusy,
  onForceSync,
  syncingRepoIds,
  onCopied,
}: {
  group: DigestGroup;
  onPin?: (id: string, pinned: boolean) => void;
  pinDisabled?: boolean;
  onSnooze?: (id: string, snoozedUntil: number | null) => void;
  onDismissWoke?: (id: string) => void;
  snoozeDisabled?: boolean;
  onRhythm?: (id: string, rhythm: string) => void;
  rhythmDisabled?: boolean;
  onMarkAllDone?: (id: string) => void;
  markAllDoneBusy?: boolean;
  busyRepoIds?: Set<string>;
  onMarkAllRead?: (id: string) => void;
  markAllReadBusy?: boolean;
  onForceSync?: (id: string) => void;
  syncingRepoIds?: Set<string>;
  onCopied?: (id: string, ok: boolean) => void;
}) {
  const [contextAnchor, setContextAnchor] = React.useState<{ x: number; y: number } | null>(null);
  // Quiet rows are all not-done, so done targets the full pending count.
  // Read targets only the unread subset once the server reports it.
  const readable = g.unreadCount ?? g.pendingCount;
  const repoBusy = busyRepoIds?.has(g.repositoryId) ?? false;
  const repoSyncing = syncingRepoIds?.has(g.repositoryId) ?? false;
  return (
    <div
      data-actions-row
      className="group/row flex items-start gap-0.5"
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setContextAnchor({ x: e.clientX, y: e.clientY });
      }}
    >
      <div className="min-w-0 flex-1">
        <Collapsible
          title={<span>{g.repositoryName}</span>}
          meta={
            <span className="flex items-center gap-2">
              {repoSyncing ? (
                <span
                  role="status"
                  aria-label={`Syncing ${g.repositoryName}`}
                  className="inline-flex items-center text-muted-foreground"
                >
                  <SyncSpinner className="h-3.5 w-3.5" />
                  <span className="sr-only">Syncing…</span>
                </span>
              ) : null}
              <Badge variant="muted">{g.pendingCount} pending</Badge>
              <Badge variant="muted">{g.rhythm}</Badge>
              {g.isWoke ? (
                <WokeIndicator
                  variant="badge"
                  repoName={g.repositoryName}
                  wokeAt={g.wokeAt}
                />
              ) : null}
              <span className="text-xs text-muted-foreground">
                {g.isSnoozed ? `snoozed until ${g.snoozeLabel}` : `due ${g.nextDueLabel}`}
              </span>
            </span>
          }
        >
          <p className="text-sm text-muted-foreground">
            {g.isSnoozed
              ? `Snoozed until ${g.snoozeLabel}. Unsnooze it from Repositories to bring items back early.`
              : `New items stay here until the ${g.rhythm} digest is due. Switch this repo to immediate to promote them now.`}
          </p>
        </Collapsible>
      </div>
      {(onSnooze || onRhythm || onPin || onForceSync) ? (
        <span className="pt-2">
          <RepoSnoozeMenu
            repoId={g.repositoryId}
            fullName={g.repositoryName}
            isSnoozed={g.isSnoozed ?? false}
            isWoke={g.isWoke}
            isPinned={g.pinned}
            disabled={snoozeDisabled}
            onPin={onPin}
            pinDisabled={pinDisabled ?? snoozeDisabled}
            onSnooze={onSnooze}
            onDismissWoke={onDismissWoke}
            currentRhythm={g.rhythm}
            onRhythm={onRhythm}
            rhythmDisabled={rhythmDisabled ?? snoozeDisabled}
            onMarkAllDone={onMarkAllDone}
            markAllDoneDisabled={(repoBusy || (markAllDoneBusy ?? false)) || g.pendingCount === 0}
            markAllDoneCount={g.pendingCount}
            onMarkAllRead={onMarkAllRead}
            markAllReadDisabled={(repoBusy || (markAllReadBusy ?? false)) || readable === 0}
            markAllReadCount={readable}
            onForceSync={onForceSync}
            forceSyncBusy={repoSyncing}
            forceSyncDisabled={repoBusy || repoSyncing}
            onCopied={onCopied}
            reveal="row"
            contextAnchor={contextAnchor}
            onContextClose={() => setContextAnchor(null)}
          />
        </span>
      ) : null}
    </div>
  );
}
