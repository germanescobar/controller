import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { tasksRouter } from "../../routes/tasks.js";
import { ensureCoordinator } from "../coordinators.js";
import { setAgentSetting } from "../agent-settings.js";
import { withTaskFixture } from "./task-fixtures.js";

test("switch route validates input and disabled agents, returns replacement and conflicts for stale requests", async () => {
  await withTaskFixture([{ id: "main", name: "main", isMain: true }], async (fixture) => {
    const app = express();
    app.use(express.json());
    app.use("/api", tasksRouter);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const endpoint = `http://127.0.0.1:${address.port}/api/projects/${fixture.projectId}/coordinator/switch`;
    const post = (body: object) => fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    try {
      assert.equal((await post({})).status, 400);
      const old = await ensureCoordinator(fixture.projectId);
      const request = { previousId: old.sessionId, provider: "codex", model: "new" };
      await setAgentSetting("codex", { enabled: false });
      assert.equal((await post(request)).status, 400);
      await setAgentSetting("codex", { enabled: true });
      assert.equal((await post({ ...request, model: "bad\nmodel" })).status, 400);
      assert.equal((await post(request)).status, 201);
      assert.equal((await post(request)).status, 409);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
