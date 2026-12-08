"use client";

import * as React from "react";
import dynamic from "next/dynamic";
import { APP_VERSION } from "@/lib/app-meta";
import type { UpdateInfo } from "@/lib/update-check";

// The popover renders release notes as markdown, which pulls in the whole
// markdown pipeline. It loads on the first click, not with every page.
const UpdatePopover = dynamic(
  () => import("@/components/update-popover").then((m) => m.UpdatePopover),
  { ssr: false }
);
import { HintTooltip } from "@/components/ui/hint-tooltip";

/**
 * Sidebar footer version. Shows the running version, and when the release
 * check finds a newer tag the badge gains an update dot plus the latest
 * number on one line; the popover with
 * the exact commands for a source or Docker install opens only on click,
 * never on its own. The badge stays so the update can be revisited.
 */
export function VersionIndicator() {
  const [info, setInfo] = React.useState<UpdateInfo | null>(null);
  const [open, setOpen] = React.useState(false);

  React.useEffect(() => {
    let cancelled = false;
    fetch("/api/version", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        if (typeof data.current !== "string") return;
        setInfo(data as UpdateInfo);
      })
      .catch(() => {
        // stay quiet offline; the plain version remains.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const latest = info?.updateAvailable === true ? info.latest : null;
  const badgeRef = React.useRef<HTMLButtonElement>(null);

  function close() {
    setOpen(false);
    requestAnimationFrame(() => badgeRef.current?.focus());
  }

  if (!latest || !info) {
    return <span>v{APP_VERSION}</span>;
  }

  return (
    <>
      <HintTooltip
        label={`New version v${info.latest} available (running v${info.current}). Open the update dialog.`}
      >
        <button
          ref={badgeRef}
          type="button"
          onClick={() => setOpen(true)}
          aria-label={`New ghn version ${info.latest} available, running ${info.current}. Open the update dialog.`}
          className="flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-md px-1 py-0.5 transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
        <span>v{info.current}</span>
        <span className="relative flex h-2 w-2 shrink-0" aria-hidden>
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-500 opacity-75" />
          <span className="relative inline-flex h-2 w-2 rounded-full bg-amber-500" />
        </span>
        <span className="font-medium text-amber-600 dark:text-amber-400">
          v{info.latest}
        </span>
        </button>
      </HintTooltip>
      {open ? (
        <UpdatePopover
          current={info.current}
          latest={info.latest ?? ""}
          releaseUrl={info.releaseUrl}
          releaseName={info.releaseName ?? null}
          releaseBody={info.releaseBody ?? null}
          publishedAt={info.publishedAt ?? null}
          onClose={close}
        />
      ) : null}
    </>
  );
}
