import test from "node:test";
import assert from "node:assert/strict";
import { buildPaletteItems, rankPaletteItems } from "../command-palette.ts";
import type { TaskView } from "../../../../shared/tasks.ts";

const task = (id: string, title: string, worktreeName: string) =>
  ({
    id, title, worktreeName, projectName: "controller", status: "in_review",
  }) as TaskView;

test("palette lists Task Board, coordinators then tasks, and ranks title hits first", () => {
  const items = buildPaletteItems(
    [{ id: "p1", name: "controller" }, { id: "p2", name: "docs" }],
    [task("t1", "Fix login bug", "fix-login"), task("t2", "Board keyboard nav", "board-keys")],
  );
  assert.deepEqual(items.map((item) => item.label), [
    "Task Board", "controller coordinator", "docs coordinator", "Fix login bug", "Board keyboard nav",
  ]);
  assert.deepEqual(rankPaletteItems(items, "login").map((item) => item.id), ["task:t1"]);
  assert.equal(rankPaletteItems(items, "docs")[0].id, "coordinator:p2");
  assert.equal(rankPaletteItems(items, "board-keys")[0].id, "task:t2", "worktree name matches via detail");
  assert.equal(rankPaletteItems(items, "").length, 5);
  assert.deepEqual(rankPaletteItems(items, "zzzz"), []);
});

test("global board is the default destination even without projects or tasks", () => {
  const items = buildPaletteItems([], []);
  for (const query of ["", "  ", "Task Board", "board"]) {
    assert.deepEqual(rankPaletteItems(items, query).map(item => item.id), ["board"]);
  }
});
