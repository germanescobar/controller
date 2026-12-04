import test from "node:test";
import assert from "node:assert/strict";
import { taskPullRequest } from "../task-views.js";
import { worktreeRemovalOffer } from "../task-worktree.js";
import { prepareTaskCreate, TaskCreateError } from "../task-create.js";
import { withTaskFixture } from "./task-fixtures.js";
import type { Task } from "../../../shared/tasks.js";

/* Rules that keep shared worktrees sane: PR ownership, removal, and reuse. */

function task(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id, projectId: "p", worktreeId: "wt", sessionIds: [], title: id, description: "",
    createdBy: { kind: "user" }, createdAt: "2026-12-01T00:00:00.000Z", ...overrides,
  };
}

const pr = { number: 7, state: "MERGED" as const, url: "https://github.com/o/r/pull/7" };

test("the worktree's PR belongs to its newest task unless a task names its own PR", () => {
  const old = task("old");
  const newer = task("newer", { createdAt: "2026-12-02T00:00:00.000Z" });
  const scheduled = task("run", { createdAt: "2026-12-03T00:00:00.000Z", createdBy: { kind: "schedule", scheduleId: "s" } });
  const all = [old, newer, scheduled];
  assert.equal(taskPullRequest(newer, pr, all), pr);
  assert.equal(taskPullRequest(old, pr, all), undefined);
  assert.equal(taskPullRequest(scheduled, pr, all), undefined, "scheduled runs never claim it implicitly");
  assert.equal(taskPullRequest({ ...old, prUrl: pr.url }, pr, all), pr, "an explicit prUrl wins");
  assert.equal(taskPullRequest({ ...newer, prUrl: "https://github.com/o/r/pull/8" }, pr, all), undefined);
  assert.equal(taskPullRequest(newer, undefined, all), undefined);
});

test("Done does not offer worktree removal while another active task uses it", async () => {
  const worktree = { id: "wt", projectId: "p", name: "w", path: "/tmp/none", isMain: false, createdAt: "", presence: "active" as const };
  const offer = await worktreeRemovalOffer(worktree, async () => [], [task("other", { title: "Phase 2" })]);
  assert.deepEqual(offer, { eligible: false, reason: '"Phase 2" still uses it' });
});

test("tasks create can reuse a feature worktree but never the main one", async () => {
  await withTaskFixture(
    [{ id: "wt-main", name: "main", isMain: true }, { id: "wt-a", name: "feature-a", isMain: false }],
    async (fixture) => {
      const base = { projectId: fixture.projectId, title: "Phase 2", description: "More work" };
      const prepared = await prepareTaskCreate({ ...base, worktreeId: "wt-a" });
      assert.equal(prepared.target.kind, "existing");
      await assert.rejects(prepareTaskCreate({ ...base, worktreeId: "wt-main" }), (error: unknown) =>
        error instanceof TaskCreateError && error.status === 400);
      await assert.rejects(prepareTaskCreate({ ...base, worktreeId: "nope" }), (error: unknown) =>
        error instanceof TaskCreateError && error.status === 404);
      await assert.rejects(prepareTaskCreate({ ...base, worktreeId: "wt-a", worktreeName: "x" }), (error: unknown) =>
        error instanceof TaskCreateError && error.status === 400);
    }
  );
});
