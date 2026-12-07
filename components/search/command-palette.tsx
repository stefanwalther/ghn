"use client";

import * as React from "react";
import dynamic from "next/dynamic";
import { useUIStore } from "@/lib/ui-store";

const CommandPaletteDialog = dynamic(
  () => import("@/components/search/command-palette-dialog").then((m) => m.CommandPaletteDialog),
  { ssr: false }
);

/**
 * The always-mounted half of the command palette: the Cmd+K and / shortcuts.
 * The dialog itself, with its search ranking and entry builders, loads the
 * first time the palette opens.
 */
export function CommandPalette() {
  const open = useUIStore((s) => s.paletteOpen);

  React.useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "k") {
        // Don't steal Cmd+K while an IME composition is in progress.
        if (e.isComposing) return;
        e.preventDefault();
        const ui = useUIStore.getState();
        if (ui.paletteOpen) ui.closePalette();
        else ui.openPalette();
        return;
      }
      if (e.key === "/" && !useUIStore.getState().paletteOpen) {
        const t = e.target as HTMLElement | null;
        const editable =
          !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
        if (editable) return;
        // Slash opens the palette as a fast path; the keystroke itself
        // must not land in the input.
        e.preventDefault();
        useUIStore.getState().openPalette();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return open ? <CommandPaletteDialog /> : null;
}
