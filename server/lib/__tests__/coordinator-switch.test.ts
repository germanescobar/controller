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
      current = await replaceCoordinator(fixture.projectId, previous.sessionId, provider, model, "Objective: ship. Blocker: CI. Read current tasks on demand.");
      const session = await getSession(fixture.worktreePath("main"), current.sessionId);
      assert.equal(session?.provider, provider);
      assert.equal(session?.model, model);
      assert.equal(session?.providerThreadId, undefined);
      assert.equal(session?.unstarted, true);
      assert.deepEqual(session?.messages, []);
      assert.equal((await getSession(fixture.worktreePath("main"), previous.sessionId))?.status, "active");
      await assert.rejects(replaceCoordinator(fixture.projectId, previous.sessionId, provider, model, "stale"), /Coordinator changed/);
      assert.equal((await getProject(fixture.projectId))?.coordinatorSessionId, current.sessionId);
    }
  });
});
