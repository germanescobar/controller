import { dispatchTaskVerification, reportVerification, retryVerification, verificationActions } from "../lib/task-verification.js";
import { Router, type Response } from "express";
import {
  appendTaskComment,
  resolveTaskCommentLaunch,
  readTaskComments,
  attachSession,
  findTaskBySessionId,
  importTaskSeenAt,
  listTasks,
  markTaskDone,
  markTaskSeen,
  readTask,
  reopenTask,
  TaskNotFoundError,
  TaskValidationError,
  updateTaskFields,
  type TaskPatch,
} from "../lib/tasks.js";
import { buildTaskView, buildTaskViews, loadTaskViewContext } from "../lib/task-views.js";
import { createTaskWithSession, prepareTaskCreate, TaskCreateError } from "../lib/task-create.js";
import { worktreeRemovalOffer } from "../lib/task-worktree.js";
import { getWorktree } from "../lib/worktrees.js";
import { createUnstartedSession } from "../lib/sessions.js";
import { emitSessionAdded } from "../lib/events.js";
import { ensureCoordinator, replaceCoordinator, CoordinatorSwitchError, ProjectNotFoundError } from "../lib/coordinators.js";
import { ensureTasksBackfilled } from "../lib/task-backfill.js";
import { rejectUnsafeIdParam } from "./safe-id-param.js";
import { isTaskStatus, type Task, type TaskView } from "../../shared/tasks.js";

/*
 * Task board API (design §§3, 6, 7). Mounted at `/api`:
 *
 *   GET    /tasks?projectId&status&parentTaskId&done   task views (newest first)
 *   POST   /tasks                                 create (SSE progress stream)
 *   GET    /tasks/by-session/:sessionId           the task a session belongs to
 *   POST   /tasks/import-seen                     one-time radar seen-state import
 *   GET    /tasks/:taskId                         one task view
 *   PATCH  /tasks/:taskId                         edit title / description / prUrl
 *   POST   /tasks/:taskId/done | reopen | seen
 *   GET    /tasks/:taskId/worktree-removal        whether Done may offer removal
 *   POST   /tasks/:taskId/sessions                new empty session on the task
 *   POST   /projects/:projectId/coordinator       ensure the project's coordinator
 */

export const tasksRouter = Router();
rejectUnsafeIdParam(tasksRouter, "taskId", "task");
rejectUnsafeIdParam(tasksRouter, "sessionId", "session");
// Reads wait for the startup backfill so a fresh install never shows a
// half-migrated board.
tasksRouter.use("/tasks", (_req, _res, next) => {
  ensureTasksBackfilled().then(() => next(), next);
});

tasksRouter.get("/tasks", async (req, res) => {
  await respond(res, async () => {
    const projectId = queryString(req.query.projectId);
    const status = queryString(req.query.status);
    const parentTaskId = queryString(req.query.parentTaskId);
    const done = queryString(req.query.done);
    if (status && !isTaskStatus(status)) {
      return { status: 400, body: { error: `Unknown status: ${status}` } };
    }
    if (done && done !== "true" && done !== "false") {
      return { status: 400, body: { error: "done must be true or false" } };
    }
    const all = await listTasks();
    // A task without sessions is still being created; it is only shown once
    // its primary session exists.
    const scoped = all.filter((task) =>
      task.sessionIds.length > 0 &&
      (!projectId || task.projectId === projectId) &&
      (!parentTaskId || task.parentTaskId === parentTaskId) &&
      (!done || Boolean(task.doneAt) === (done === "true"))
    );
    const views = await buildTaskViews(scoped, all);
    return { status: 200, body: status ? views.filter((view) => view.status === status) : views };
  });
});

tasksRouter.post("/tasks", async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const request = {
    projectId: stringField(body.projectId) ?? "",
    title: stringField(body.title) ?? "",
    description: stringField(body.description) ?? "",
    provider: stringField(body.provider),
    model: stringField(body.model),
    worktreeName: stringField(body.worktreeName),
    worktreeId: stringField(body.worktreeId),
    callerSessionId: stringField(body.callerSessionId),
    callerTaskId: stringField(body.callerTaskId),
  };
  // Validation errors are plain JSON; once the stream opens, progress and
  // failures arrive as SSE events (worktree setup can take minutes).
  try {
    await prepareTaskCreate(request);
  } catch (error) {
    sendError(res, error);
    return;
  }
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  let connected = true;
  req.on("close", () => {
    connected = false;
  });
  const emit = (event: Record<string, unknown>) => {
    if (connected) res.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  try {
    const created = await createTaskWithSession(request, emit);
    const all = await listTasks();
    const view = await buildTaskView(created.task, await loadTaskViewContext(all));
    emit({ type: "task_created", task: view, sessionId: created.sessionId, url: created.url });
    emit({ type: "done", exitCode: 0 });
  } catch (error) {
    emit({ type: "error", text: error instanceof Error ? error.message : String(error) });
    emit({ type: "done", exitCode: 1 });
  }
  if (connected) res.end();
});

