"use client";

import Link from "next/link";
import * as React from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SyncSpinner } from "@/components/ui/sync-spinner";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useEventQueueEnabled } from "@/lib/feature-flags";
import { useLiveQueue, type LiveQueueMode } from "@/lib/queries";

const CONNECTION_BADGE: Record<
  Exclude<LiveQueueMode, "idle">,
  { label: string; ariaLabel: string; dotClass: string }
> = {
  live: {
    label: "Live",
    ariaLabel: "Live updates connected",
    dotClass: "bg-emerald-500",
  },
  polling: {
    label: "Polling",
    ariaLabel: "Fallback polling active",
    dotClass: "bg-amber-500",
  },
  connecting: {
    label: "Connecting",
    ariaLabel: "Connecting to live updates",
    dotClass: "bg-muted-foreground/60",
  },
};

function formatAge(ms: number): string {
  if (ms <= 0) return "just now";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s old`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m old`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h old`;
  return `${Math.floor(h / 24)}d old`;
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? "unknown" : d.toLocaleString();
}

export default function EventQueuePage() {
  const { enabled, mounted } = useEventQueueEnabled();
  const { query: queueQuery, mode } = useLiveQueue({ enabled: mounted && enabled });
  const refreshing = queueQuery.isFetching && !queueQuery.isPending;

  if (!mounted) {
    return (
      <div className="flex w-full max-w-6xl flex-col gap-4" role="status" aria-label="Loading event queue">
        <div className="h-7 w-40 animate-pulse rounded bg-muted" />
        <div className="h-24 animate-pulse rounded-lg bg-muted" />
      </div>
    );
  }

  if (!enabled) {
    return (
      <div className="flex w-full max-w-6xl flex-col gap-4">
        <div>
          <h1 className="text-xl font-semibold">Event queue</h1>
          <p className="text-sm text-muted-foreground">
            Pending writebacks waiting for their next retry against GitHub.
          </p>
        </div>
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Experimental feature</CardTitle>
            <CardDescription>
              The event queue is hidden until you turn it on.
            </CardDescription>
          </CardHeader>
          <CardContent className="text-sm text-muted-foreground">
            <p>
              Enable <span className="font-medium text-foreground">Event queue</span> in{" "}
              <Link href="/settings" className="underline underline-offset-2">
                Settings
              </Link>{" "}
              to inspect the pending writeback rows.
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }

  const data = queueQuery.data ?? null;
  const items = data?.items ?? [];

  return (
    <div className="flex w-full max-w-6xl flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold">Event queue</h1>
          <p className="text-sm text-muted-foreground">
            Pending writebacks waiting for their next retry against GitHub.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {!queueQuery.isPending && mode !== "idle" ? (
            <Badge
              variant="muted"
              className="gap-1.5 font-normal"
              aria-label={CONNECTION_BADGE[mode].ariaLabel}
              title={CONNECTION_BADGE[mode].ariaLabel}
            >
              <span
                aria-hidden="true"
                className={`inline-block h-1.5 w-1.5 rounded-full ${CONNECTION_BADGE[mode].dotClass}`}
              />
              {CONNECTION_BADGE[mode].label}
            </Badge>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void queueQuery.refetch()}
            disabled={refreshing || queueQuery.isPending}
            aria-label="Refresh event queue"
          >
            <SyncSpinner spinning={refreshing} />
            Refresh
          </Button>
        </div>
      </div>

      {queueQuery.isPending ? (
        <div className="flex flex-col gap-2" role="status" aria-label="Loading event queue">
          {[0, 1, 2].map((i) => (
            <div key={i} aria-hidden className="h-16 animate-pulse rounded-lg bg-card shadow-sm" />
          ))}
          <p className="sr-only">Loading event queue…</p>
        </div>
      ) : queueQuery.isError ? (
        <div className="rounded-lg bg-card p-6 text-center shadow-sm" role="alert">
          <p className="text-sm font-medium">Failed to load the event queue.</p>
          <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">
            {queueQuery.error instanceof Error
              ? queueQuery.error.message
              : "Could not read the pending writebacks."}
          </p>
          <Button variant="outline" size="sm" onClick={() => void queueQuery.refetch()} className="mt-4">
            Retry
          </Button>
        </div>
      ) : (
        <>
          <div className="grid gap-4 md:grid-cols-3">
            <Card>
              <CardHeader>
                <CardTitle className="text-sm">Pending</CardTitle>
                <CardDescription>Rows waiting for a retry.</CardDescription>
              </CardHeader>
              <CardContent>
                <p className="font-mono text-2xl font-semibold" aria-label={`${data?.health.depth ?? 0} pending`}>
                  {data?.health.depth ?? 0}
                </p>
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle className="text-sm">Oldest wait</CardTitle>
                <CardDescription>How long the oldest row has waited.</CardDescription>
              </CardHeader>
              <CardContent>
                <p className="font-mono text-2xl font-semibold">
                  {formatAge(data?.health.oldestAgeMs ?? 0)}
                </p>
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle className="text-sm">Failure mix</CardTitle>
                <CardDescription>Pending rows grouped by last error.</CardDescription>
              </CardHeader>
              <CardContent>
                {data && Object.keys(data.health.reasonBreakdown).length > 0 ? (
                  <dl className="grid gap-1 text-xs">
                    {Object.entries(data.health.reasonBreakdown).map(([reason, count]) => (
                      <div key={reason} className="flex items-baseline justify-between gap-2">
                        <dt className="min-w-0 flex-1 truncate font-mono text-muted-foreground">{reason}</dt>
                        <dd className="font-mono font-medium tabular-nums">{count}</dd>
                      </div>
                    ))}
                  </dl>
                ) : (
                  <p className="text-sm text-muted-foreground" role="status">No failures recorded.</p>
                )}
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader>
              <CardTitle className="text-sm">Pending writebacks</CardTitle>
              <CardDescription>
                {items.length === 0
                  ? "The queue is empty. Triage actions that fail remotely land here for retry."
                  : "Oldest first. Each row retries until it succeeds, the thread is gone, or it hits the attempt cap."}
              </CardDescription>
            </CardHeader>
            <CardContent>
              {items.length === 0 ? (
                <p className="py-4 text-center text-sm text-muted-foreground" role="status">
                  Queue is empty.
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr className="border-b border-border text-xs text-muted-foreground">
                        <th scope="col" className="px-2 py-2 font-medium">Thread</th>
                        <th scope="col" className="px-2 py-2 font-medium">Action</th>
                        <th scope="col" className="px-2 py-2 font-medium">Attempts</th>
                        <th scope="col" className="px-2 py-2 font-medium">Last error</th>
                        <th scope="col" className="px-2 py-2 font-medium">Queued</th>
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((item) => (
                        <tr key={item.id} className="border-b border-border/50 last:border-0">
                          <td className="max-w-48 truncate px-2 py-2 font-mono text-xs">{item.threadId}</td>
                          <td className="px-2 py-2">
                            <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium">
                              {item.action}
                            </span>
                          </td>
                          <td className="px-2 py-2 font-mono text-xs tabular-nums">{item.attempts}</td>
                          <td className="max-w-64 truncate px-2 py-2 font-mono text-xs text-muted-foreground">
                            {item.lastError ?? "—"}
                          </td>
                          <td className="px-2 py-2 text-xs whitespace-nowrap text-muted-foreground">
                            {formatTime(item.createdAt)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </CardContent>
          </Card>

          {data ? (
            <p className="text-xs text-muted-foreground">
              Fetched {new Date(data.fetchedAt).toLocaleTimeString()} · showing up to {items.length} rows.
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}
