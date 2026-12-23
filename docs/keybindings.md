# Keybindings

ghn is keyboard-first with vim-style single-key bindings: `j` / `k` to move,
`x` to select, `d` for done, no mouse needed.

Press `?` anywhere in the app for the full list. That dialog is the source of
truth; this page mirrors it and may lag behind it.

Single-key bindings stay out of the way while typing in inputs. `Cmd` below
means `Ctrl` on Linux.

## Navigate

| Keys | Action |
|---|---|
| `j` / `k` | Move focus down / up, or to the next / previous thread when details are open |
| `n` / `p` | Jump to the next or previous repository with open items |
| `[` / `]` | Jump to the previous / next thread while details are open |
| `o` | Open the focused thread in a new tab |
| `Shift+D` | Open the focused thread details in the side panel |
| `Ctrl / Cmd + click` | In the filter sidebar, click shows only that row, `Ctrl/Cmd+click` or the checkbox adds or removes it, `Shift+click` selects a range; right-click a selected repo to act on all selected |

In the sidebar lists themselves, `Enter` shows only the focused row, `Space`
adds or removes it, the arrow keys and `Home`/`End` move between rows,
`Shift+Arrow` extends the selection, `Cmd/Ctrl+A` adds every visible row in
that list (rows in a collapsed section are not added, but ones already
selected stay selected), and `Esc` clears it.

Holding `Shift` or `Cmd/Ctrl` over a row previews the click before it
happens: rows it would add get a dashed outline, rows it would drop fade and
strike through. When a click, `Esc`, or Clear drops two or more selected
rows, the bar above the list offers Undo for ten seconds (`Cmd/Ctrl+Z`
while the sidebar has focus).

## Triage

Triaging acts on the selection, or on the focused row when nothing is selected.

| Keys | Action |
|---|---|
| `x` | Toggle the focused row |
| `d` | Mark done |
| `w` | Clear the Resolved & FYI tray (with 10-second Undo) |
| `Shift+U` | Unsubscribe, with confirmation |
| `u` | Mark unread |
| `r` | Mark read |
| `s` | Refresh from GitHub |
| `c` | Copy the focused thread link |
| `a` | Select or clear all visible rows |

## App

| Keys | Action |
|---|---|
| `Cmd+K` | Search threads, repos, commands, and filters |
| `Cmd+B` | Show or hide the main menu |
| `Cmd+F12` | Cycle light / dark / system theme |
| `Alt` (hold) | Reveal key hints |
| `Esc` | Clear selection, or close the open dialog |
| `?` | Show the shortcut list |