tasksRouter.get("/tasks/by-session/:sessionId", async (req, res) => {
  await respond(res, async () => {
    const task = await findTaskBySessionId(req.params.sessionId);
    if (!task) return { status: 404, body: { error: `No task for session ${req.params.sessionId}` } };
    return { status: 200, body: await viewOf(task) };
  });
});

/*
 * Radar "handled" timestamps lived in each client's localStorage, so the
 * server backfill could not carry them over. Each client posts its map once;
 * a task takes the newest timestamp among its sessions, and only when it has
 * no `lastSeenAt` yet.
 */
tasksRouter.post("/tasks/import-seen", async (req, res) => {
  await respond(res, async () => {
    const seenAt = (req.body as { seenAt?: unknown })?.seenAt;
    if (!seenAt || typeof seenAt !== "object") {
      return { status: 400, body: { error: "seenAt must be an object of sessionId → ISO timestamp" } };
    }
    const entries = Object.entries(seenAt as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && !Number.isNaN(Date.parse(entry[1]))
    );
    let imported = 0;
    for (const task of await listTasks()) {
      if (task.lastSeenAt) continue;
      const newest = entries
        .filter(([sessionId]) => task.sessionIds.includes(sessionId))
        .map(([, iso]) => iso)
        .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
      if (!newest) continue;
      await importTaskSeenAt(task.id, newest);
      imported += 1;
    }
    return { status: 200, body: { imported } };
  });
});

tasksRouter.get("/tasks/:taskId", async (req, res) => {
  await respond(res, async () => ({ status: 200, body: await viewOf(await requireTask(req.params.taskId)) }));
});

tasksRouter.patch("/tasks/:taskId", async (req, res) => {
  await respond(res, async () => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: TaskPatch = {};
    for (const key of ["title", "description", "prUrl"] as const) {
      if (body[key] === undefined) continue;
      if (typeof body[key] !== "string") return { status: 400, body: { error: `${key} must be a string` } };
      patch[key] = body[key] as string;
    }
    if (Object.keys(patch).length === 0) {
      return { status: 400, body: { error: "Nothing to update: pass title, description, or prUrl" } };
    }
    return { status: 200, body: await viewOf(await updateTaskFields(req.params.taskId, patch)) };
  });
});

tasksRouter.post("/tasks/:taskId/done", async (req, res) => {
  await respond(res, async () => ({ status: 200, body: await viewOf(await markTaskDone(req.params.taskId)) }));
});

tasksRouter.post("/tasks/:taskId/reopen", async (req, res) => {
  await respond(res, async () => ({ status: 200, body: await viewOf(await reopenTask(req.params.taskId)) }));
});

tasksRouter.post("/tasks/:taskId/seen", async (req, res) => {
  await respond(res, async () => ({ status: 200, body: await viewOf(await markTaskSeen(req.params.taskId)) }));
});

tasksRouter.get("/tasks/:taskId/worktree-removal", async (req, res) => {
  await respond(res, async () => {
    const task = await requireTask(req.params.taskId);
    const worktree = await getWorktree(task.projectId, task.worktreeId);
    const { listDirtyFiles } = await import("./worktrees.js");
    const sharedWith = (await listTasks()).filter(
      (other) => other.id !== task.id && other.worktreeId === task.worktreeId && !other.doneAt
    );
    const offer = await worktreeRemovalOffer(worktree ?? undefined, listDirtyFiles, sharedWith);
    return { status: 200, body: offer };
  });
});

/*
 * New session on this task: an empty conversation in the task's worktree,
 * attached to this task up front. With several tasks per worktree, a plain
 * new conversation would join the worktree's newest active task instead.
 */
tasksRouter.post("/tasks/:taskId/sessions", async (req, res) => {
  await respond(res, async () => {
    const task = await requireTask(req.params.taskId);
    const worktree = await getWorktree(task.projectId, task.worktreeId);
    if (!worktree || worktree.presence !== "active") {
      return { status: 409, body: { error: "The task's worktree is not available" } };
    }
    const sessionId = await createUnstartedSession(worktree, `${task.title} (follow-up)`);
    await attachSession(task.id, sessionId);
    emitSessionAdded(task.projectId, worktree.id, sessionId);
    return { status: 201, body: { projectId: task.projectId, worktreeId: worktree.id, sessionId } };
  });
});

