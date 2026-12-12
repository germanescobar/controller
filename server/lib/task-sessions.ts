import { locateSessionPath } from "./session-locator.js";
import { getWorktree, type Worktree } from "./worktrees.js";
import {
  attachSession,
  attachSessionToWorktreeTask,
  findTaskBySessionId,
  readTask,
  reopenTask,
} from "./tasks.js";
import type { Task, TaskCreator } from "../../shared/tasks.js";

/*
 * Glue between the session pipeline and tasks.
 *
 * Every turn start reports to `recordTaskSessionTurn`, which keeps the
 * invariant "every non-main worktree with sessions is one task": a new
 * session joins its worktree's task (or the task named by `--task`), and a
 * worktree without a task gets one, built with the same rules as the
 * one-time backfill. Main-worktree sessions (coordinators, planning) are
 * never tasks. A turn on a Done task reopens it (design §3).
 */

/* Descriptions derived from a first message are capped so a pasted log
 * cannot bloat every task listing. */
export const DERIVED_DESCRIPTION_MAX_LENGTH = 4000;

export interface TaskSessionTurn {
  projectId: string;
  worktree: Pick<Worktree, "id" | "name" | "isMain">;
  sessionId: string;
  isNewSession: boolean;
  /* Explicit or implicit task selected before provider launch. */
  requestedTaskId?: string;
  /* The session that spawned this one, when any. */
  parentSessionId?: string;
  title?: string;
  firstMessage: string;
}

export async function implicitTaskInput(turn: Omit<TaskSessionTurn, "sessionId" | "isNewSession" | "requestedTaskId">) {
  return {
    projectId: turn.projectId,
    worktreeId: turn.worktree.id,
    title: turn.title?.trim() || turn.worktree.name,
    description: truncateDescription(turn.firstMessage),
    ...(await deriveTaskCreator(turn.parentSessionId)),
  };
}

export async function recordTaskSessionTurn(turn: TaskSessionTurn): Promise<Task | null> {
  let task = turn.isNewSession && turn.requestedTaskId ? null : await findTaskBySessionId(turn.sessionId);
  if (!task && turn.requestedTaskId) {
    task = await attachSession(turn.requestedTaskId, turn.sessionId);
  }
  // Covers brand-new sessions and existing ones that never joined a task
  // (e.g. a branched session's first real turn).
  if (!task && !turn.worktree.isMain) {
    task = await attachSessionToWorktreeTask(turn.sessionId, turn.projectId, turn.worktree.id, () => implicitTaskInput(turn));
  }
  if (task?.doneAt) task = await reopenTask(task.id);
  return task;
}

/**
 * Validate a `--task` request before any agent is spawned: the task must
 * exist and live in the worktree the session will run in.
 */
export async function validateRequestedTask(
  taskId: string,
  projectId: string,
  worktreeId: string
): Promise<{ task: Task } | { error: string; status: number }> {
  const task = await readTask(taskId);
  if (!task) return { error: `Task not found: ${taskId}`, status: 404 };
  if (task.projectId !== projectId || task.worktreeId !== worktreeId) {
    return {
      error: `Task ${taskId} belongs to worktree ${task.worktreeId}; start its sessions there`,
      status: 400,
    };
  }
  return { task };
}

/**
 * Who created a task spawned by `callerSessionId` (design §2.2): a task
 * session spawns a child task, a main-worktree session acts as the
 * coordinator, and anything else (or no caller) is the user.
 */
export async function deriveTaskCreator(
  callerSessionId: string | undefined
): Promise<{ createdBy: TaskCreator; parentTaskId?: string }> {
  if (!callerSessionId) return { createdBy: { kind: "user" } };
  const callerTask = await findTaskBySessionId(callerSessionId);
  if (callerTask) {
    return {
      createdBy: { kind: "task", taskId: callerTask.id, sessionId: callerSessionId },
      parentTaskId: callerTask.id,
    };
  }
  const located = await locateSessionPath(callerSessionId);
  if (!located) return { createdBy: { kind: "user" } };
  // Legacy main-worktree sessions carry no worktree id.
  const worktree = await getWorktree(located.projectId, located.worktreeId || "main");
  if (worktree?.isMain) return { createdBy: { kind: "coordinator", sessionId: callerSessionId } };
  return { createdBy: { kind: "user" } };
}

export function truncateDescription(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= DERIVED_DESCRIPTION_MAX_LENGTH) return trimmed;
  return `${trimmed.slice(0, DERIVED_DESCRIPTION_MAX_LENGTH)}…`;
}
