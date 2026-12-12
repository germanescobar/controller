import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import {
  appendTaskComment,
  readTaskComments,
  attachSession,
  attachSessionToWorktreeTask,
  createTask,
  findTaskBySessionId,
  listTasks,
  markTaskDone,
  markTaskSeen,
  readTask,
  reopenTask,
  reserveWorktreeTask,
  TaskValidationError,
  updateTaskFields,
} from "../tasks.js";
import { recordTaskSessionTurn, deriveTaskCreator } from "../task-sessions.js";
import { taskFile } from "../paths.js";
import { plantSession, withTaskFixture } from "./task-fixtures.js";

const WORKTREES = [
  { id: "wt-main", name: "main", isMain: true },
  { id: "wt-a", name: "feature-a", isMain: false },
  { id: "wt-b", name: "feature-b", isMain: false },
];

function newTask(overrides: Partial<Parameters<typeof createTask>[0]> = {}) {
  return createTask({
    projectId: "project-1",
    worktreeId: "wt-a",
    title: "Fix the login bug",
    description: "Steps…",
    createdBy: { kind: "user" },
    ...overrides,
  });
}

test("a task round-trips through its atomic JSON record", async () => {
  await withTaskFixture(WORKTREES, async () => {
    const task = await newTask({ primarySessionId: "s1" });
    assert.deepEqual(await readTask(task.id), task);
    assert.deepEqual(task.sessionIds, ["s1"]);
    assert.ok(JSON.parse(await fs.readFile(taskFile(task.id), "utf-8")).id === task.id);
    assert.deepEqual((await listTasks()).map((t) => t.id), [task.id]);
  });
});

test("the first attached session becomes the primary; later ones are extras", async () => {
  await withTaskFixture(WORKTREES, async () => {
    const task = await newTask();
    await attachSession(task.id, "s1");
    const updated = await attachSession(task.id, "s2");
    assert.equal(updated.primarySessionId, "s1");
    assert.deepEqual(updated.sessionIds, ["s1", "s2"]);
    assert.equal((await findTaskBySessionId("s2"))?.id, task.id);
  });
});

test("Done is stored with a seen stamp; reopen clears only doneAt", async () => {
  await withTaskFixture(WORKTREES, async () => {
    const task = await newTask();
    const done = await markTaskDone(task.id, "2026-12-01T00:00:00.000Z");
    assert.equal(done.doneAt, "2026-12-01T00:00:00.000Z");
    assert.equal(done.lastSeenAt, "2026-12-01T00:00:00.000Z");
    const reopened = await reopenTask(task.id);
    assert.equal(reopened.doneAt, undefined);
    assert.equal(reopened.lastSeenAt, "2026-12-01T00:00:00.000Z");
    assert.equal((await markTaskSeen(task.id, "2026-12-02T00:00:00.000Z")).lastSeenAt, "2026-12-02T00:00:00.000Z");
  });
});

test("field updates validate the title and clear the PR link with an empty string", async () => {
  await withTaskFixture(WORKTREES, async () => {
    const task = await newTask();
    const updated = await updateTaskFields(task.id, { description: "new", prUrl: "https://github.com/o/r/pull/1" });
    assert.equal(updated.description, "new");
    assert.equal(updated.prUrl, "https://github.com/o/r/pull/1");
    assert.equal((await updateTaskFields(task.id, { prUrl: "" })).prUrl, undefined);
    await assert.rejects(updateTaskFields(task.id, { title: "  " }), TaskValidationError);
  });
});

test("one failed launch does not discard a concurrent session's task reservation", async () => {
  await withTaskFixture(WORKTREES, async ({ projectId }) => {
    const reserve = () => reserveWorktreeTask(projectId, "wt-b", async () => ({
      projectId, worktreeId: "wt-b", title: "Shared", description: "First brief", createdBy: { kind: "user" },
    }));
    const [failed, started] = await Promise.all([reserve(), reserve()]);
    assert.equal(failed.task.id, started.task.id);
    failed.release?.();
    assert.deepEqual(await listTasks(), []);
    const task = await attachSession(started.task.id, "started");
    started.release?.();
    assert.equal(task.primarySessionId, "started");
    assert.deepEqual((await listTasks()).map(t => t.id), [started.task.id]);
  });
});

test("concurrent sessions in one worktree share a single task", async () => {
  await withTaskFixture(WORKTREES, async () => {
    const input = async () => ({
      projectId: "project-1",
      worktreeId: "wt-b",
      title: "feature-b",
      description: "",
      createdBy: { kind: "user" as const },
    });
    await Promise.all([
      attachSessionToWorktreeTask("s1", "project-1", "wt-b", input),
      attachSessionToWorktreeTask("s2", "project-1", "wt-b", input),
    ]);
    const tasks = (await listTasks()).filter((task) => task.worktreeId === "wt-b");
    assert.equal(tasks.length, 1);
    assert.deepEqual([...tasks[0].sessionIds].sort(), ["s1", "s2"]);
  });
});

