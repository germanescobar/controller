import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import test from "node:test";
import { lock } from "proper-lockfile";
import { coordinatorActivity } from "../coordinator-unread.js";
import { writeJsonRegistry } from "../json-registry.js";
import { projectStoreDir } from "../paths.js";
import { appendEvent } from "../sessions.js";
import { withTaskFixture } from "./task-fixtures.js";

test("a competing server cannot overwrite a newer coordinator read receipt", async () => {
  await withTaskFixture([{ id: "main", name: "main", isMain: true }], async (fixture) => {
    const project = {
      id: fixture.projectId,
      name: "Demo",
      path: fixture.worktreePath("main"),
      createdAt: new Date().toISOString(),
      coordinatorSessionId: "coordinator",
    };
    for (const id of ["older", "newer"]) {
      await appendEvent(project.path, project.coordinatorSessionId, {
        id, sessionId: project.coordinatorSessionId,
        timestamp: project.createdAt, type: "assistant_response", data: {},
      });
    }
    const file = path.join(projectStoreDir(project.path), "coordinator-seen.json");
    const release = await lock(file, { realpath: false });
    const childScript = `
      import { markCoordinatorSeen } from ${JSON.stringify(new URL("../coordinator-unread.ts", import.meta.url).href)};
      const project = JSON.parse(process.argv[1]);
      process.send("updating");
      await markCoordinatorSeen(project, project.coordinatorSessionId, "older");
      process.disconnect();
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", childScript, JSON.stringify(project)],
      { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const exited = once(child, "exit");
    try {
      const started = await Promise.race([once(child, "message"), exited]);
      assert.equal(started[0], "updating");
      const completedEarly = await Promise.race([exited.then(() => true), setTimeout(300, false)]);
      assert.equal(completedEarly, false, "the older update must wait for the other server's lock");
      await writeJsonRegistry(file, { [project.coordinatorSessionId]: "newer" });
    } finally {
      await release();
      assert.deepEqual(await exited, [0, null]);
    }
    assert.equal((await coordinatorActivity(project)).coordinatorUnread, false);
  });
});
