import test from "node:test";
import assert from "node:assert/strict";
import { ensureCoordinator, replaceCoordinator } from "../coordinators.js";
import { getSession } from "../sessions.js";
import { getProject } from "../projects.js";
import { withTaskFixture } from "./task-fixtures.js";

test("model and provider switches create fresh sessions and preserve old history", async () => {
  await withTaskFixture([{ id: "main", name: "main", isMain: true }], async (fixture) => {
    let current = await ensureCoordinator(fixture.projectId);
    for (const [provider, model] of [["codex", "gpt-5"], ["codex", "gpt-6"], ["claude", "sonnet"]]) {
      const previous = current;
      current = await replaceCoordinator(fixture.projectId, previous.sessionId, provider, model, async () => "Objective: ship. Blocker: CI. Read current tasks on demand.");
      const session = await getSession(fixture.worktreePath("main"), current.sessionId);
      assert.equal(session?.provider, provider);
      assert.equal(session?.model, model);
      assert.equal(session?.providerThreadId, undefined);
      assert.equal(session?.unstarted, true);
      assert.deepEqual(session?.messages, []);
      assert.equal((await getSession(fixture.worktreePath("main"), previous.sessionId))?.status, "active");
      await assert.rejects(replaceCoordinator(fixture.projectId, previous.sessionId, provider, model, async () => "stale"), /Coordinator changed/);
      assert.equal((await getProject(fixture.projectId))?.coordinatorSessionId, current.sessionId);
    }
  });
});

test("handoff failure leaves old coordinator selected and overlapping requests publish only once", async () => {
  await withTaskFixture([{ id: "main", name: "main", isMain: true }], async (fixture) => {
    const old = await ensureCoordinator(fixture.projectId);
    await assert.rejects(replaceCoordinator(fixture.projectId, old.sessionId, "codex", "new", async () => { throw new Error("summary unavailable"); }), /summary unavailable/);
    assert.equal((await getProject(fixture.projectId))?.coordinatorSessionId, old.sessionId);
    const results = await Promise.allSettled([1, 2].map(() => replaceCoordinator(fixture.projectId, old.sessionId, "codex", "new", async () => "Bounded handoff")));
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(results.filter((result) => result.status === "rejected").length, 1);
  });
});

test("preparing handoff does not block opening the current coordinator", async () => {
  await withTaskFixture([{ id: "main", name: "main", isMain: true }], async (fixture) => {
    const old = await ensureCoordinator(fixture.projectId);
    let release: (summary: string) => void = () => { throw new Error("not initialized"); };
    const waiting = new Promise<string>((resolve) => { release = resolve; });
    let entered: () => void = () => {};
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const replacement = replaceCoordinator(fixture.projectId, old.sessionId, "codex", "new", async () => { entered(); return waiting; });
    await started;
    try {
      assert.equal((await ensureCoordinator(fixture.projectId)).sessionId, old.sessionId);
      await assert.rejects(replaceCoordinator(fixture.projectId, old.sessionId, "codex", "other"), /already preparing/);
    } finally { release("Objective: finish review"); }
    const next = await replacement;
    const session = await getSession(fixture.worktreePath("main"), next.sessionId);
    assert.match(session?.coordinatorHandoff ?? "", new RegExp(old.sessionId));
    assert.match(session?.coordinatorHandoff ?? "", /Background context only/);
    assert.match(session?.coordinatorHandoff ?? "", /pending work remains/i);
  });
});
