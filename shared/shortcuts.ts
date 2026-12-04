/*
 * Canonical shortcut action list shared by the server (which persists
 * overrides) and the client (which reads them and renders the keyboard
 * chips). Defining the list in one place keeps the two sides from drifting.
 *
 * A "chord" is a serialised `KeyboardEvent` description. We store it as a
 * plain string of the form `<modifiers>-<key>` (lower-case, hyphen-joined
 * modifier tokens) so the file stays JSON-friendly and human-readable:
 *
 *   "cmd-shift-n"     // ⌘⇧N on macOS
 *   "ctrl-d"          // Ctrl+D everywhere
 *   "escape"
 *
 * The platform-appropriate modifier (Cmd on macOS, Ctrl elsewhere) is
 * resolved by the matcher at runtime against `event.metaKey` /
 * `event.ctrlKey`, so the user only has to think about the *label* —
 * they bind "Cmd+N" on macOS and "Ctrl+N" on Linux/Windows and the
 * matcher accepts either shape for the same logical action.
 *
 * Issue #235.
 */

export type ShortcutActionId =
  | "focusAdvanceNext"
  | "focusStay"
  | "focusDone"
  | "focusAutoAdvance"
  | "filesPanelToggle"
  | "filesPanelSearch"
  | "commandPalette"
  | "openCoordinator"
  | "openBoard";

export interface ShortcutActionSpec {
  id: ShortcutActionId;
  /** Short verb shown in the settings list. */
  label: string;
  /** One-line description of what the action does. */
  description: string;
}

export const SHORTCUT_ACTIONS: ShortcutActionSpec[] = [
  {
    id: "focusAdvanceNext",
    label: "Next task",
    description:
      "Mark the current task seen and open the next task in the queue (Needs attention, then In Review). While an advance countdown is pending, this commits the advance immediately instead of waiting.",
  },
  {
    id: "focusStay",
    label: "Stay on task",
    description: "Cancel a pending advance countdown.",
  },
  {
    id: "focusDone",
    label: "Mark task done",
    description:
      "Move the current task to Done and open the next one. No-op when the open conversation is not part of a task.",
  },
  {
    id: "focusAutoAdvance",
    label: "Toggle auto-advance",
    description:
      "Toggle the post-reply auto-advance countdown on or off. When off, replies stay on the current task until you hit Next or Mark Done manually. Next always advances regardless of this setting.",
  },
  {
    id: "filesPanelToggle",
    label: "Toggle Files panel",
    description:
      "Open the right-side Files panel on the file explorer, or close it when it's already showing the file explorer. Mirrors the editor convention.",
  },
  {
    id: "filesPanelSearch",
    label: "Find file",
    description:
      "Open a fuzzy file finder scoped to the active worktree. Type to filter by path; Enter jumps to the selected file in the Files panel.",
  },
  {
    id: "commandPalette",
    label: "Go to…",
    description: "Open the palette to jump to any project coordinator or task by fuzzy search.",
  },
  {
    id: "openCoordinator",
    label: "Open coordinator",
    description:
      "Open the coordinator of the current task's project (or of the active project), creating it on first use.",
  },
  {
    id: "openBoard",
    label: "Open task board",
    description:
      "Open the task board. On the board, use the arrow keys or h/j/k/l to move, Enter to open a task, and d to mark it Done.",
  },
];

/**
 * Default chords. We use `ctrl-*` everywhere (not `cmd-*`) because
 * Cmd collides with too many macOS system shortcuts (Cmd+W, Cmd+Q,
 * Cmd+R, …) and the user is more likely to want a fresh binding than
 * to override one of those. The matcher is strict per-platform
 * (see `client/src/lib/shortcut-match.ts`), so a stored `ctrl-n`
 * matches ⌃N on macOS and Ctrl+N everywhere else — never both.
 *
 * Files-panel chords are the exception: `cmd-b` and `cmd-p` mirror
 * the VS Code / Cursor / Sublime / Atom defaults for "toggle
 * explorer" and "open file". Neither is in `RESERVED_SHORTCUTS` and
 * neither collides with a macOS system chord, so accepting Cmd here
 * matches the editor convention users already know. The matcher
 * still applies the strict per-platform rule, so on Linux/Windows
 * the same `cmd-b` chord fires on Ctrl+B.
 */
export const DEFAULT_SHORTCUT_BINDINGS: Record<ShortcutActionId, string> = {
  focusAdvanceNext: "ctrl-n",
  focusStay: "ctrl-s",
  focusDone: "ctrl-d",
  focusAutoAdvance: "ctrl-t",
  filesPanelToggle: "cmd-b",
  filesPanelSearch: "cmd-p",
  commandPalette: "cmd-k",
  openCoordinator: "cmd-shift-c",
  openBoard: "cmd-shift-b",
};

/** Reserved OS / browser chords we warn about (but don't block). */
export const RESERVED_SHORTCUTS: string[] = [
  "cmd-w", // close window/tab
  "cmd-q", // quit
  "cmd-r", // reload
  "cmd-shift-r", // hard reload
  "cmd-shift-delete", // clear browsing data in some browsers
  "ctrl-w",
  "ctrl-r",
  "ctrl-shift-r",
  "ctrl-shift-delete",
  "alt-f4", // close window on Windows
  "f11", // full-screen toggle
];

/** Type for what the server returns to the client. */
export type ShortcutBindings = Record<ShortcutActionId, string>;