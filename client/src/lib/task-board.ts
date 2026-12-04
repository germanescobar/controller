import { buildTaskQueue, type TaskStatus, type TaskView } from "../../../shared/tasks.ts";

/*
 * Pure board model (design §6): column contents and order, which drops are
 * allowed, and card timestamps. Kept free of React so it can be unit
 * tested.
 */

export const BOARD_COLUMNS: readonly TaskStatus[] = ["needs_attention", "running", "in_review", "done"];

export type BoardColumns = Record<TaskStatus, TaskView[]>;

/**
 * Lay tasks out in columns. Active columns follow the sidebar queue order;
 * Done is newest-done first.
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
