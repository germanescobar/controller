import test from "node:test";
import assert from "node:assert/strict";
import {
  buildTaskQueue,
  deriveSessionState,
  deriveTaskStatus,
  isTaskUnseen,
  latestTaskActivity,
  pickNextTask,
  sortTaskQueue,
  taskPrSuggestion,
  type SessionActivitySignals,
  type TaskStatus,
} from "./tasks.ts";

function signals(overrides: Partial<SessionActivitySignals> = {}): SessionActivitySignals {
  return {
    sessionId: "s1",
    lastActiveAt: "2026-12-01T00:00:00.000Z",
    awaitingInput: false,
    errored: false,
    active: false,
    queued: false,
    followUpPending: false,
    ...overrides,
  };
}

test("Done wins over every live signal", () => {
  const status = deriveTaskStatus(
    { doneAt: "2026-12-02T00:00:00.000Z" },
    [signals({ awaitingInput: true, active: true })],
  );
  assert.equal(status, "done");
});

test("any session waiting on the user makes the task need attention", () => {
  assert.equal(
    deriveTaskStatus({}, [signals({ active: true }), signals({ sessionId: "s2", awaitingInput: true })]),
    "needs_attention",
  );
});

test("an errored last turn needs attention even while another session runs", () => {
  assert.equal(
    deriveTaskStatus({}, [signals({ errored: true }), signals({ sessionId: "s2", active: true })]),
    "needs_attention",
  );
});

test("working, queued, or pending follow-ups count as Running", () => {
  for (const flag of ["active", "queued", "followUpPending"] as const) {
    assert.equal(deriveTaskStatus({}, [signals({ [flag]: true })]), "running", flag);
  }
});

test("a finished task with no pending work is In Review", () => {
  assert.equal(deriveTaskStatus({}, [signals()]), "in_review");
  assert.equal(deriveTaskStatus({}, []), "in_review");
});

test("session state mirrors the task rules for one session", () => {
  assert.equal(deriveSessionState(signals({ errored: true })), "needs_attention");
  assert.equal(deriveSessionState(signals({ queued: true })), "running");
  assert.equal(deriveSessionState(signals()), "idle");
});

test("latest activity is the newest session activity, or createdAt", () => {
  const task = { createdAt: "2026-11-01T00:00:00.000Z" };
  assert.equal(latestTaskActivity(task, []), task.createdAt);
  assert.equal(
    latestTaskActivity(task, [
      { lastActiveAt: "2026-12-01T00:00:00.000Z" },
      { lastActiveAt: "2026-12-03T00:00:00.000Z" },
    ]),
    "2026-12-03T00:00:00.000Z",
  );
});

test("unseen until marked seen, and again after newer activity", () => {
  assert.equal(isTaskUnseen({}, "2026-12-01T00:00:00.000Z"), true);
  assert.equal(
    isTaskUnseen({ lastSeenAt: "2026-12-02T00:00:00.000Z" }, "2026-12-01T00:00:00.000Z"),
    false,
  );
  assert.equal(
    isTaskUnseen({ lastSeenAt: "2026-12-02T00:00:00.000Z" }, "2026-12-03T00:00:00.000Z"),
    true,
  );
});

function queueTask(
  id: string,
  status: TaskStatus,
  latestActivityAt: string,
  extra: { unseen?: boolean; lastSeenAt?: string } = {},
) {
  return { id, status, latestActivityAt, unseen: extra.unseen ?? false, lastSeenAt: extra.lastSeenAt };
}

test("queue orders Needs attention oldest first, In Review unseen newest then seen oldest-seen, then Running", () => {
  const tasks = [
    queueTask("run-new", "running", "2026-12-05T00:00:00.000Z"),
    queueTask("seen-recent", "in_review", "2026-12-01T00:00:00.000Z", { lastSeenAt: "2026-12-04T00:00:00.000Z" }),
    queueTask("na-new", "needs_attention", "2026-12-03T00:00:00.000Z"),
    queueTask("unseen-old", "in_review", "2026-12-01T00:00:00.000Z", { unseen: true }),
    queueTask("done", "done", "2026-12-06T00:00:00.000Z"),
    queueTask("seen-old", "in_review", "2026-12-01T00:00:00.000Z", { lastSeenAt: "2026-12-02T00:00:00.000Z" }),
    queueTask("unseen-new", "in_review", "2026-12-04T00:00:00.000Z", { unseen: true }),
    queueTask("na-old", "needs_attention", "2026-12-01T00:00:00.000Z"),
    queueTask("run-old", "running", "2026-12-02T00:00:00.000Z"),
  ];
  const sections = buildTaskQueue(tasks);
  assert.deepEqual(sections.needsAttention.map((t) => t.id), ["na-old", "na-new"]);
  assert.deepEqual(sections.inReview.map((t) => t.id), ["unseen-new", "unseen-old", "seen-old", "seen-recent"]);
  assert.deepEqual(sections.running.map((t) => t.id), ["run-old", "run-new"]);
  assert.deepEqual(sortTaskQueue(tasks).map((t) => t.id), [
    "na-old", "na-new", "unseen-new", "unseen-old", "seen-old", "seen-recent", "run-old", "run-new",
  ]);
});

test("Next skips Running tasks and the current task", () => {
  const tasks = [
    queueTask("run", "running", "2026-12-01T00:00:00.000Z"),
    queueTask("current", "needs_attention", "2026-12-01T00:00:00.000Z"),
    queueTask("review", "in_review", "2026-12-02T00:00:00.000Z", { unseen: true }),
  ];
  assert.equal(pickNextTask(tasks, "current")?.id, "review");
  assert.equal(pickNextTask(tasks, "review")?.id, "current");
  assert.equal(pickNextTask([queueTask("run", "running", "2026-12-01T00:00:00.000Z")], undefined), null);
});

test("PR suggestion only for merged or closed PRs on open tasks", () => {
  const pr = (state: "OPEN" | "CLOSED" | "MERGED") => ({ number: 1, state, url: "https://x/pull/1" });
  assert.equal(taskPrSuggestion({}, pr("MERGED")), "merged");
  assert.equal(taskPrSuggestion({}, pr("CLOSED")), "closed");
  assert.equal(taskPrSuggestion({}, pr("OPEN")), undefined);
  assert.equal(taskPrSuggestion({ doneAt: "2026-12-01T00:00:00.000Z" }, pr("MERGED")), undefined);
  assert.equal(taskPrSuggestion({}, undefined), undefined);
});