test("a new session in a task-less feature worktree creates a task from its first turn", async () => {
  await withTaskFixture(WORKTREES, async () => {
    const task = await recordTaskSessionTurn({
      projectId: "project-1",
      worktree: { id: "wt-a", name: "feature-a", isMain: false },
      sessionId: "s1",
      isNewSession: true,
      title: "Add dark mode",
      firstMessage: "Please add a dark mode toggle",
    });
    assert.equal(task?.title, "Add dark mode");
    assert.equal(task?.description, "Please add a dark mode toggle");
    assert.equal(task?.primarySessionId, "s1");
    assert.deepEqual(task?.createdBy, { kind: "user" });
  });
});

test("main-worktree sessions never become tasks", async () => {
  await withTaskFixture(WORKTREES, async () => {
    const task = await recordTaskSessionTurn({
      projectId: "project-1",
      worktree: { id: "wt-main", name: "main", isMain: true },
      sessionId: "s1",
      isNewSession: true,
      firstMessage: "plan things",
    });
    assert.equal(task, null);
    assert.equal((await listTasks()).length, 0);
  });
});

test("a turn on a Done task reopens it", async () => {
  await withTaskFixture(WORKTREES, async () => {
    const task = await newTask({ primarySessionId: "s1" });
    await markTaskDone(task.id);
    const after = await recordTaskSessionTurn({
      projectId: "project-1",
      worktree: { id: "wt-a", name: "feature-a", isMain: false },
      sessionId: "s1",
      isNewSession: false,
      firstMessage: "one more thing",
    });
    assert.equal(after?.doneAt, undefined);
  });
});

test("a requested task receives the new session even before it has a primary", async () => {
  await withTaskFixture(WORKTREES, async () => {
    const task = await newTask();
    const after = await recordTaskSessionTurn({
      projectId: "project-1",
      worktree: { id: "wt-a", name: "feature-a", isMain: false },
      sessionId: "s9",
      isNewSession: true,
      requestedTaskId: task.id,
      firstMessage: "# Fix the login bug",
    });
    assert.equal(after?.primarySessionId, "s9");
  });
});

test("creator: task sessions spawn child tasks, main-worktree sessions act as coordinator", async () => {
  await withTaskFixture(WORKTREES, async (fixture) => {
    plantSession(fixture, "wt-main", { id: "coord", createdAt: "2026-12-01T00:00:00.000Z" });
    const parent = await newTask({ primarySessionId: "task-session" });
    assert.deepEqual(await deriveTaskCreator("task-session"), {
      createdBy: { kind: "task", taskId: parent.id, sessionId: "task-session" },
      parentTaskId: parent.id,
    });
    assert.deepEqual(await deriveTaskCreator("coord"), {
      createdBy: { kind: "coordinator", sessionId: "coord" },
    });
    assert.deepEqual(await deriveTaskCreator(undefined), { createdBy: { kind: "user" } });
    assert.deepEqual(await deriveTaskCreator("unknown"), { createdBy: { kind: "user" } });
  });
});

test("a new session after the worktree's task is Done starts a new task instead of reopening it", async () => {
  await withTaskFixture(WORKTREES, async () => {
    const first = await newTask({ primarySessionId: "s1" });
    await markTaskDone(first.id);
    const turn = {
      projectId: "project-1",
      worktree: { id: "wt-a", name: "feature-a", isMain: false },
      isNewSession: true,
      firstMessage: "phase 2",
      title: "Phase 2",
    };
    const second = await recordTaskSessionTurn({ ...turn, sessionId: "s2" });
    assert.notEqual(second?.id, first.id);
    assert.equal(second?.title, "Phase 2");
    assert.ok((await readTask(first.id))?.doneAt, "the Done task stays Done");
    const third = await recordTaskSessionTurn({ ...turn, sessionId: "s3" });
    assert.equal(third?.id, second?.id, "later sessions join the newest active task");
  });
});

test("a new session joins the newest active task when several share a worktree", async () => {
  await withTaskFixture(WORKTREES, async () => {
    await newTask({ primarySessionId: "s1", createdAt: "2026-12-01T00:00:00.000Z" });
    const newer = await newTask({ primarySessionId: "s2", createdAt: "2026-12-02T00:00:00.000Z", title: "Newer" });
    const joined = await recordTaskSessionTurn({
      projectId: "project-1",
      worktree: { id: "wt-a", name: "feature-a", isMain: false },
      sessionId: "s3",
      isNewSession: true,
      firstMessage: "review",
    });
    assert.equal(joined?.id, newer.id);
  });
});

test("comments preserve the brief and concurrent session appends survive disk reads", async () => {
  await withTaskFixture(WORKTREES, async () => {
    const task = await newTask({ sessionIds: ["s1"] });
    assert.deepEqual(await readTaskComments(task.id), []);
    await Promise.all(Array.from({ length: 12 }, (_, i) => appendTaskComment(task.id, `Evidence ${i}`, { sessionId: "s1" })));
    const comments = await readTaskComments(task.id);
    assert.equal(comments.length, 12);
    assert.equal(new Set(comments.map((comment) => comment.id)).size, 12);
    assert.ok(comments.every((comment) => comment.sessionId === "s1"));
    assert.equal((await readTask(task.id))?.description, task.description);
    await assert.rejects(appendTaskComment(task.id, " ", {}), TaskValidationError);
    await assert.rejects(appendTaskComment(task.id, "x".repeat(20001), {}), TaskValidationError);
    await assert.rejects(appendTaskComment(task.id, "text", { sessionId: "foreign" }), TaskValidationError);
  });
});
