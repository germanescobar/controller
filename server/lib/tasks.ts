import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { readJsonRegistry, withLock, writeJsonRegistry } from "./json-registry.js";
import { isSafeId, taskFile, tasksDir } from "./paths.js";
import { emitTaskRemoved, emitTaskUpdated } from "./events.js";
import { TASK_COMMENT_MAX_LENGTH, type TaskComment, type Task, type TaskCreator } from "../../shared/tasks.js";

/*
 * Task storage (design §9): one JSON record per task under
 * `<controllerHome>/tasks/<taskId>.json`, written atomically through the
 * shared registry helpers (tmp + fsync + rename, last good copy in `.bak`).
 *
 * Every read-modify-write holds the per-task lock, and operations that must
 * see every task to stay consistent (create-or-attach by worktree) hold the
 * directory lock, so concurrent session starts cannot create two tasks for
 * one worktree.
 */

export class TaskNotFoundError extends Error {
  constructor(taskId: string) {
    super(`Task not found: ${taskId}`);
    this.name = "TaskNotFoundError";
  }
}

/** A task edit or creation was rejected because a field is invalid. */
export class TaskValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskValidationError";
  }
}

export interface NewTaskInput {
  id?: string;
  projectId: string;
  worktreeId: string;
  title: string;
  description: string;
  createdBy: TaskCreator;
  parentTaskId?: string;
  primarySessionId?: string;
  sessionIds?: string[];
  createdAt?: string;
  doneAt?: string;
  lastSeenAt?: string;
}

/** Field edits accepted from users and agents. */
export interface TaskPatch {
  title?: string;
  description?: string;
  /* An empty string clears the PR link. */
  prUrl?: string;
}

export const TASK_TITLE_MAX_LENGTH = 200;

export async function readTask(taskId: string): Promise<Task | null> {
  if (!isSafeId(taskId)) return null;
  const { value } = await readJsonRegistry<Task | null>(taskFile(taskId), {
    defaultValue: null,
    backup: `${taskFile(taskId)}.bak`,
    validate: validateTask,
  });
  return value;
}

