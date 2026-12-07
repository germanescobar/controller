import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { tasksRouter } from "../../routes/tasks.js";
import { createTask, readTask } from "../tasks.js";
import { withTaskFixture } from "./task-fixtures.js";

test("comment API appends attributed comments without changing the brief or status", async () => {
  await withTaskFixture([], async () => {
    const task = await createTask({ projectId: "p", worktreeId: "w", title: "Brief", description: "Original", createdBy: { kind: "user" }, sessionIds: ["s"] });
    const app = express();
    app.use(express.json());
    app.use("/api", tasksRouter);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/api/tasks/${task.id}/comments`;
    try {
      assert.deepEqual(await (await fetch(url)).json(), []);
      for (const body of ["", " ", "x".repeat(20001), 42]) {
        assert.equal((await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ body }) })).status, 400);
      }
      const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ body: "Verified [review](https://example.com)", sessionId: "s" }) });
      assert.equal(response.status, 201);
      const comment = await response.json();
      assert.equal(comment.sessionId, "s");
      assert.deepEqual(await (await fetch(url)).json(), [comment]);
      assert.deepEqual(await readTask(task.id), task);
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  });
});
