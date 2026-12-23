export interface ShortcutDef {
  key: string;
  label: string;
  description: string;
  group: "Navigate" | "Triage" | "App";
}

export const SHORTCUTS: ShortcutDef[] = [
  { key: "j / k", label: "Move down / up", description: "Move focus between rows, or to the next / previous thread when details are open", group: "Navigate" },
  { key: "n / p", label: "Next / prev repo", description: "Jump to the next or previous repository with open items", group: "Navigate" },
  { key: "[ / ]", label: "Prev / next in details", description: "Jump to the previous / next thread while details are open", group: "Navigate" },
  { key: "o", label: "Open", description: "Open the focused thread in a new tab", group: "Navigate" },
  { key: "Ctrl / Cmd + click", label: "Add filters", description: "In the filter sidebar, click shows only that row, Ctrl/Cmd+click or the checkbox adds or removes it, Shift+click selects a range; right-click a selected repo to act on all selected", group: "Navigate" },
  { key: "Shift+Arrow / Home / End", label: "Sidebar list range", description: "With focus in a filter sidebar list: the arrow keys, Home, and End move between rows; with Shift they extend the selection (sidebar focus required)", group: "Navigate" },
  { key: "Cmd / Ctrl + A (sidebar)", label: "Sidebar select all", description: "With focus in a filter sidebar list, add every visible row of that list (sidebar focus required)", group: "Navigate" },
  { key: "Esc (sidebar)", label: "Sidebar clear", description: "With focus in a filter sidebar list, clear that list's selection (sidebar focus required)", group: "Navigate" },
  { key: "Cmd / Ctrl + Z (sidebar)", label: "Sidebar undo", description: "With focus in the filter sidebar, undo a click, Clear, or Esc that dropped two or more checked rows (sidebar focus required)", group: "Navigate" },
  { key: "m / Shift+F10", label: "Menu", description: "Open the focused row actions menu", group: "Navigate" },
  { key: "Shift+D", label: "Details", description: "Open the focused thread details in the side panel", group: "Navigate" },
  { key: "x / Space", label: "Select", description: "Toggle the focused row", group: "Triage" },
  { key: "d", label: "Done", description: "Mark selection done (or the focused row)", group: "Triage" },
  { key: "w", label: "Clear resolved", description: "Clear the Resolved & FYI tray (with 10-second Undo)", group: "Triage" },
  { key: "Shift+U", label: "Unsubscribe", description: "Unsubscribe selection (or the focused row), with confirmation", group: "Triage" },
  { key: "u", label: "Unread", description: "Mark selection unread (or the focused row)", group: "Triage" },
  { key: "r", label: "Read", description: "Mark selection read (or the focused row)", group: "Triage" },
  { key: "s", label: "Sync", description: "Refresh selection from GitHub (or the focused row)", group: "Triage" },
  { key: "c", label: "Copy", description: "Copy the focused thread link", group: "Triage" },
  { key: "a", label: "All", description: "Select or clear all visible rows", group: "Triage" },
  { key: "Cmd+K", label: "Search", description: "Search threads, repos, commands, and filters", group: "App" },
  { key: "repo:", label: "Repos only", description: "Prefix palette search with repo: to list only repositories", group: "App" },
  { key: "type: / state: / age:", label: "Filter scopes", description: "Prefix palette search to list type, state, or age values, e.g. type:release", group: "App" },
  { key: "Shift+Enter", label: "Filter to repo", description: "In palette search, filter the inbox to the highlighted thread or repo", group: "App" },
  { key: "Cmd+B", label: "Sidebar", description: "Show or hide the main menu", group: "App" },
  { key: "Cmd+F12", label: "Theme", description: "Cycle light / dark / system", group: "App" },
  { key: "Alt", label: "Hints", description: "Hold to reveal key hints", group: "App" },
  { key: "Esc", label: "Clear", description: "Clear selection, or close this help", group: "App" },
  { key: "?", label: "Help", description: "Show this shortcut list", group: "App" },
];

export function isToggleSidebarEvent(e: KeyboardEvent): boolean {
  // Cmd+B on macOS, Ctrl+B elsewhere. Case-insensitive; ignore Alt and
  // Shift combos so e.g. Alt+Cmd+B or Cmd+Shift+B (browser bookmark
  // bar) does not toggle.
  if (e.altKey || e.shiftKey) return false;
  if (!e.metaKey && !e.ctrlKey) return false;
  return typeof e.key === "string" && e.key.toLowerCase() === "b";
}

export function isCycleThemeEvent(e: KeyboardEvent): boolean {
  // Cmd+F12 on macOS, Ctrl+F12 elsewhere. Ignore Alt and Shift combos.
  if (e.altKey || e.shiftKey) return false;
  if (!e.metaKey && !e.ctrlKey) return false;
  return e.key === "F12";
}

export function isAltHintKey(e: KeyboardEvent): boolean {
  // Browsers report the Alt modifier as "Alt"; some macOS layouts
  // historically report "Option". Accept both.
  return e.key === "Alt" || e.key === "Option";
}

export function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as unknown as {
    closest?: (selector: string) => unknown;
    isContentEditable?: boolean;
  } | null;
  if (!el) return false;
  if (el.isContentEditable) return true;
  try {
    return !!el.closest?.("input, textarea, select");
  } catch {
    return false;
  }
}
