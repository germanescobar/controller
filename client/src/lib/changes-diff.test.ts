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
  const started: number[] = [];
  const poller = createDiffSourcePoller<string>({
    fetchDiff: (signal) => {
      const response = deferred<{ diff: string }>();
      requests.push({ signal, response });
      return response.promise;
    },
    parse,
    onUpdate: (update) => {
      if (update.type === "started") started.push(requests.length);
      else updates.push(update);
    },
  });
  return { poller, requests, updates, started };
}

const KEY = changesDiffKey("p1", "w1");

function load(
  state: ChangesDiffState<string>,
  source: "local" | "branch",
  files: string[],
): ChangesDiffState<string> {
  state = applyDiffSourceUpdate(state, KEY, source, { type: "started" });
  return applyDiffSourceUpdate(state, KEY, source, { type: "loaded", files });
}

function fail(state: ChangesDiffState<string>, source: "local" | "branch"): ChangesDiffState<string> {
  state = applyDiffSourceUpdate(state, KEY, source, { type: "started" });
  return applyDiffSourceUpdate(state, KEY, source, { type: "failed" });
}

function ready(local: string[], branch: string[]): ChangesDiffState<string> {
  return load(load(initialChangesDiffState<string>(KEY), "local", local), "branch", branch);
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
    onUpdate: (update) => { if (update.type !== "started") throwing.push(update); },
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

  const localOnly = load(initial, "local", []);
  assert.equal(isConfirmedEmpty(localOnly), false, "branch still loading");

  assert.equal(isConfirmedEmpty(ready([], [])), true);
  assert.equal(isConfirmedEmpty(ready(["a.ts"], [])), false);
});

test("branch-only changes keep Changes open after the local diff becomes empty", () => {
  const state = ready([], ["feature.ts"]);
  assert.equal(hasChanges(state), true);
  assert.equal(isConfirmedEmpty(state), false);

  const localPollAgain = load(state, "local", []);
  assert.equal(isConfirmedEmpty(localPollAgain), false);
  assert.deepEqual(localPollAgain.branch.files, ["feature.ts"]);
});

test("an error keeps the last known files and is never treated as empty", () => {
  const emptyThenError = fail(ready([], []), "branch");
  assert.equal(emptyThenError.branch.status, "error");
  assert.equal(isConfirmedEmpty(emptyThenError), false);

  const localFailsFirst = load(fail(initialChangesDiffState<string>(KEY), "local"), "branch", []);
  assert.equal(isConfirmedEmpty(localFailsFirst), false);

  const changedThenError = fail(ready(["a.ts"], []), "local");
  assert.deepEqual(changedThenError.local.files, ["a.ts"]);
  assert.equal(hasChanges(changedThenError), true);

  const recovered = load(emptyThenError, "branch", []);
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

test("a refreshing source is never treated as confirmed empty", () => {
  const refreshing = applyDiffSourceUpdate(ready([], []), KEY, "branch", { type: "started" });
  assert.equal(refreshing.branch.pending, true);
  assert.equal(isConfirmedEmpty(refreshing), false);
  assert.equal(isConfirmedEmpty(applyDiffSourceUpdate(refreshing, KEY, "branch", { type: "loaded", files: [] })), true);
});

test("local changes disappearing require a fresh branch result before Changes can close", () => {
  // Committing the last local edit on a feature branch: local had a
  // file and the branch was empty (that branch result was requested
  // after the local file was seen but before the commit). The local
  // refresh comes back empty first; the branch result is outdated.
  let state = ready(["file.ts"], []);
  state = load(state, "local", []);
  assert.equal(isConfirmedEmpty(state), false, "old branch result is not fresh");

  state = load(state, "branch", ["file.ts"]);
  assert.equal(isConfirmedEmpty(state), false);
  assert.equal(hasChanges(state), true);

  // The reverse also holds: branch-only changes vanishing need a fresh local result.
  let reverse = ready([], ["feature.ts"]);
  reverse = load(reverse, "branch", []);
  assert.equal(isConfirmedEmpty(reverse), false);
  reverse = load(reverse, "local", []);
  assert.equal(isConfirmedEmpty(reverse), true);
});

test("pollers + reducer: local resolving empty while the branch refresh is pending keeps Changes open", async () => {
  let state = initialChangesDiffState<string>(KEY);
  const makePoller = (source: "local" | "branch") => {
    const requests: Deferred<{ diff: string }>[] = [];
    const poller = createDiffSourcePoller<string>({
      fetchDiff: () => {
        const response = deferred<{ diff: string }>();
        requests.push(response);
        return response.promise;
      },
      parse,
      onUpdate: (update) => { state = applyDiffSourceUpdate(state, KEY, source, update); },
    });
    return { poller, requests };
  };
  const local = makePoller("local");
  const branch = makePoller("branch");

  // Seed: local has a file, branch is empty.
  local.poller.poll();
  branch.poller.poll();
  local.requests[0].resolve({ diff: "file.ts" });
  branch.requests[0].resolve({ diff: "" });
  await flush();
  assert.equal(hasChanges(state), true);

  // Both refresh; local resolves empty first while branch is pending.
  local.poller.poll();
  branch.poller.poll();
  local.requests[1].resolve({ diff: "" });
  await flush();
  assert.equal(isConfirmedEmpty(state), false, "branch refresh still pending");

  branch.requests[1].resolve({ diff: "file.ts" });
  await flush();
  assert.equal(isConfirmedEmpty(state), false);
  assert.deepEqual(state.branch.files, ["file.ts"]);

  // The branch changes later disappear. The local result that was
  // requested before that point does not confirm closure on its own.
  local.poller.poll();
  branch.poller.poll();
  local.requests[2].resolve({ diff: "" });
  branch.requests[2].resolve({ diff: "" });
  await flush();
  assert.equal(isConfirmedEmpty(state), false, "local result predates the branch change");

  // A local refresh started after that point confirms both are empty.
  local.poller.poll();
  local.requests[3].resolve({ diff: "" });
  await flush();
  assert.equal(isConfirmedEmpty(state), true);
});
