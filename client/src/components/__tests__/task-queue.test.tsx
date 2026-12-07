import test from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { TaskQueue } from "../task-queue.tsx";
import type { TaskStatus, TaskView } from "../../../../shared/tasks.ts";

function task(id: string, status: TaskStatus, overrides: Partial<TaskView> = {}): TaskView {
  return {
    id,
    projectId: "p",
    worktreeId: `wt-${id}`,
    primarySessionId: `s-${id}`,
    sessionIds: [`s-${id}`],
    title: `Task ${id}`,
    description: "",
    createdBy: { kind: "user" },
    createdAt: "2026-12-01T00:00:00.000Z",
    status,
    unseen: false,
    latestActivityAt: "2026-12-01T00:00:00.000Z",
    projectName: "demo",
    worktreeName: `wt-${id}`,
    worktreePresence: "active",
    sessions: [],
    childTaskIds: [],
    ...overrides,
  };
}

function render(tasks: TaskView[], activeSessionId?: string) {
  return renderToStaticMarkup(
    <TaskQueue
      tasks={tasks}
      activeSessionId={activeSessionId}
      boardOpen={false}
      onOpenBoard={() => {}}
      onOpenTask={() => {}}
      onMarkDone={() => {}}
      onOpenPullRequest={() => {}}
    />,
  );
}

test("queue renders Needs attention, In Review, then Running, with project / worktree rows", () => {
  const html = render([
    task("run", "running"),
    task("review", "in_review", { unseen: true }),
    task("attention", "needs_attention"),
  ]);
  const order = ["Needs attention", "In Review", "Running"].map((title) => html.indexOf(`task-queue-section-${title}`));
  assert.ok(order.every((index) => index > 0), "every section renders");
  assert.deepEqual([...order].sort((a, b) => a - b), order, "sections keep the design order");
  assert.match(html, /demo \/ wt-review/);
  assert.match(html, /aria-label="Unseen activity"/);
  assert.match(html, /aria-label="Running"/);
  assert.match(html, /aria-label="Needs attention"/);
  assert.match(html, /Task Board/);
});

test("Done tasks never appear and empty sections are hidden", () => {
  const html = render([task("done", "done")]);
  assert.doesNotMatch(html, /Task done/);
  assert.doesNotMatch(html, /task-queue-section-/);
  assert.match(html, /No active tasks/);
});

test("the row of the open session's task is highlighted", () => {
  const html = render([task("a", "in_review"), task("b", "in_review")], "s-b");
  const rowB = html.slice(html.indexOf("Task b") - 900, html.indexOf("Task b"));
  assert.match(rowB, /bg-sidebar-accent text-sidebar-foreground/);
});

test("project queue excludes other projects and Done tasks", () => {
  const html = renderToStaticMarkup(<TaskQueue tasks={[task("mine", "running"), task("other", "needs_attention", { projectId: "other" }), task("done", "done")]} projectId="p" boardOpen={false} onOpenBoard={() => {}} onOpenTask={() => {}} onMarkDone={() => {}} onOpenPullRequest={() => {}} />);
  assert.match(html, /Task mine/);
  assert.doesNotMatch(html, /Task other|Task done/);
});

test("compact project queue keeps task rows and grouping without the Task Board action", () => {
  const html = renderToStaticMarkup(<TaskQueue compact showBoard={false} tasks={[task("mine", "needs_attention"), task("other", "running", { projectId: "other" })]} projectId="p" boardOpen={false} onOpenBoard={() => {}} onOpenTask={() => {}} onMarkDone={() => {}} onOpenPullRequest={() => {}} />);
  assert.match(html, /Task mine/);
  assert.match(html, /Needs attention/);
  assert.doesNotMatch(html, /Task Board|Task other/);
});
