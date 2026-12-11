import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { tasksRouter } from "../../routes/tasks.js";
import { createTask, readTask, registerTaskCommentLaunch } from "../tasks.js";
import { withTaskFixture } from "./task-fixtures.js";

test("comment API appends attributed comments without changing the brief or status", async () => {
  await withTaskFixture([], async () => {
    const task = await createTask({ projectId: "p", worktreeId: "w", title: "Brief", description: "Original", createdBy: { kind: "user" }, sessionIds: ["s", "another-session"] });
    const app = express();
    app.use(express.json());
    app.use("/api", tasksRouter);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/api/tasks/${task.id}/comments`;
    const post = (body: unknown) => fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const firstLaunch = registerTaskCommentLaunch(task.id);
    const secondLaunch = registerTaskCommentLaunch(task.id);
    try {
      assert.deepEqual(await (await fetch(url)).json(), []);
      for (const body of ["", " ", "x".repeat(20001), 42]) {
        assert.equal((await post({ body })).status, 400);
      }
      assert.equal((await post({ body: "Invalid session", sessionId: "unrelated" })).status, 400);
      assert.equal((await post({ body: "Invalid launch", launchToken: "unrelated" })).status, 400);
      const pending = post({ body: "First agent turn", launchToken: firstLaunch.token });
      secondLaunch.bind("another-session");
      firstLaunch.bind("s");
      firstLaunch.closeIfUnbound();
      const agentResponse = await pending;
      assert.equal(agentResponse.status, 201);
      const agentComment = await agentResponse.json();
      assert.equal(agentComment.sessionId, "s");
      assert.equal(agentComment.launchToken, undefined);

      const humanResponse = await post({ body: "Confirmed in the GUI", authorKind: "user" });
      assert.equal(humanResponse.status, 201);
      const humanComment = await humanResponse.json();
      assert.equal(humanComment.authorKind, "user");
      assert.equal(humanComment.sessionId, undefined);

      const legacyResponse = await post({ body: "An older sender supplied no author" });
      assert.equal(legacyResponse.status, 201);
      const legacyComment = await legacyResponse.json();
      assert.equal(legacyComment.authorKind, undefined);
      assert.equal(legacyComment.sessionId, undefined);
      assert.deepEqual(await (await fetch(url)).json(), [agentComment, humanComment, legacyComment]);
      assert.deepEqual(await readTask(task.id), task);
    } finally {
      firstLaunch.close();
      secondLaunch.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
