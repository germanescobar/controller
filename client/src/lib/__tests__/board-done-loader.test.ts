import test from "node:test";
import assert from "node:assert/strict";
import { createBoardDoneLoader, type BoardDoneHistory } from "../board-done-loader.ts";
import type { TaskView } from "../../../../shared/tasks.ts";

function deferredHistory() {
  let resolve!: (tasks: TaskView[]) => void;
  const promise = new Promise<TaskView[]>((done) => { resolve = done; });
  return { promise, resolve };
}

test("polls during slow history loading accept the response and coalesce a follow-up", async () => {
  const requests = [deferredHistory(), deferredHistory()];
  let calls = 0;
  const loaded: BoardDoneHistory[] = [];
  const errors: unknown[] = [];
  const loader = createBoardDoneLoader(
    () => requests[calls++].promise, () => new Map(),
    (history) => loaded.push(history), (error) => errors.push(error), () => {},
  );
  const first = loader.refresh();
  await loader.refresh();
  await loader.refresh();
  assert.equal(calls, 1);
  requests[0].resolve([]);
  await first;
  assert.equal(loaded.length, 1);
  assert.equal(calls, 2);
  requests[1].resolve([]);
  await requests[1].promise;
  assert.equal(loaded.length, 2);
  assert.deepEqual(errors, []);
  loader.dispose();
});

test("unmount ignores a pending result", async () => {
  const request = deferredHistory();
  let notifications = 0;
  const notify = () => { notifications++; };
  const loader = createBoardDoneLoader(() => request.promise, () => new Map(), notify, notify, notify);
  const loading = loader.refresh();
  loader.dispose();
  request.resolve([]);
  await loading;
  assert.equal(notifications, 0);
});

test("a failed history request can be retried", async () => {
  let calls = 0;
  let errors = 0;
  let loaded = 0;
  const loader = createBoardDoneLoader(async () => {
    if (++calls === 1) throw new Error("Unavailable");
    return [];
  }, () => new Map(), () => { loaded++; }, () => { errors++; }, () => {});
  await loader.refresh();
  await loader.refresh();
  assert.equal(errors, 1);
  assert.equal(loaded, 1);
  loader.dispose();
});
