import { randomUUID } from "node:crypto";
import { getProject, type Project } from "./projects.js";
import { startSessionInProcess } from "./session-start.js";
import { attachSession, createTask, deleteTask, readTask, TASK_TITLE_MAX_LENGTH } from "./tasks.js";
import { deriveTaskCreator } from "./task-sessions.js";
import { getWorktree, WORKTREE_NAME_MAX_LENGTH, type Worktree } from "./worktrees.js";
import { getAgentProvider } from "./agents.js";
import { canonicalProviderId } from "./provider-id.js";
import type { Task, TaskCreator } from "../../shared/tasks.js";
import type { WorktreeCreatePlan, planWorktreeCreate } from "../routes/worktrees.js";

/*
 * `tasks create` (design §7): create the worktree, the task, and its
 * primary session as one operation. The task record is written before the
 * session starts so the agent can run `tasks show self` from its first
 * tool call; if the session fails to start, the task and the fresh
 * worktree are rolled back so nothing half-made is left behind.
 *
 * Worktree creation lives in `routes/worktrees.ts` (it streams git and
 * setup output), so it is imported lazily like `session-start.ts` does to
 * avoid a load-time cycle.
 */

export interface CreateTaskRequest {
  projectId: string;
  title: string;
  description: string;
  provider?: string;
  model?: string;
  /* Name for the new worktree; derived from the title when omitted. */
  worktreeName?: string;
  /* Reuse this existing feature worktree instead of creating one. */
  worktreeId?: string;
  /* The calling agent's session and task, when called from a session. */
  callerSessionId?: string;
  callerTaskId?: string;
}

export interface CreatedTask {
  task: Task;
  sessionId: string;
  url: string;
}

export class TaskCreateError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "TaskCreateError";
  }
}

type Emit = (event: Record<string, unknown>) => void;

/* Where the task's work happens: a worktree to create, or an existing one. */
type WorktreeTarget = { kind: "create"; plan: WorktreeCreatePlan } | { kind: "existing"; worktree: Worktree };

/** Validate a create request before any side effect; throws `TaskCreateError`. */
export async function prepareTaskCreate(request: CreateTaskRequest): Promise<{
  project: Project;
  target: WorktreeTarget;
  creator: { createdBy: TaskCreator; parentTaskId?: string };
}> {
  const project = await getProject(request.projectId);
  if (!project) throw new TaskCreateError(`Project not found: ${request.projectId}`, 404);
  const title = request.title.trim();
  if (!title) throw new TaskCreateError("title is required", 400);
  if (title.length > TASK_TITLE_MAX_LENGTH) {
    throw new TaskCreateError(`title must be at most ${TASK_TITLE_MAX_LENGTH} characters`, 400);
  }
  if (!request.description.trim()) throw new TaskCreateError("description is required", 400);
  // Fail before creating a worktree that would only be rolled back.
  if (request.provider && !getAgentProvider(canonicalProviderId(request.provider))) {
    throw new TaskCreateError(`Unknown agent provider: ${request.provider}`, 400);
  }
  if (request.worktreeId && request.worktreeName) {
    throw new TaskCreateError("pass either a worktree to reuse or a name for a new one, not both", 400);
  }
  const creator = await resolveCreator(request);
  if (request.worktreeId === "self") {
    if (!creator.parentTaskId) {
      throw new TaskCreateError("--worktree self requires a calling task session", 400);
    }
    const parent = await readTask(creator.parentTaskId);
    if (!parent || parent.projectId !== project.id) {
      throw new TaskCreateError("Calling task belongs to a different project", 400);
    }
    if (request.callerSessionId && !parent.sessionIds.includes(request.callerSessionId)) {
      throw new TaskCreateError("Calling session does not belong to the calling task", 400);
    }
    return { project, target: { kind: "existing", worktree: await existingWorktree(project, parent.worktreeId) }, creator };
  }
  if (request.worktreeId) {
    return { project, target: { kind: "existing", worktree: await existingWorktree(project, request.worktreeId) }, creator };
  }
  const { planWorktreeCreate: planWorktree } = await import("../routes/worktrees.js");
  const plan = request.worktreeName
    ? await planWorktree(project, { name: request.worktreeName })
    : await planFromTitle(project, title, planWorktree);
  if ("error" in plan) throw new TaskCreateError(plan.error, plan.status);
  return { project, target: { kind: "create", plan }, creator };
}

