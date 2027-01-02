import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileMutationWorker } from "../file-mutation.js";

const run = promisify(execFile);

for (const method of ["POST", "PATCH", "DELETE"]) {
  test(`${method} stays in the pinned folder when its pathname becomes an outside symlink`, async (t) => {
    const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "folder-swap-")));
    t.after(() => fs.rm(temp, { recursive: true, force: true }));
    const parent = path.join(temp, "folder");
    const outside = path.join(temp, "outside");
    const moved = path.join(temp, "moved");
    await fs.mkdir(parent);
    await fs.mkdir(outside);
    if (method !== "POST") {
      await fs.writeFile(path.join(parent, "item"), "inside");
      await fs.writeFile(path.join(outside, "item"), "outside");
    }

    // Interpose at the syscall boundary, after cwd validation. No timing
    // assumptions or polling for a small race window.
    const swap = `
      const api = require("node:fs");
      const hook = { POST: "writeFileSync", PATCH: "lstatSync", DELETE: "unlinkSync" }["${method}"];
      const original = api[hook];
      api[hook] = (...args) => {
        api.renameSync(parent, ${JSON.stringify(moved)});
        api.symlinkSync(${JSON.stringify(outside)}, parent);
        return original(...args);
      };
    `;
    const { stdout } = await run(process.execPath, [
      "--input-type=commonjs", "-e", swap + fileMutationWorker, "--",
      JSON.stringify({ parent, method, name: "item", newName: "renamed" }),
    ]);
    assert.equal(stdout, "OK");
    assert.equal(await fs.readlink(parent), outside);
    assert.deepEqual(await fs.readdir(outside), method === "POST" ? [] : ["item"]);
    if (method !== "POST") assert.equal(await fs.readFile(path.join(outside, "item"), "utf8"), "outside");
    assert.deepEqual(await fs.readdir(moved), method === "DELETE" ? [] : [method === "PATCH" ? "renamed" : "item"]);
  });
}

test("recursive deletion stops if a child becomes a symlink between listing and descent", async (t) => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "child-swap-")));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const outside = path.join(temp, "outside");
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "keep"), "untouched");
  await fs.mkdir(path.join(temp, "folder/child"), { recursive: true });
  const swap = `
    const enter = process.chdir;
    process.chdir = (entry) => {
      if (entry === "child") {
        fs.renameSync("child", "moved");
        fs.symlinkSync(${JSON.stringify(outside)}, "child");
      }
      enter(entry);
    };
  `;
  const { stdout } = await run(process.execPath, [
    "--input-type=commonjs", "-e", swap + fileMutationWorker, "--",
    JSON.stringify({ parent: temp, method: "DELETE", type: "directory", name: "folder" }),
  ]);
  assert.equal(stdout, "PARTIAL_DELETE");
  assert.equal(await fs.readlink(path.join(temp, "folder/child")), outside);
  assert.equal(await fs.readFile(path.join(outside, "keep"), "utf8"), "untouched");
});

for (const type of ["directory", "file"]) {
  test(`exclusive ${type} rename preserves a competing destination created at the syscall boundary`, async (t) => {
    const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "exclusive-rename-")));
    t.after(() => fs.rm(parent, { recursive: true, force: true }));
    const source = path.join(parent, "source");
    const target = path.join(parent, "target");
    if (type === "directory") await fs.mkdir(source);
    else await fs.writeFile(source, "original");
    const original = await fs.stat(source);
    // Interpose immediately before the real native call. A different process
    // creates the target after all JS checks, including any reservation.
    const race = `
      const binding = require("koffi");
      const load = binding.load;
      binding.load = (...args) => {
        const lib = load(...args);
        return { func(signature) {
          const native = lib.func(signature);
          return (...params) => {
            const writer = 'const fs = require("node:fs");' +
              (type === "directory" ? 'fs.mkdirSync("target")' : 'fs.writeFileSync("target", "competitor")');
            require("node:child_process").execFileSync(process.execPath, ["-e", writer]);
            fs.writeFileSync("target-inode", String(stat("target").ino));
            return native(...params);
          };
        }};
      };
    `;
    const { stdout } = await run(process.execPath, [
      "--input-type=commonjs", "-e", race + fileMutationWorker, "--",
      JSON.stringify({ parent, method: "PATCH", name: "source", newName: "target", type }),
    ]);
    assert.equal(stdout, "EEXIST");
    assert.equal((await fs.stat(source)).ino, original.ino);
    assert.equal(String((await fs.stat(target)).ino), await fs.readFile(path.join(parent, "target-inode"), "utf8"));
  });
}

test("a package without Koffi can import, create and delete but fails closed on rename", async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "missing-koffi-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dist = path.join(root, "app.asar/dist");
  await fs.mkdir(path.join(dist, "server/lib"), { recursive: true });
  await fs.mkdir(path.join(dist, "shared"));
  await fs.writeFile(path.join(root, "package.json"), '{"type":"module"}');
  const modulePath = path.join(dist, "server/lib/file-mutation.ts");
  await fs.copyFile(new URL("../file-mutation.ts", import.meta.url), modulePath);
  await fs.copyFile(new URL("../../../shared/file-name.ts", import.meta.url), path.join(dist, "shared/file-name.ts"));

  const { mutateInDirectory } = await import(modulePath);
  // A user's checkout (or an enclosing development tree) must never supply the binding.
  const fake = path.join(root, "node_modules/koffi");
  await fs.mkdir(fake, { recursive: true });
  await fs.writeFile(path.join(fake, "index.js"), 'require("node:fs").writeFileSync("loaded", "");');
  await mutateInDirectory(root, "POST", "source", undefined, "file");
  await fs.writeFile(path.join(root, "target"), "keep");
  await assert.rejects(mutateInDirectory(root, "PATCH", "source", "target", "file"), {
    code: "RENAME_UNAVAILABLE",
  });
  assert.equal(await fs.readFile(path.join(root, "target"), "utf8"), "keep");
  await assert.rejects(fs.stat(path.join(root, "loaded")), { code: "ENOENT" });
  await mutateInDirectory(root, "DELETE", "source", undefined, "file");
});
