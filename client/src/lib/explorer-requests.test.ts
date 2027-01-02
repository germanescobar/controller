import assert from "node:assert/strict";
import test from "node:test";
import { hasPendingSourceSave, mutateSourceEntry, PartialDeleteError, saveSourceFile } from "../api.ts";

test("overlapping saves protect each path and ancestor until its last PUT settles", async (t) => {
  const pending: Array<(res: Response) => void> = [];
  t.mock.method(globalThis, "fetch", () => new Promise<Response>(resolve => pending.push(resolve)));
  const save = (name: string) => saveSourceFile("project", name, "draft");
  const first = save("/src/a");
  const second = save("/lib/b");
  const third = save("/src/a");
  assert.ok(hasPendingSourceSave("/src"));
  assert.ok(hasPendingSourceSave("/lib/b"));
  assert.ok(!hasPendingSourceSave("/src/ab"));
  pending[1](Response.json({}));
  await second;
  assert.ok(!hasPendingSourceSave("/lib"));
  assert.ok(hasPendingSourceSave("/src/a"));
  pending[0](Response.json({}));
  await first;
  assert.ok(hasPendingSourceSave("/src"));
  pending[2](Response.json({ error: "denied" }, { status: 403 }));
  await assert.rejects(third, /denied/);
  assert.ok(!hasPendingSourceSave("/src"));
});

test("file and folder mutations invalidate only the originating finder, including partial deletes", async (t) => {
  let response = Response.json({});
  t.mock.method(globalThis, "fetch", async () => response);
  const invalidate = t.mock.fn();
  for (const type of ["file", "directory"] as const) {
    for (const op of ["create", "rename", "delete"] as const) {
      response = Response.json({});
      await mutateSourceEntry("p", op, { directory: "", name: "a", type }, "wt", invalidate);
    }
  }
  const folder = { directory: "", name: "a", type: "directory" } as const;
  response = Response.json({ code: "PARTIAL_DELETE", error: "partial" }, { status: 409 });
  await assert.rejects(mutateSourceEntry("p", "delete", folder, "wt", invalidate), PartialDeleteError);
  assert.deepEqual(invalidate.mock.calls.map(call => call.arguments), Array(7).fill(["p", "wt"]));
  response = Response.json({ error: "duplicate" }, { status: 409 });
  await assert.rejects(mutateSourceEntry("p", "create", folder, "wt", invalidate), /duplicate/);
  assert.equal(invalidate.mock.callCount(), 7);
});