/* Tasks may share a feature worktree; the main worktree is for planning. */
async function existingWorktree(project: Project, worktreeId: string): Promise<Worktree> {
  const worktree = await getWorktree(project.id, worktreeId);
  if (!worktree) throw new TaskCreateError(`Worktree not found: ${worktreeId}`, 404);
  if (worktree.isMain) throw new TaskCreateError("tasks cannot be created on the main worktree; use a feature worktree", 400);
  if (worktree.presence !== "active") throw new TaskCreateError(`worktree ${worktree.name} is ${worktree.presence}`, 409);
  return worktree;
}

export async function createTaskWithSession(
  request: CreateTaskRequest,
  emit: Emit
): Promise<CreatedTask> {
  const { project, target, creator } = await prepareTaskCreate(request);
  const { runWorktreeCreate, rollbackWorktreeCreate } = await import("../routes/worktrees.js");
  let worktree: Worktree;
  // Set only for a worktree this request created, which a failure rolls back.
  let rollback: (() => Promise<void>) | null = null;
  if (target.kind === "existing") {
    worktree = target.worktree;
  } else {
    const created = await runWorktreeCreate(project, target.plan, emit);
    if (!("worktree" in created)) {
      throw new TaskCreateError(`git worktree add failed (exit ${created.exitCode})`, 500);
    }
    worktree = created.worktree;
    rollback = () => rollbackWorktreeCreate(project, created.worktree, created.createdBranch);
  }
  const task = await createTask({
    id: randomUUID(),
    projectId: project.id,
    worktreeId: worktree.id,
    title: request.title,
    description: request.description,
    ...creator,
  });
  try {
    const started = await startSessionInProcess({
      projectId: project.id,
      worktreeId: worktree.id,
      prompt: buildTaskPrompt(task),
      provider: request.provider,
      model: request.model,
      title: task.title,
      // Keeps `sessions children` working for the coordinator pattern.
      parentId:
        creator.createdBy.kind === "coordinator" || creator.createdBy.kind === "task"
          ? creator.createdBy.sessionId
          : undefined,
      taskId: task.id,
    });
    // The session pipeline attaches the session on its first persist; this
    // covers a failed attach so the task never ends up without its primary.
    const attached = await attachSession(task.id, started.sessionId);
    return { task: attached, sessionId: started.sessionId, url: started.url };
  } catch (error) {
    await deleteTask(task.id);
    await rollback?.().catch((rollbackError: unknown) => {
      console.error(`[tasks] Failed to roll back worktree ${worktree.name}:`, rollbackError);
    });
    const message = error instanceof Error ? error.message : String(error);
    throw new TaskCreateError(`Failed to start the task's session: ${message}`, 500);
  }
}

/** The first message of a task's primary session. */
export function buildTaskPrompt(task: Pick<Task, "title" | "description">): string {
  return `# ${task.title}\n\n${task.description.trim()}`;
}

/** Turn a title into a valid worktree name: lowercase, dashes, bounded length. */
export function slugifyWorktreeName(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, WORKTREE_NAME_MAX_LENGTH - 4)
    .replace(/-+$/g, "");
  return slug && slug !== "main" ? slug : "task";
}

/* The first free `<slug>`, `<slug>-2`, … name for this project. */
async function planFromTitle(
  project: Project,
  title: string,
  planWorktree: typeof planWorktreeCreate
) {
  const base = slugifyWorktreeName(title);
  for (let attempt = 1; attempt <= 50; attempt += 1) {
    const name = attempt === 1 ? base : `${base}-${attempt}`;
    const plan = await planWorktree(project, { name });
    if (!("error" in plan) || plan.status !== 409) return plan;
  }
  return { status: 409, error: `no free worktree name for "${base}"; pass --name` };
}

async function resolveCreator(
  request: CreateTaskRequest
): Promise<{ createdBy: TaskCreator; parentTaskId?: string }> {
  // `CONTROLLER_TASK_ID` is set on every turn of a task session, including
  // the first one, where the session id is not known yet.
  if (request.callerTaskId) {
    const callerTask = await readTask(request.callerTaskId);
    if (!callerTask) throw new TaskCreateError(`Calling task not found: ${request.callerTaskId}`, 404);
    const sessionId = request.callerSessionId ?? callerTask.primarySessionId;
    if (sessionId) {
      return {
        createdBy: { kind: "task", taskId: callerTask.id, sessionId },
        parentTaskId: callerTask.id,
      };
    }
  }
  return deriveTaskCreator(request.callerSessionId);
}
