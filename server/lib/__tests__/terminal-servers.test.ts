import test from "node:test";
import assert from "node:assert/strict";
import { descendantPids, terminalHasServer } from "../terminal-servers.js";
import { ptyManager } from "../pty-manager.js";

test("process ownership includes nested descendants without crossing worktrees", () => {
  assert.deepEqual([...descendantPids("3 2\n2 1\n4 10\n", [1])].sort(), [1, 2, 3]);
});

test("live listener detection follows detached terminals and clears on cleanup", async () => {
  const id = `test:server-state-${process.pid}:default`;
  try {
    ptyManager.runCommand(id, process.cwd(), "node -e 'require(\"net\").createServer().listen(0)' ");
    let running = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      if (await terminalHasServer(id)) { running = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(running, true);
    assert.equal(await terminalHasServer(`${id}-other`), false);
    ptyManager.killByPrefix(`test:server-state-${process.pid}:`);
    assert.equal(await terminalHasServer(id), false);
    ptyManager.killByPrefix(`test:server-state-${process.pid}:`);
  } finally { ptyManager.kill(id); }
});

test("unrelated foreground command is not a server", async () => {
  const id = `test:non-server-${process.pid}:default`;
  try {
    ptyManager.runCommand(id, process.cwd(), "sleep 600");
    assert.equal(await terminalHasServer(id), false);
  } finally { ptyManager.kill(id); }
});
