import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { planBackfillTask, runTasksBackfill } from "../task-backfill.js";
import { createTask, listTasks } from "../tasks.js";
import { tasksBackfillMarkerFile } from "../paths.js";
import { plantRadarSidecar, plantSession, withTaskFixture } from "./task-fixtures.js";

const NOW = "2026-12-04T12:00:00.000Z";
const quiet = { log: () => {} };

const WORKTREES = [
  { id: "wt-main", name: "main", isMain: true },
  { id: "wt-radar", name: "on-radar", isMain: false },
  { id: "wt-old", name: "old-work", isMain: false },
  { id: "wt-removed", name: "removed-work", isMain: false, presence: "removed" as const },
  { id: "wt-empty", name: "no-sessions", isMain: false },
];

test("planBackfillTask: earliest session is primary, title falls back to the worktree name", () => {
  const input = planBackfillTask({
    projectId: "p",
    worktree: { id: "wt", name: "fallback-name", presence: "active" },
    sessions: [
      { id: "later", createdAt: "2026-12-02T00:00:00.000Z" },
      { id: "first", createdAt: "2026-12-01T00:00:00.000Z" },
    ],
    focusById: new Map(),
    mainSessionIds: new Set(),
    firstMessage: "hello",
    now: NOW,
  });
  assert.equal(input.primarySessionId, "first");
  assert.deepEqual(input.sessionIds, ["first", "later"]);
  assert.equal(input.title, "fallback-name");
  assert.equal(input.description, "hello");
  assert.equal(input.createdAt, "2026-12-01T00:00:00.000Z");
  assert.equal(input.doneAt, NOW, "not on radar → Done");
});

test("planBackfillTask: a session on radar keeps the task active and unseen", () => {
  const input = planBackfillTask({
    projectId: "p",
    worktree: { id: "wt", name: "w", presence: "active" },
    sessions: [
      { id: "a", title: "Primary title", createdAt: "2026-12-01T00:00:00.000Z" },
      { id: "b", createdAt: "2026-12-02T00:00:00.000Z" },
    ],
    focusById: new Map([
      ["a", { focusDoneAt: "2026-12-01T00:00:00.000Z" }],
      ["b", { focusPinnedAt: "2026-12-02T00:00:00.000Z" }],
    ]),
    mainSessionIds: new Set(),
    firstMessage: null,
    now: NOW,
  });
  assert.equal(input.title, "Primary title");
  assert.equal(input.doneAt, undefined);
  assert.equal(input.lastSeenAt, undefined);
});

test("planBackfillTask: a primary spawned from a main-worktree session was created by the coordinator", () => {
  const input = planBackfillTask({
    projectId: "p",
    worktree: { id: "wt", name: "w", presence: "removed" },
    sessions: [{ id: "a", createdAt: "2026-12-01T00:00:00.000Z", parentId: "main-session" }],
    focusById: new Map([["a", { focusPinnedAt: "2026-12-01T00:00:00.000Z" }]]),
    mainSessionIds: new Set(["main-session"]),
    firstMessage: null,
    now: NOW,
  });
  assert.deepEqual(input.createdBy, { kind: "coordinator", sessionId: "main-session" });
  assert.equal(input.doneAt, NOW, "removed worktrees are Done even when on radar");
});

test("backfill turns feature worktrees into tasks once and removes the radar sidecars", async () => {
  await withTaskFixture(WORKTREES, async (fixture) => {
    plantSession(fixture, "wt-main", { id: "coord", createdAt: "2026-11-01T00:00:00.000Z" });
    plantSession(fixture, "wt-radar", {
      id: "r1",
      title: "Radar task",
      createdAt: "2026-12-01T00:00:00.000Z",
      parentId: "coord",
      firstMessage: "Do the radar thing",
    });
    plantSession(fixture, "wt-radar", { id: "r2", createdAt: "2026-12-02T00:00:00.000Z" });
    plantSession(fixture, "wt-old", { id: "o1", createdAt: "2026-10-01T00:00:00.000Z" });
    plantSession(fixture, "wt-old", { id: "o-archived", createdAt: "2026-09-01T00:00:00.000Z", status: "archived" });
    plantSession(fixture, "wt-removed", { id: "x1", createdAt: "2026-10-01T00:00:00.000Z" });
    plantRadarSidecar(fixture, "r2", { focusPinnedAt: "2026-12-02T00:00:00.000Z" });
    plantRadarSidecar(fixture, "x1", { focusPinnedAt: "2026-12-02T00:00:00.000Z" });

    const report = await runTasksBackfill({ now: NOW, persistMarker: true, ...quiet });
    assert.deepEqual(
      { created: report?.created, active: report?.active, done: report?.done },
      { created: 3, active: 1, done: 2 }
    );
    const byWorktree = new Map((await listTasks()).map((task) => [task.worktreeId, task]));
    const radar = byWorktree.get("wt-radar");
    assert.equal(radar?.title, "Radar task");
    assert.equal(radar?.description, "Do the radar thing");
    assert.deepEqual(radar?.sessionIds, ["r1", "r2"]);
    assert.deepEqual(radar?.createdBy, { kind: "coordinator", sessionId: "coord" });
    assert.equal(radar?.doneAt, undefined);
    assert.deepEqual(byWorktree.get("wt-old")?.sessionIds, ["o1"], "archived sessions are not attached");
    assert.equal(byWorktree.get("wt-old")?.doneAt, NOW);
    assert.equal(byWorktree.get("wt-removed")?.doneAt, NOW);
    assert.equal(byWorktree.has("wt-empty"), false);
    assert.equal(byWorktree.has("wt-main"), false);
    assert.ok(existsSync(tasksBackfillMarkerFile()));
    assert.equal(existsSync(path.join(fixture.home, "focus")), false);

    assert.equal(await runTasksBackfill({ now: NOW, persistMarker: true, ...quiet }), null, "marker stops a rerun");
    assert.equal((await listTasks()).length, 3);
  });
});

test("dev instances skip worktrees that already have a task and keep the radar sidecars", async () => {
  await withTaskFixture(WORKTREES, async (fixture) => {
    plantSession(fixture, "wt-radar", { id: "r1", createdAt: "2026-12-01T00:00:00.000Z" });
    plantSession(fixture, "wt-old", { id: "o1", createdAt: "2026-10-01T00:00:00.000Z" });
    plantRadarSidecar(fixture, "r1", { focusPinnedAt: "2026-12-02T00:00:00.000Z" });
    await createTask({
      projectId: fixture.projectId,
      worktreeId: "wt-radar",
      title: "Existing",
      description: "",
      createdBy: { kind: "user" },
      primarySessionId: "r1",
    });

    const report = await runTasksBackfill({ now: NOW, persistMarker: false, ...quiet });
    assert.equal(report?.created, 1);
    assert.equal(report?.skippedExisting, 1);
    assert.equal(existsSync(tasksBackfillMarkerFile()), false);
    assert.ok(existsSync(path.join(fixture.home, "focus")));
    const again = await runTasksBackfill({ now: NOW, persistMarker: false, ...quiet });
    assert.equal(again?.created, 0, "per-worktree check keeps reruns idempotent");
  });
});