/** Every task, newest first. Unreadable records are logged and skipped. */
export async function listTasks(): Promise<Task[]> {
  const dir = tasksDir();
  let version: number;
  try {
    version = (await fs.stat(dir)).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  // Atomic writes rename into the directory, which bumps its mtime, so the
  // cache is safe across processes sharing the home.
  if (cache && cache.dir === dir && cache.version === version) return [...cache.tasks];
  const files = (await fs.readdir(dir)).filter((file) => file.endsWith(".json"));
  const tasks: Task[] = [];
  for (const file of files) {
    const id = path.basename(file, ".json");
    try {
      const task = await readTask(id);
      if (task) tasks.push(task);
    } catch (error) {
      console.error(`Skipping unreadable task ${id}: ${(error as Error).message}`);
    }
  }
  tasks.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  cache = { dir, version, tasks };
  return [...tasks];
}

export async function createTask(input: NewTaskInput): Promise<Task> {
  return withLock(tasksDir(), () => insertTask(input));
}

export async function findTaskBySessionId(sessionId: string): Promise<Task | null> {
  return (await listTasks()).find((task) => task.sessionIds.includes(sessionId)) ?? null;
}

/**
 * Attach a session to the worktree's most recent active task, or create a
 * new task when every task there is Done (or there is none). Several tasks
 * can share a worktree; a follow-up after a task is Done gets its own card
 * instead of reopening history. Runs under the directory lock so two
 * sessions started together share one task.
 */
export async function attachSessionToWorktreeTask(
  sessionId: string,
  worktreeId: string,
  createInput: () => Promise<NewTaskInput>,
): Promise<Task> {
  return withLock(tasksDir(), async () => {
    // `listTasks` is newest first.
    const existing = (await listTasks()).find((task) => task.worktreeId === worktreeId && !task.doneAt);
    if (existing) return attachSession(existing.id, sessionId);
    const input = await createInput();
    return insertTask({ ...input, primarySessionId: sessionId, sessionIds: [sessionId] });
  });
}

/** Add a session to a task; the first session becomes the primary one. */
export async function attachSession(taskId: string, sessionId: string): Promise<Task> {
  return mutateTask(taskId, (task) => {
    if (!task.sessionIds.includes(sessionId)) task.sessionIds.push(sessionId);
    task.primarySessionId ??= sessionId;
  });
}

export async function updateTaskFields(taskId: string, patch: TaskPatch): Promise<Task> {
  const title = patch.title?.trim();
  if (patch.title !== undefined && !title) throw new TaskValidationError("title must not be empty");
  if (title && title.length > TASK_TITLE_MAX_LENGTH) {
    throw new TaskValidationError(`title must be at most ${TASK_TITLE_MAX_LENGTH} characters`);
  }
  return mutateTask(taskId, (task) => {
    if (title) task.title = title;
    if (patch.description !== undefined) task.description = patch.description;
    if (patch.prUrl !== undefined) {
      const prUrl = patch.prUrl.trim();
      if (prUrl) task.prUrl = prUrl;
      else delete task.prUrl;
    }
  });
}

/** Move a task to Done. Done also marks it seen (design §3). */
export async function markTaskDone(taskId: string, now = new Date().toISOString()): Promise<Task> {
  return mutateTask(taskId, (task) => {
    task.doneAt ??= now;
    task.lastSeenAt = now;
  });
}

export async function reopenTask(taskId: string): Promise<Task> {
  return mutateTask(taskId, (task) => {
    delete task.doneAt;
  });
}

export async function markTaskSeen(taskId: string, now = new Date().toISOString()): Promise<Task> {
  return mutateTask(taskId, (task) => {
    task.lastSeenAt = now;
  });
}

/** Set `lastSeenAt` only when the task has none (used by the one-time radar import). */
export async function importTaskSeenAt(taskId: string, seenAt: string): Promise<Task> {
  return mutateTask(taskId, (task) => {
    task.lastSeenAt ??= seenAt;
  });
}

export async function deleteTask(taskId: string): Promise<void> {
  await withLock(taskFile(taskId), async () => {
    const task = await readTask(taskId);
    await fs.rm(taskFile(taskId) + ".comments", { force: true });
    await fs.rm(taskFile(taskId) + ".comments.bak", { force: true });
    await fs.rm(taskFile(taskId), { force: true });
    await fs.rm(`${taskFile(taskId)}.bak`, { force: true });
    cache = null;
    if (task) emitTaskRemoved(task.projectId, task.id);
  });
}

/** Keep transition receipts in the same atomic record as task status. */
export function taskStatusTransitions(task: Task): NonNullable<Task["statusTransitions"]> {
  const transitions = [...(task.statusTransitions ?? [])];
  const current: typeof transitions = [];
  if (task.verification?.stage === "approved") current.push({ kind: "ready", id: task.verification.attempt });
  if (task.doneAt) current.push({ kind: "done", id: task.doneAt });
  for (const entry of current) {
    if (!transitions.some(({ kind, id }) => kind === entry.kind && id === entry.id)) transitions.push(entry);
  }
  return transitions;
}

/* Read and mutate under the task lock. Return false to skip an unchanged write. */
export async function mutateTask(taskId: string, mutate: (task: Task) => void | false | Promise<void | false>): Promise<Task> {
  return withLock(taskFile(taskId), async () => {
    const task = await readTask(taskId);
    if (!task) throw new TaskNotFoundError(taskId);
    const previous = taskStatusTransitions(task);
    if (await mutate(task) !== false) {
      if (previous.length) task.statusTransitions = previous;
      const transitions = taskStatusTransitions(task);
      if (transitions.length) task.statusTransitions = transitions;
      await writeTask(task);
    }
    return task;
  });
}

/* Caller holds the directory lock. */
async function insertTask(input: NewTaskInput): Promise<Task> {
  const title = input.title.trim();
  if (!title) throw new TaskValidationError("title must not be empty");
  const sessionIds = input.sessionIds ?? (input.primarySessionId ? [input.primarySessionId] : []);
  const task: Task = {
    id: input.id ?? randomUUID(),
    projectId: input.projectId,
    worktreeId: input.worktreeId,
    ...(input.primarySessionId ?? sessionIds[0]
      ? { primarySessionId: input.primarySessionId ?? sessionIds[0] }
      : {}),
    sessionIds,
    title: title.slice(0, TASK_TITLE_MAX_LENGTH),
    description: input.description,
    createdBy: input.createdBy,
    ...(input.parentTaskId ? { parentTaskId: input.parentTaskId } : {}),
    createdAt: input.createdAt ?? new Date().toISOString(),
    ...(input.doneAt ? { doneAt: input.doneAt } : {}),
    ...(input.lastSeenAt ? { lastSeenAt: input.lastSeenAt } : {}),
  };
  await withLock(taskFile(task.id), () => writeTask(task));
  return task;
}

async function writeTask(task: Task): Promise<void> {
  await writeJsonRegistry(taskFile(task.id), task, { validate: validateTask });
  cache = null;
  emitTaskUpdated(task.projectId, task.id);
}

let cache: { dir: string; version: number; tasks: Task[] } | null = null;

/* Throws on a malformed record so the registry helper treats it as corrupt. */
function validateTask(value: unknown): Task {
  if (!value || typeof value !== "object") throw new Error("task record is not an object");
  const task = value as Partial<Task>;
  const strings = ["id", "projectId", "worktreeId", "title", "description", "createdAt"] as const;
  for (const key of strings) {
    if (typeof task[key] !== "string") throw new Error(`task record is missing ${key}`);
  }
  if (!Array.isArray(task.sessionIds) || !task.sessionIds.every((id) => typeof id === "string")) {
    throw new Error("task record has invalid sessionIds");
  }
  if (!isTaskCreator(task.createdBy)) throw new Error("task record has invalid createdBy");
  return task as Task;
}

function isTaskCreator(value: unknown): value is TaskCreator {
  if (!value || typeof value !== "object") return false;
  const creator = value as { kind?: unknown; sessionId?: unknown; taskId?: unknown; scheduleId?: unknown };
  if (creator.kind === "user") return true;
  if (creator.kind === "coordinator") return typeof creator.sessionId === "string";
  if (creator.kind === "schedule") return typeof creator.scheduleId === "string";
  if (creator.kind === "task") {
    return typeof creator.sessionId === "string" && typeof creator.taskId === "string";
  }
  return false;
}

/* Separate registry keeps comment bodies out of task list polling. */
export async function readTaskComments(taskId: string): Promise<TaskComment[]> {
  if (!await readTask(taskId)) throw new TaskNotFoundError(taskId);
  return (await readJsonRegistry<TaskComment[]>(taskFile(taskId) + ".comments", {
    defaultValue: [],
    backup: taskFile(taskId) + ".comments.bak",
  })).value;
}

// An explicit task launch can run tools before its provider-assigned session
// ID reaches persistence. Bind requests to this particular launch, even when
// more than one session starts on the same task.
const taskCommentLaunches = new Map<string, { taskId?: string; sessionId: Promise<string | undefined> }>();

export function registerTaskCommentLaunch(taskId?: string) {
  const token = randomUUID();
  let resolve!: (sessionId: string | undefined) => void;
  const promise = new Promise<string | undefined>((settle) => { resolve = settle; });
  taskCommentLaunches.set(token, { taskId, sessionId: promise });
  let bound = false;
  const close = () => {
    taskCommentLaunches.delete(token);
    resolve(undefined);
  };
  return {
    token,
    bind: (sessionId: string) => {
      bound = true;
      resolve(sessionId);
    },
    closeIfUnbound: () => {
      if (!bound) close();
    },
    close,
  };
}

export async function resolveTaskCommentLaunch(taskId: string, token: string): Promise<string> {
  const launch = taskCommentLaunches.get(token);
  const sessionId = launch && (!launch.taskId || launch.taskId === taskId) ? await launch.sessionId : undefined;
  if (!sessionId) throw new TaskValidationError("Could not verify the session for this comment");
  return sessionId;
}

export async function appendTaskComment(
  taskId: string,
  body: string,
  author: Pick<TaskComment, "authorKind" | "sessionId">
): Promise<TaskComment> {
  if (!body.trim() || body.length > TASK_COMMENT_MAX_LENGTH) {
    throw new TaskValidationError(`comment must contain 1–${TASK_COMMENT_MAX_LENGTH} characters`);
  }
  return withLock(taskFile(taskId), async () => {
    const task = await readTask(taskId);
    if (!task) throw new TaskNotFoundError(taskId);
    if (author.sessionId && !task.sessionIds.includes(author.sessionId)) {
      throw new TaskValidationError("Comment session must belong to the task");
    }
    const comments = await readTaskComments(taskId);
    const comment: TaskComment = { id: randomUUID(), body: body.trim(), createdAt: new Date().toISOString(), ...author };
    await writeJsonRegistry(taskFile(taskId) + ".comments", [...comments, comment]);
    emitTaskUpdated(task.projectId, task.id);
    return comment;
  });
}
