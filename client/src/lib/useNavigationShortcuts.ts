import { useEffect, useRef } from "react";
import type { ShortcutBindings } from "../../../shared/shortcuts.ts";
import { matchesEvent, parseChord } from "./shortcut-match.ts";
import { isRecordingChord } from "./useShortcutBindings.tsx";

/*
 * App-wide task-board navigation chords (design §8):
 *
 *   - `commandPalette`  (default `cmd-k`)       → open the Go to… palette
 *   - `openCoordinator` (default `cmd-shift-c`) → open the coordinator of
 *     the current task's project
 *   - `openBoard`       (default `cmd-shift-b`) → open the task board
 *
 * They are modifier chords, so unlike the Files-panel chords they also fire
 * from the composer: jumping elsewhere is the point. They stay silent while
 * the Settings recorder captures a chord, on auto-repeat, inside dialogs
 * (so the palette can own its keys), and inside the terminal.
 */
export interface UseNavigationShortcutsOptions {
  bindings: ShortcutBindings | null;
  onOpenPalette: () => void;
  onOpenCoordinator: () => void;
  onOpenBoard: () => void;
}

const ACTIONS = ["commandPalette", "openCoordinator", "openBoard"] as const;

export function useNavigationShortcuts(options: UseNavigationShortcutsOptions): void {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (isRecordingChord() || event.repeat) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.closest("dialog,[role='dialog'],.xterm")) return;
      const { bindings, onOpenPalette, onOpenCoordinator, onOpenBoard } = optionsRef.current;
      if (!bindings) return;
      const handlers = { commandPalette: onOpenPalette, openCoordinator: onOpenCoordinator, openBoard: onOpenBoard };
      for (const action of ACTIONS) {
        const chord = parseChord(bindings[action]);
        if (!chord || !matchesEvent(chord, event)) continue;
        event.preventDefault();
        handlers[action]();
        return;
      }
    }
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, []);
}
