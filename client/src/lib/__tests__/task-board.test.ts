import test from "node:test";
import assert from "node:assert/strict";
import { mergeBoardDone, boardDropAction, buildBoardColumns, formatRelativeTime } from "../task-board.ts";
import type { TaskStatus, TaskView } from "../../../../shared/tasks.ts";

function task(id: string, status: TaskStatus, overrides: Partial<TaskView> = {}): TaskView {
  return {
    id, projectId: "p", worktreeId: `wt-${id}`, sessionIds: [], title: id, description: "",
    createdBy: { kind: "user" }, createdAt: "2026-12-01T00:00:00.000Z", status, unseen: false,
    latestActivityAt: "2026-12-01T00:00:00.000Z", projectName: "demo", worktreeName: id,
    worktreePresence: "active", sessions: [], childTaskIds: [], ...overrides,
  };
}

test("columns follow the queue order and Done is newest first", () => {
  const columns = buildBoardColumns(
    [
      task("na", "needs_attention"),
      task("run", "running"),
      task("seen", "in_review", { lastSeenAt: "2026-12-02T00:00:00.000Z" }),
      task("unseen", "in_review", { unseen: true }),
    ],
    [
      task("old-done", "done", { doneAt: "2026-11-01T00:00:00.000Z" }),
      task("new-done", "done", { doneAt: "2026-12-03T00:00:00.000Z" }),
    ],
  );
  assert.deepEqual(columns.needs_attention.map((t) => t.id), ["na"]);
  assert.deepEqual(columns.running.map((t) => t.id), ["run"]);
  assert.deepEqual(columns.in_review.map((t) => t.id), ["unseen", "seen"]);
  assert.deepEqual(columns.done.map((t) => t.id), ["new-done", "old-done"]);
});

test("only Done accepts active cards, and Done cards can only be dragged out to reopen", () => {
  assert.equal(boardDropAction({ status: "in_review" }, "done"), "done");
  assert.equal(boardDropAction({ status: "running" }, "done"), "done");
  assert.equal(boardDropAction({ status: "in_review" }, "running"), null);
  assert.equal(boardDropAction({ status: "needs_attention" }, "in_review"), null);
  assert.equal(boardDropAction({ status: "done" }, "in_review"), "reopen");
  assert.equal(boardDropAction({ status: "done" }, "done"), null);
});

test("relative time is compact", () => {
  const now = Date.parse("2026-12-04T12:00:00.000Z");
  assert.equal(formatRelativeTime("2026-12-04T11:59:30.000Z", now), "now");
  assert.equal(formatRelativeTime("2026-12-04T11:55:00.000Z", now), "5m");
  assert.equal(formatRelativeTime("2026-12-04T09:00:00.000Z", now), "3h");
  assert.equal(formatRelativeTime("2026-12-02T12:00:00.000Z", now), "2d");
});

test("board navigation: arrows and h/j/k/l move between cards and skip empty columns", async () => {
  const { boardKeyDirection, moveBoardSelection, selectedBoardTask } = await import("../task-board.ts");
  const columns = buildBoardColumns(
    [
      task("run1", "running", { latestActivityAt: "2026-12-01T00:00:00.000Z" }),
      task("run2", "running", { latestActivityAt: "2026-12-02T00:00:00.000Z" }),
      task("review", "in_review"),
    ],
    [],
  );
  assert.equal(boardKeyDirection("j"), "down");
  assert.equal(boardKeyDirection("ArrowLeft"), "left");
  assert.equal(boardKeyDirection("x"), null);

  let selection = moveBoardSelection(columns, null, "down");
  assert.deepEqual(selection, { column: "running", index: 0 }, "Running is the first column");
  selection = moveBoardSelection(columns, selection, "down");
  assert.equal(selectedBoardTask(columns, selection)?.id, "run2");
  selection = moveBoardSelection(columns, selection, "down");
  assert.equal(selectedBoardTask(columns, selection)?.id, "run2", "clamped at the bottom");
  selection = moveBoardSelection(columns, selection, "right");
  assert.deepEqual(selection, { column: "in_review", index: 0 }, "skips the empty Needs attention column");
  selection = moveBoardSelection(columns, selection, "right");
  assert.deepEqual(selection, { column: "in_review", index: 0 }, "stays when nothing is to the right");
  selection = moveBoardSelection(columns, selection, "left");
  assert.deepEqual(selection, { column: "running", index: 0 });
});

test("local completions replace history without duplicates and reopened tasks disappear", () => {
  const old = task("done", "done");
  const updated = { ...old, title: "Updated" };
  assert.deepEqual(mergeBoardDone([], [old], new Map([[old.id, updated]])), [updated]);
  assert.deepEqual(mergeBoardDone([task("done", "running")], [old], new Map()), []);
});

test("acknowledged completions yield to updated or absent server history", () => {
  const local = task("done", "done", { doneAt: "2026-12-01T00:00:00Z" });
  const recent = new Map([[local.id, local]]);
  const server = { ...local, title: "Updated elsewhere", doneAt: "2026-12-05T00:00:00Z" };
  assert.deepEqual(mergeBoardDone([], [server], recent, recent), [server]);
  assert.deepEqual(mergeBoardDone([], [], recent, recent), []);
  const completedAgain = { ...server, title: "Completed again locally" };
  assert.deepEqual(mergeBoardDone([], [server], new Map([[local.id, completedAgain]]), recent), [completedAgain]);
});