tasksRouter.post("/projects/:projectId/coordinator", async (req, res) => {
  await respond(res, async () => {
    const coordinator = await ensureCoordinator(req.params.projectId);
    return { status: coordinator.created ? 201 : 200, body: coordinator };
  });
});

tasksRouter.post("/projects/:projectId/coordinator/switch", async (req, res) => {
  await respond(res, async () => {
    const { previousId, provider, model } = req.body ?? {};
    if (typeof previousId !== "string" || typeof provider !== "string" || !provider || typeof model !== "string") {
      return { status: 400, body: { error: "A provider, model and previous coordinator are required" } };
    }
    const coordinator = await replaceCoordinator(req.params.projectId, previousId, provider, model);
    return { status: coordinator.created ? 201 : 200, body: coordinator };
  });
});

async function requireTask(taskId: string): Promise<Task> {
  const task = await readTask(taskId);
  if (!task) throw new TaskNotFoundError(taskId);
  return task;
}

async function viewOf(task: Task): Promise<TaskView> {
  return buildTaskView(task, await loadTaskViewContext(await listTasks()));
}

/* Run a handler and map known errors to HTTP statuses. */
async function respond(
  res: Response,
  handler: () => Promise<{ status: number; body: unknown }>
): Promise<void> {
  try {
    const { status, body } = await handler();
    res.set("Cache-Control", "no-store");
    res.status(status).json(body);
  } catch (error) {
    sendError(res, error);
  }
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof TaskNotFoundError || error instanceof ProjectNotFoundError) {
    res.status(404).json({ error: error.message });
  } else if (error instanceof CoordinatorSwitchError) {
    res.status(error.status).json({ error: error.message });
  } else if (error instanceof TaskCreateError) {
    res.status(error.status).json({ error: error.message });
  } else if (error instanceof TaskValidationError) {
    res.status(400).json({ error: error.message });
  } else {
    console.error("[tasks] request failed:", error);
    res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
  }
}

function queryString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

tasksRouter.get("/tasks/:taskId/comments", async (req, res) => {
  await respond(res, async () => ({ status: 200, body: await readTaskComments(req.params.taskId) }));
});
tasksRouter.post("/tasks/:taskId/comments", async (req, res) => {
  await respond(res, async () => {
    const { body, sessionId, launchToken, authorKind } = req.body ?? {};
    if (typeof body !== "string" ||
        (sessionId !== undefined && (typeof sessionId !== "string" || !sessionId.trim())) ||
        (launchToken !== undefined && (typeof launchToken !== "string" || !launchToken.trim())) ||
        (authorKind !== undefined && authorKind !== "user") ||
        [sessionId, launchToken, authorKind].filter((value) => value !== undefined).length > 1) {
      throw new TaskValidationError("A comment body and at most one author identifier are required");
    }
    const taskId = req.params.taskId;
    const resolvedSessionId = launchToken ? await resolveTaskCommentLaunch(taskId, launchToken) : sessionId;
    const author = resolvedSessionId ? { sessionId: resolvedSessionId } :
      authorKind === "user" ? { authorKind: "user" as const } : {};
    return { status: 201, body: await appendTaskComment(taskId, body, author) };
  });
});

tasksRouter.post("/tasks/:taskId/verification", async (req, res) => {
  await respond(res, async () => {
    const { action, text, sessionId, attempt, callerTaskId, followUp } = req.body ?? {};
    if (!verificationActions.includes(action) || typeof text !== "string" || !text.trim() ||
        text.length > 20_000 || (sessionId !== undefined && typeof sessionId !== "string")) {
      throw new TaskValidationError("A verification action and its evidence are required");
    }
    if (followUp !== undefined && (action !== "approve" || typeof followUp !== "string" ||
        !followUp.trim() || followUp.length > 800)) {
      throw new TaskValidationError("Only approval accepts a follow-up of 1 to 800 characters");
    }
    // A primary agent on its very first turn has a task ID but its
    // provider-generated session ID was assigned after process launch.
    const caller = sessionId ?? (action === "ready" && callerTaskId === req.params.taskId
      ? (await readTask(req.params.taskId))?.primarySessionId : undefined);
    const task = await reportVerification(req.params.taskId, action, text.trim(), caller, attempt, followUp?.trim());
    void dispatchTaskVerification(task.id);
    return { status: 200, body: task.verification };
  });
});

tasksRouter.post("/tasks/:taskId/verification/retry", async (req, res) => {
  await respond(res, async () => {
    const { failureId } = req.body ?? {};
    if (typeof failureId !== "string" || !failureId) throw new TaskValidationError("A failure ID is required");
    const task = await requireTask(req.params.taskId);
    await retryVerification(task, failureId);
    return { status: 200, body: await viewOf(task) };
  });
});
