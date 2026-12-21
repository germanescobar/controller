import test from "node:test";
import assert from "node:assert/strict";
import {
  applyDiffSourceUpdate,
  changesDiffKey,
  changesDiffStateFor,
  createDiffSourcePoller,
  hasChanges,
  initialChangesDiffState,
  isConfirmedEmpty,
  type ChangesDiffState,
  type DiffSourceUpdate,
} from "./changes-diff.ts";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const parse = (diff: string) => (diff ? diff.split(",") : []);

function harness() {
  const requests: { signal: AbortSignal; response: Deferred<{ diff: string }> }[] = [];
  const updates: DiffSourceUpdate<string>[] = [];
  const poller = createDiffSourcePoller<string>({
    fetchDiff: (signal) => {
      const response = deferred<{ diff: string }>();
      requests.push({ signal, response });
      return response.promise;
    },
    parse,
    onUpdate: (update) => updates.push(update),
  });
  return { poller, requests, updates };
}

const KEY = changesDiffKey("p1", "w1");

function ready(local: string[], branch: string[]): ChangesDiffState<string> {
  let state = initialChangesDiffState<string>(KEY);
  state = applyDiffSourceUpdate(state, KEY, "local", { type: "loaded", files: local });
  state = applyDiffSourceUpdate(state, KEY, "branch", { type: "loaded", files: branch });
  return state;
}

test("a poll tick never overlaps an in-flight request for the same source", async () => {
  const { poller, requests, updates } = harness();
  poller.poll();
  poller.poll();
  poller.poll();
  assert.equal(requests.length, 1);

  requests[0].response.resolve({ diff: "a.ts" });
  await flush();
  assert.deepEqual(updates, [{ type: "loaded", files: ["a.ts"] }]);

  poller.poll();
  assert.equal(requests.length, 2);
  requests[1].response.resolve({ diff: "" });
  await flush();
  assert.deepEqual(updates.at(-1), { type: "loaded", files: [] });
});

test("a stale response from a disposed poller is aborted and ignored when it resolves after the replacement", async () => {
  // Simulates a worktree switch / polling toggle: the old effect's
  // request resolves *after* the new effect's request (reversed order).
  const oldPoller = harness();
  const newPoller = harness();
  oldPoller.poller.poll();
  oldPoller.poller.dispose();
  assert.equal(oldPoller.requests[0].signal.aborted, true);

  newPoller.poller.poll();
  newPoller.requests[0].response.resolve({ diff: "" });
  await flush();
  oldPoller.requests[0].response.resolve({ diff: "stale.ts" });
  await flush();

  assert.deepEqual(oldPoller.updates, []);
  assert.deepEqual(newPoller.updates, [{ type: "loaded", files: [] }]);
  oldPoller.poller.poll();
  assert.equal(oldPoller.requests.length, 1, "disposed pollers stop issuing requests");
});

test("failed and synchronously throwing requests report failure, not an empty diff", async () => {
  const { poller, requests, updates } = harness();
  poller.poll();
  requests[0].response.reject(new Error("500"));
  await flush();
  assert.deepEqual(updates, [{ type: "failed" }]);

  const throwing: DiffSourceUpdate<string>[] = [];
  const syncPoller = createDiffSourcePoller<string>({
    fetchDiff: () => { throw new Error("boom"); },
    parse,
    onUpdate: (update) => throwing.push(update),
  });
  syncPoller.poll();
  await flush();
  assert.deepEqual(throwing, [{ type: "failed" }]);
  syncPoller.poll();
  await flush();
  assert.equal(throwing.length, 2, "a failed request frees the in-flight slot");
});

test("a request aborted by dispose does not report a failure", async () => {
  const { poller, requests, updates } = harness();
  poller.poll();
  poller.dispose();
  requests[0].response.reject(new DOMException("aborted", "AbortError"));
  await flush();
  assert.deepEqual(updates, []);
});

test("Changes is only confirmed empty when both sources loaded empty diffs", () => {
  const initial = initialChangesDiffState<string>(KEY);
  assert.equal(isConfirmedEmpty(initial), false, "both loading");

  const localOnly = applyDiffSourceUpdate(initial, KEY, "local", { type: "loaded", files: [] });
  assert.equal(isConfirmedEmpty(localOnly), false, "branch still loading");

  assert.equal(isConfirmedEmpty(ready([], [])), true);
  assert.equal(isConfirmedEmpty(ready(["a.ts"], [])), false);
});

test("branch-only changes keep Changes open after the local diff becomes empty", () => {
  const state = ready([], ["feature.ts"]);
  assert.equal(hasChanges(state), true);
  assert.equal(isConfirmedEmpty(state), false);

  const localPollAgain = applyDiffSourceUpdate(state, KEY, "local", { type: "loaded", files: [] });
  assert.equal(isConfirmedEmpty(localPollAgain), false);
  assert.deepEqual(localPollAgain.branch.files, ["feature.ts"]);
});

test("an error keeps the last known files and is never treated as empty", () => {
  const emptyThenError = applyDiffSourceUpdate(ready([], []), KEY, "branch", { type: "failed" });
  assert.equal(emptyThenError.branch.status, "error");
  assert.equal(isConfirmedEmpty(emptyThenError), false);

  const localFailsFirst = applyDiffSourceUpdate(
    applyDiffSourceUpdate(initialChangesDiffState<string>(KEY), KEY, "local", { type: "failed" }),
    KEY,
    "branch",
    { type: "loaded", files: [] },
  );
  assert.equal(isConfirmedEmpty(localFailsFirst), false);

  const changedThenError = applyDiffSourceUpdate(ready(["a.ts"], []), KEY, "local", { type: "failed" });
  assert.deepEqual(changedThenError.local.files, ["a.ts"]);
  assert.equal(hasChanges(changedThenError), true);

  const recovered = applyDiffSourceUpdate(emptyThenError, KEY, "branch", { type: "loaded", files: [] });
  assert.equal(isConfirmedEmpty(recovered), true);
});

test("state from a previous worktree is discarded rather than shown or used for closure", () => {
  const other = changesDiffKey("p1", "w2");
  const previous = ready(["old.ts"], []);
  const viewed = changesDiffStateFor(previous, other);
  assert.equal(viewed.key, other);
  assert.equal(hasChanges(viewed), false);
  assert.equal(isConfirmedEmpty(viewed), false);

  const updated = applyDiffSourceUpdate(previous, other, "local", { type: "loaded", files: [] });
  assert.equal(updated.key, other);
  assert.equal(updated.branch.status, "loading");
  assert.equal(isConfirmedEmpty(updated), false);
});
