import { getProjects, type Project } from "./projects.js";
import { getProjectWorktrees, type Worktree } from "./worktrees.js";
import { readSessionHeader, type SessionHeader } from "./sessions.js";
import { getSessionRuntime } from "./session-runtime.js";
import { listPersistedSessionFlags, type PersistedSessionFlags } from "./session-attention.js";
import { getQueuePause, isQueuedMessageReady, listQueue } from "./session-queue.js";
import { readSessionGoal } from "./goal-state.js";
import { refreshWorktreePullRequests } from "./worktree-pull-requests.js";
import { emitWorktreeUpdated } from "./events.js";
import {
  deriveSessionState,
  deriveTaskStatus,
  isTaskUnseen,
  latestTaskActivity,
  taskPrSuggestion,
  type SessionActivitySignals,
  type Task,
  type TaskView,
} from "../../shared/tasks.js";

/*
 * Builds `TaskView`s: a task joined with its project, worktree, sessions,
 * and the live signals its derived status depends on (design §3).
 *
 * One `TaskViewContext` is loaded per request so the project list, worktree
 * registry, and persisted attention scan are read once, however many tasks
 * are rendered.
 */

export interface TaskViewContext {
  projects: Map<string, Project>;
  worktrees: Map<string, Worktree>;
  flags: PersistedSessionFlags;
  allTasks: Task[];
}

export async function loadTaskViewContext(allTasks: Task[]): Promise<TaskViewContext> {
  const projects = await getProjects();
  const worktrees = new Map<string, Worktree>();
  const projectIds = new Set(allTasks.map((task) => task.projectId));
  for (const project of projects) {
    if (!projectIds.has(project.id)) continue;
    const projectWorktrees = await getProjectWorktrees(project.id, { includeRemoved: true });
    for (const worktree of projectWorktrees) worktrees.set(worktree.id, worktree);
    // Throttled and off the request path; keeps PR badges and the
    // merged/closed suggestion current without a separate poller.
    refreshWorktreePullRequests(project.path, projectWorktrees, (updated) =>
      emitWorktreeUpdated(project.id, updated)
    );
  }
  return {
    projects: new Map(projects.map((project) => [project.id, project])),
    worktrees,
    flags: await listPersistedSessionFlags(),
    allTasks,
  };
}

export async function buildTaskView(task: Task, context: TaskViewContext): Promise<TaskView> {
  const worktree = context.worktrees.get(task.worktreeId);
  const headers = worktree ? await readHeaders(worktree.path, task.sessionIds) : [];
  // Done tasks skip the live signals: their status is stored, and the queue
  // and goal reads would be wasted on history.
  const signals = await Promise.all(
    headers.map((header) => task.doneAt ? idleSignals(header) : gatherSignals(header, context.flags))
  );
  const latestActivityAt = latestTaskActivity(task, signals);
  const primary = headers.find((header) => header.id === task.primarySessionId) ?? headers[0];
  const pr = worktree?.linkedPr;
  const mainWorktreeId = [...context.worktrees.values()].find(
    (candidate) => candidate.projectId === task.projectId && candidate.isMain
  )?.id;
  return {
    ...task,
    status: deriveTaskStatus(task, signals),
    unseen: isTaskUnseen(task, latestActivityAt),
    latestActivityAt,
    projectName: context.projects.get(task.projectId)?.name ?? "(removed project)",
    worktreeName: worktree?.name ?? "(unknown worktree)",
    ...(worktree ? { worktreePath: worktree.path } : {}),
    ...(worktree?.branch ? { branch: worktree.branch } : {}),
    worktreePresence: worktree?.presence ?? "unknown",
    ...(primary?.provider ? { provider: primary.provider } : {}),
    ...(pr ? { pr } : {}),
    ...(taskPrSuggestion(task, pr) ? { prSuggestion: taskPrSuggestion(task, pr) } : {}),
    sessions: headers.map((header, index) => ({
      id: header.id,
      ...(header.title ? { title: header.title } : {}),
      ...(header.provider ? { provider: header.provider } : {}),
      createdAt: header.createdAt,
      lastActiveAt: header.lastActiveAt,
      state: deriveSessionState(signals[index]),
    })),
    childTaskIds: context.allTasks
      .filter((candidate) => candidate.parentTaskId === task.id)
      .map((candidate) => candidate.id),
    ...(mainWorktreeId ? { mainWorktreeId } : {}),
  };
}

export async function buildTaskViews(tasks: Task[], allTasks: Task[]): Promise<TaskView[]> {
  const context = await loadTaskViewContext(allTasks);
  return Promise.all(tasks.map((task) => buildTaskView(task, context)));
}

/* Archived sessions no longer belong to the task's live state. */
async function readHeaders(worktreePath: string, sessionIds: string[]): Promise<SessionHeader[]> {
  const headers = await Promise.all(sessionIds.map((id) => readSessionHeader(worktreePath, id)));
  return headers.filter(
    (header): header is SessionHeader => header !== null && header.status !== "archived"
  );
}

async function gatherSignals(
  header: SessionHeader,
  flags: PersistedSessionFlags
): Promise<SessionActivitySignals> {
  const runtime = getSessionRuntime(header.id);
  const [queue, pause, goal] = await Promise.all([
    listQueue(header.id),
    getQueuePause(header.id),
    readSessionGoal(header.id),
  ]);
  const now = Date.now();
  // A paused queue does not advance on its own, so its entries are not
  // pending work; a user-input pause is already reported as awaiting input.
  const queued = !pause && queue.some((message) => isQueuedMessageReady(message, now));
  const delayedWake = !pause && queue.some((message) => !isQueuedMessageReady(message, now));
  return {
    sessionId: header.id,
    lastActiveAt: header.lastActiveAt,
    awaitingInput:
      runtime.awaitingUserInput === true ||
      (runtime.pendingApprovals?.size ?? 0) > 0 ||
      flags.awaitingInput.has(header.id),
    errored: !runtime.active && flags.errored.has(header.id),
    active: runtime.active,
    queued,
    followUpPending: delayedWake || goal !== null,
  };
}

function idleSignals(header: SessionHeader): SessionActivitySignals {
  return {
    sessionId: header.id,
    lastActiveAt: header.lastActiveAt,
    awaitingInput: false,
    errored: false,
    active: false,
    queued: false,
    followUpPending: false,
  };
}
