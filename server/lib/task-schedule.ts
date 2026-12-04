import { getWorktree } from "./worktrees.js";
import { createTask, deleteTask, TASK_TITLE_MAX_LENGTH } from "./tasks.js";
import { startSessionInProcess } from "./session-start.js";
import type { StartScheduledSessionParams } from "./schedules.js";

/*
 * Scheduled runs on the board. A run on the main worktree gets its own task
 * (created by the schedule), so a daily sweep lands in In Review like any
 * delegated work instead of disappearing into the Projects tree. The task is
 * written before the session starts so the run's first turn already knows
 * its task (preamble and `CONTROLLER_TASK_ID`).
 *
 * A run on a feature worktree joins that worktree's task through the normal
 * session hooks, keeping "one task per feature worktree" intact. Main is the
 * only worktree that can hold several tasks, all of them scheduled runs.
 */

type StartSession = typeof startSessionInProcess;

export async function startScheduledRun(
  params: StartScheduledSessionParams,
  startSession: StartSession = startSessionInProcess
): Promise<{ sessionId: string }> {
  const worktree = await getWorktree(params.projectId, params.worktreeId);
  if (!worktree?.isMain) return startSession(params);
  const title = scheduledRunTitle(params.prompt);
  const task = await createTask({
    projectId: params.projectId,
    worktreeId: worktree.id,
    title,
    description: params.prompt,
    createdBy: { kind: "schedule", scheduleId: params.scheduleId },
  });
  try {
    return await startSession({ ...params, worktreeId: worktree.id, title, taskId: task.id });
  } catch (error) {
    await deleteTask(task.id);
    throw error;
  }
}

/** First line of the prompt, bounded, so cards stay readable. */
export function scheduledRunTitle(prompt: string): string {
  const firstLine = prompt.trim().split("\n")[0]?.trim() || "Scheduled run";
  const max = Math.min(80, TASK_TITLE_MAX_LENGTH);
  return firstLine.length > max ? `${firstLine.slice(0, max - 1)}…` : firstLine;
}
