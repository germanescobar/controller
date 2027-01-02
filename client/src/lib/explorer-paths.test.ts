import assert from "node:assert/strict";
import test from "node:test";
import { includesPath, remapPath, removedExplorerPaths } from "./explorer-paths.ts";

test("an explorer change covers exactly the selected entry and its descendants", () => {
  assert.equal(includesPath("/app/docs", "/app/docs"), true);
  assert.equal(includesPath("/app/docs", "/app/docs/api/intro.md"), true);
  assert.equal(includesPath("/app/docs", "/app/docs-old/intro.md"), false);
  assert.equal(includesPath("/app/docs", null), false);
  assert.equal(includesPath(null, "/app/docs"), false);
});

test("renames move expanded folders and recent paths, deletes drop them and preserve siblings", () => {
  const paths = ["", "/app/docs", "/app/docs/api", "/app/docs/api/file", "/app/docs-old/file"];
  assert.deepEqual(paths.map(path => remapPath(path, "/app/docs", "/app/help")), [
    "", "/app/help", "/app/help/api", "/app/help/api/file", "/app/docs-old/file",
  ]);
  assert.deepEqual(paths.flatMap(path => remapPath(path, "/app/docs") ?? []), ["", "/app/docs-old/file"]);
});

test("partial delete clears a removed active descendant and only missing recent paths", async () => {
  const active = "/docs/api/first";
  const recent = [active, "/docs/api/kept", "/docs/gone/file", "/docs-other/file"];
  const reads: string[] = [];
  const removed = await removedExplorerPaths("/docs", active, recent, async parent => {
    reads.push(parent);
    return parent === "/docs/api" ? [{ type: "file", path: "/docs/api/kept" }] : [];
  });
  assert.deepEqual(reads.sort(), ["/docs/api", "/docs/gone"]);
  assert.ok(removed.has(active));
  assert.deepEqual(recent.filter(path => !removed.has(path)), ["/docs/api/kept", "/docs-other/file"]);
});

test("partial delete checks an active file outside recents and preserves survivors on failed reads", async () => {
  const active = "/docs/active";
  const removed = await removedExplorerPaths("/docs", active, ["/docs/blocked/file", "/docs/missing"], async parent => {
    if (parent === "/docs/blocked") throw Error("Access denied");
    return [{ type: "file", path: active }];
  });
  assert.deepEqual([...removed], ["/docs/missing"]);
  assert.ok((await removedExplorerPaths("/docs", active, [], async () => [])).has(active));
});
