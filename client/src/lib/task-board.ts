import { buildTaskQueue, type TaskStatus, type TaskView } from "../../../shared/tasks.ts";

/*
 * Pure board model (design §6): column contents and order, which drops are
 * allowed, and card timestamps. Kept free of React so it can be unit
 * tested.
 */

// Board order is left-to-right workflow; the sidebar queue keeps Needs attention first.
export const BOARD_COLUMNS: readonly TaskStatus[] = ["running", "needs_attention", "in_review", "done"];

export type BoardColumns = Record<TaskStatus, TaskView[]>;

/**
 * Lay tasks out in columns. Each active column sorts like its sidebar
 * queue section; Done is newest-done first.
 */
export function buildBoardColumns(active: readonly TaskView[], done: readonly TaskView[]): BoardColumns {
  const queue = buildTaskQueue(active.filter((task) => task.status !== "done"));
  return {
    needs_attention: queue.needsAttention,
    running: queue.running,
    in_review: queue.inReview,
    done: [...done].sort((a, b) => Date.parse(b.doneAt ?? "") - Date.parse(a.doneAt ?? "")),
  };
}

/** The action a drop performs, or null when the drop is not allowed. */
export type BoardDrop = "done" | "reopen";

/**
 * Only Done is stored, so a card can be dropped on Done (mark done) or
 * dragged out of Done onto any other column (reopen). Moving between the
 * derived columns is not allowed.
 */
export function boardDropAction(task: Pick<TaskView, "status">, column: TaskStatus): BoardDrop | null {
  if (column === "done") return task.status === "done" ? null : "done";
  return task.status === "done" ? "reopen" : null;
}

/** Compact relative time for cards: "now", "5m", "3h", "2d". */
export function formatRelativeTime(iso: string, now = Date.now()): string {
  const diffMs = now - Date.parse(iso);
  if (!Number.isFinite(diffMs) || diffMs < 60_000) return "now";
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** The keyboard-selected card on the board. */
export interface BoardSelection {
  column: TaskStatus;
  index: number;
}

export type BoardDirection = "up" | "down" | "left" | "right";

const KEY_DIRECTIONS: Record<string, BoardDirection> = {
  ArrowUp: "up",
  k: "up",
  ArrowDown: "down",
  j: "down",
  ArrowLeft: "left",
  h: "left",
  ArrowRight: "right",
  l: "right",
};

/** Map a board navigation key (arrows or h/j/k/l) to a direction. */
export function boardKeyDirection(key: string): BoardDirection | null {
  return KEY_DIRECTIONS[key] ?? null;
}

/**
 * Move the selection. With no selection, the first card of the first
 * non-empty column is selected. Left/right skip empty columns and keep the
 * row when the target column is long enough.
 */
export function moveBoardSelection(
  columns: BoardColumns,
  selection: BoardSelection | null,
  direction: BoardDirection,
): BoardSelection | null {
  const nonEmpty = BOARD_COLUMNS.filter((column) => columns[column].length > 0);
  if (nonEmpty.length === 0) return null;
  const current = selection && columns[selection.column].length > 0 ? selection : null;
  if (!current) return { column: nonEmpty[0], index: 0 };
  const length = columns[current.column].length;
  const index = Math.min(current.index, length - 1);
  if (direction === "up") return { column: current.column, index: Math.max(index - 1, 0) };
  if (direction === "down") return { column: current.column, index: Math.min(index + 1, length - 1) };
  const order = BOARD_COLUMNS.indexOf(current.column);
  const step = direction === "left" ? -1 : 1;
  for (let next = order + step; next >= 0 && next < BOARD_COLUMNS.length; next += step) {
    const column = BOARD_COLUMNS[next];
    if (columns[column].length > 0) return { column, index: Math.min(index, columns[column].length - 1) };
  }
  return { column: current.column, index };
}

/** The task under the selection, if it still exists. */
export function selectedBoardTask(columns: BoardColumns, selection: BoardSelection | null): TaskView | null {
  if (!selection) return null;
  return columns[selection.column][selection.index] ?? null;
}

/* Overlay only unacknowledged local mutations; fetched history stays authoritative. */
export function mergeBoardDone(
  active: readonly TaskView[],
  history: readonly TaskView[],
  recent: ReadonlyMap<string, TaskView>,
  acknowledged: ReadonlyMap<string, TaskView> = new Map(),
): TaskView[] {
  const activeIds = new Set(active.map((task) => task.id));
  const pending = [...recent.values()].filter((task) => acknowledged.get(task.id) !== task);
  return [...new Map([...history, ...pending].map((task) => [task.id, task])).values()]
    .filter((task) => !activeIds.has(task.id));
}
