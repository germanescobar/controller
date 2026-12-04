import { fuzzyScore } from "./file-finder.ts";
import { TASK_STATUS_LABELS, type TaskView } from "../../../shared/tasks.ts";

/*
 * Items and ranking for the Cmd+K "Go to…" palette (design §8): one entry
 * for the global Task Board, per project coordinator and per active task.
 */

export type PaletteItem =
  | { kind: "board"; id: "board"; label: string; detail: string }
  | { kind: "coordinator"; id: string; projectId: string; label: string; detail: string }
  | { kind: "task"; id: string; task: TaskView; label: string; detail: string };

export function buildPaletteItems(
  projects: readonly { id: string; name: string }[],
  tasks: readonly TaskView[],
): PaletteItem[] {
  const coordinators: PaletteItem[] = projects.map((project) => ({
    kind: "coordinator",
    id: `coordinator:${project.id}`,
    projectId: project.id,
    label: `${project.name} coordinator`,
    detail: "Coordinator",
  }));
  const taskItems: PaletteItem[] = tasks.map((task) => ({
    kind: "task",
    id: `task:${task.id}`,
    task,
    label: task.title,
    detail: `${task.projectName} · ${task.worktreeName} · ${TASK_STATUS_LABELS[task.status]}`,
  }));
  return [{ kind: "board", id: "board", label: "Task Board", detail: "All projects" }, ...coordinators, ...taskItems];
}

/**
 * Fuzzy-rank items by label (and project/worktree detail). An empty query
 * keeps the input order: Task Board, coordinators, then tasks.
 */
export function rankPaletteItems(items: readonly PaletteItem[], query: string): PaletteItem[] {
  if (!query.trim()) return [...items];
  return items
    .map((item, index) => {
      const labelScore = fuzzyScore(item.label, query);
      const detailScore = fuzzyScore(`${item.label} ${item.detail}`, query);
      // Label hits outrank hits that need the project/worktree text.
      const score = labelScore !== null ? labelScore + 1000 : detailScore;
      return { item, index, score };
    })
    .filter((entry): entry is { item: PaletteItem; index: number; score: number } => entry.score !== null)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.item);
}
