import test from "node:test";
import assert from "node:assert/strict";
import { scheduledRunTitle, startScheduledRun } from "../task-schedule.js";
import { attachSession, createTask, listTasks } from "../tasks.js";
import { withTaskFixture } from "./task-fixtures.js";

const WORKTREES = [
  { id: "wt-main", name: "main", isMain: true },
  { id: "wt-a", name: "feature-a", isMain: false },
];

test("a scheduled run on the main worktree gets its own task created by the schedule", async () => {
  await withTaskFixture(WORKTREES, async (fixture) => {
    const starts: Array<{ prompt: string; taskId?: string; title?: string }> = [];
    const startSession = async (params: { prompt: string; taskId?: string; title?: string }) => {
      starts.push(params);
      // The real pipeline attaches the new session to the requested task.
      if (params.taskId) await attachSession(params.taskId, "run-1");
      return { sessionId: "run-1", url: "" };
    };
    const params = { scheduleId: "sch-1", projectId: fixture.projectId, worktreeId: "wt-main", prompt: "Daily sweep\nCheck everything" };
    await startScheduledRun(params, startSession);
    const [task] = await listTasks();
    assert.equal(task.worktreeId, "wt-main");
    assert.equal(task.title, "Daily sweep");
    assert.equal(task.description, "Daily sweep\nCheck everything");
    assert.deepEqual(task.createdBy, { kind: "schedule", scheduleId: "sch-1" });
    assert.equal(task.primarySessionId, "run-1");
    assert.equal(starts[0].taskId, task.id);
    assert.ok(starts[0].prompt.includes(task.id));
    assert.doesNotMatch(starts[0].prompt, /Check everything/);

    await startScheduledRun(params, startSession);
    assert.equal((await listTasks()).length, 2, "every run is its own task");
  });
});

test("a scheduled run on a feature worktree also gets its own task, even next to an active one", async () => {
  await withTaskFixture(WORKTREES, async (fixture) => {
    await createTask({ projectId: fixture.projectId, worktreeId: "wt-a", title: "Feature", description: "", createdBy: { kind: "user" }, primarySessionId: "s0" });
    let taskId: string | undefined;
    await startScheduledRun(
      { scheduleId: "sch-1", projectId: fixture.projectId, worktreeId: "wt-a", prompt: "CI check" },
      async (params) => {
        taskId = params.taskId;
        return { sessionId: "run-1", url: "" };
      },
    );
    const run = (await listTasks()).find((task) => task.id === taskId);
    assert.deepEqual(run?.createdBy, { kind: "schedule", scheduleId: "sch-1" });
    assert.equal(run?.worktreeId, "wt-a");
  });
});

test("a failed scheduled run does not leave an empty task behind", async () => {
  await withTaskFixture(WORKTREES, async (fixture) => {
    await assert.rejects(
      startScheduledRun(
        { scheduleId: "sch-1", projectId: fixture.projectId, worktreeId: "wt-main", prompt: "x" },
        async () => {
          throw new Error("provider down");
        },
      ),
      /provider down/,
    );
    assert.equal((await listTasks()).length, 0);
  });
});

test("scheduled run titles use the prompt's first line, bounded", () => {
  assert.equal(scheduledRunTitle("  \n"), "Scheduled run");
  assert.equal(scheduledRunTitle("a".repeat(100)).length, 80);
});
