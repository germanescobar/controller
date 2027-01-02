import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/*
 * Tests for `PUT /api/projects/:projectId/source` (issue #313
 * follow-up). The route is the write counterpart to the existing
 * `GET /source` handler and must:
 *
 *   - Save the supplied content to the file on disk.
 *   - Reject paths that fall outside the project + worktree roots
 *     (the same trust model as the read endpoint).
 *   - Reject bodies that aren't strings.
 *   - Cap the body at 1 MiB to mirror the read endpoint's size
 *     limit and stop a runaway client from overwriting a giant
 *     file in one shot.
 *   - Refuse to overwrite a directory.
 *
 * Each test mounts the worktrees router on a temp
 * `CONTROLLER_HOME` so the project registry is hermetic, and
 * writes to a real on-disk file so the `fs.writeFile` /
 * `fs.realpath` calls exercise their production code paths.
 */

interface Env {
  baseUrl: string;
  projectPath: string;
}

async function withEnv<T>(fn: (env: Env) => Promise<T>): Promise<T> {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "source-write-test-"));
  const previous = process.env.CONTROLLER_HOME;
  process.env.CONTROLLER_HOME = homeDir;

  const projectId = "proj-1";
  const projectPath = path.join(homeDir, "source");
  await fs.mkdir(projectPath, { recursive: true });
  await fs.writeFile(path.join(projectPath, "README.md"), "v1\n");
  await fs.writeFile(
    path.join(projectPath, "notes.txt"),
    "first version\n"
  );

  await fs.writeFile(
    path.join(homeDir, "projects.json"),
    JSON.stringify([
      {
        id: projectId,
        name: "demo",
        path: projectPath,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ])
  );

  const { worktreesRouter } = await import("../../routes/worktrees.js");
  const app = express();
  // Match the global `express.json({ limit: "50mb" })` mounted in
  // `server/index.ts` so a 1 MiB+ body in the oversize test
  // reaches the route handler instead of being rejected by
  // body-parser's default 100 KB cap.
  app.use(express.json({ limit: "50mb" }));
  app.use("/api/projects", worktreesRouter);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api/projects/${projectId}/source`;

  try {
    return await fn({ baseUrl, projectPath });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previous === undefined) delete process.env.CONTROLLER_HOME;
    else process.env.CONTROLLER_HOME = previous;
    await fs.rm(homeDir, { recursive: true, force: true });
  }
}

test("PUT /source saves the new content to an existing file", async () => {
  await withEnv(async ({ baseUrl, projectPath }) => {
    const res = await fetch(`${baseUrl}?path=notes.txt`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "second version\n" }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      path: string;
      relativePath: string;
      content: string;
      savedAt: string;
    };
    assert.equal(body.content, "second version\n");
    assert.equal(body.relativePath, "notes.txt");
    assert.ok(body.savedAt, "savedAt should be returned");

    const onDisk = await fs.readFile(path.join(projectPath, "notes.txt"), "utf-8");
    assert.equal(onDisk, "second version\n");
  });
});

test("GET /source serves only scoped raster images for Markdown previews", async () => {
  await withEnv(async ({ baseUrl, projectPath }) => {
    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    await fs.writeFile(path.join(projectPath, "chart.png"), image);
    const served = await fetch(`${baseUrl}?path=chart.png&format=image`);
    assert.equal(served.status, 200);
    assert.match(served.headers.get("content-type") ?? "", /^image\/png/);
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), image);

    const unsupported = await fetch(`${baseUrl}?path=README.md&format=image`);
    assert.equal(unsupported.status, 415);

    const outside = await fetch(`${baseUrl}?path=${encodeURIComponent(path.join(projectPath, "../projects.json"))}&format=image`);
    assert.equal(outside.status, 403);
  });
});

test("PUT /source rejects a missing content field with 400", async () => {
  await withEnv(async ({ baseUrl }) => {
    const res = await fetch(`${baseUrl}?path=notes.txt`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);
  });
});

test("PUT /source rejects a non-string content with 400", async () => {
  await withEnv(async ({ baseUrl }) => {
    const res = await fetch(`${baseUrl}?path=notes.txt`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: 42 }),
    });
    assert.equal(res.status, 400);
  });
});

test("PUT /source refuses a path outside the project with 403", async () => {
  await withEnv(async ({ baseUrl, projectPath }) => {
    // `/etc/passwd` is a real file, so the path-safety check has
    // to look at the resolved location, not just whether the
    // file exists.
    const outside = path.join(path.dirname(projectPath), "outside.txt");
    await fs.writeFile(outside, "leave me alone\n");
    try {
      const res = await fetch(
        `${baseUrl}?path=${encodeURIComponent(outside)}`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: "pwned\n" }),
        }
      );
      assert.equal(res.status, 403);
      // Confirm the file on disk was untouched.
      const onDisk = await fs.readFile(outside, "utf-8");
      assert.equal(onDisk, "leave me alone\n");
    } finally {
      await fs.rm(outside, { force: true });
    }
  });
});

test("PUT /source refuses a traversal attempt with 403", async () => {
  await withEnv(async ({ baseUrl }) => {
    const res = await fetch(
      `${baseUrl}?path=${encodeURIComponent("../escape.txt")}`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "pwned\n" }),
      }
    );
    assert.equal(res.status, 403);
  });
});

test("PUT /source rejects a directory target with 400", async () => {
  await withEnv(async ({ baseUrl, projectPath }) => {
    // Create a real directory inside the project and try to PUT
    // to it. The route must refuse without clobbering the dir.
    const subdir = path.join(projectPath, "subdir");
    await fs.mkdir(subdir, { recursive: true });
    try {
      const res = await fetch(`${baseUrl}?path=subdir`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "pwned\n" }),
      });
      assert.equal(res.status, 400);
      const stat = await fs.stat(subdir);
      assert.ok(stat.isDirectory(), "directory should be untouched");
    } finally {
      await fs.rm(subdir, { recursive: true, force: true });
    }
  });
});

test("PUT /source rejects an oversize body with 413", async () => {
  await withEnv(async ({ baseUrl }) => {
    // 1 MiB + 1 byte of content. The handler's cap is 1 MiB
    // exactly, so anything over must be refused before the file
    // is touched.
    const oversize = "x".repeat(1024 * 1024 + 1);
    const res = await fetch(`${baseUrl}?path=notes.txt`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: oversize }),
    });
    assert.equal(res.status, 413);
  });
});

test("PUT /source requires a `path` query parameter with 400", async () => {
  await withEnv(async ({ baseUrl }) => {
    const res = await fetch(baseUrl, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "x" }),
    });
    assert.equal(res.status, 400);
  });
});

function createFile(baseUrl: string, name: unknown, directory = "", worktreeId = "main") {
  return fetch(new URL(`files?worktreeId=${worktreeId}`, baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, directory }),
  });
}

test("POST /files creates empty files only in the selected worktree", async () => {
  await withEnv(async ({ baseUrl, projectPath }) => {
    const { addWorktree } = await import("../worktrees.js");
    const feature = path.join(projectPath, "../feature");
    await fs.mkdir(path.join(feature, "src"), { recursive: true });
    const { id } = await addWorktree({
      projectId: "proj-1", name: "feature", path: feature, isMain: false,
    });
    for (const directory of ["", "src"]) {
      const res = await createFile(baseUrl, ".env.example", directory, id);
      assert.equal(res.status, 201);
      const file = await res.json();
      assert.equal(file.relativePath, path.join(directory, ".env.example"));
      assert.equal(file.path, await fs.realpath(path.join(feature, file.relativePath)));
      assert.equal(await fs.readFile(file.path, "utf8"), "");
    }
    await assert.rejects(fs.stat(path.join(projectPath, ".env.example")), { code: "ENOENT" });
    await fs.symlink(projectPath, path.join(feature, "main"));
    assert.equal((await createFile(baseUrl, "escape", "main", id)).status, 403);
    await assert.rejects(fs.stat(path.join(projectPath, "escape")), { code: "ENOENT" });
  });
});

test("POST /files rejects invalid names, paths and missing folders", async () => {
  await withEnv(async ({ baseUrl, projectPath }) => {
    for (const name of [null, 42, "", " ", ".", "..", "a/b", "a\\b", "a\0b"]) {
      assert.equal((await createFile(baseUrl, name)).status, 400);
    }
    for (const directory of ["../source", projectPath]) {
      assert.equal((await createFile(baseUrl, "x", directory)).status, 400);
    }
    for (const directory of ["missing", "notes.txt"]) {
      assert.equal((await createFile(baseUrl, "x", directory)).status, 404);
    }
  });
});

test("POST /files never overwrites files or follows leaf links, even with concurrent creates", async () => {
  await withEnv(async ({ baseUrl, projectPath }) => {
    const outside = path.join(projectPath, "../absent");
    await fs.symlink(outside, path.join(projectPath, "link"));
    assert.equal((await createFile(baseUrl, "link")).status, 409);
    await assert.rejects(fs.stat(outside), { code: "ENOENT" });
    assert.equal((await createFile(baseUrl, "README.md")).status, 409);
    assert.equal(await fs.readFile(path.join(projectPath, "README.md"), "utf8"), "v1\n");
    const results = await Promise.all([createFile(baseUrl, "race"), createFile(baseUrl, "race")]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  });
});

function changeFile(baseUrl: string, name: string, newName?: string, directory = "", worktreeId = "main") {
  return fetch(new URL(`files?worktreeId=${worktreeId}`, baseUrl), {
    method: newName === undefined ? "DELETE" : "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ directory, name, newName }),
  });
}

test("rename preserves bytes and delete removes only the named file in the selected worktree", async () => {
  await withEnv(async ({ baseUrl, projectPath }) => {
    const { addWorktree } = await import("../worktrees.js");
    const feature = path.join(projectPath, "../feature");
    const folder = path.join(feature, "nested");
    await fs.mkdir(folder, { recursive: true });
    const { id } = await addWorktree({
      projectId: "proj-1", name: "feature", path: feature, isMain: false,
    });
    const bytes = Buffer.from([0, 1, 255, 254]);
    await fs.writeFile(path.join(folder, "before"), bytes);
    const res = await changeFile(baseUrl, "before", "after", "nested", id);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).relativePath, path.join("nested", "after"));
    assert.deepEqual(await fs.readFile(path.join(folder, "after")), bytes);
    await assert.rejects(fs.stat(path.join(folder, "before")), { code: "ENOENT" });
    assert.equal((await changeFile(baseUrl, "after", undefined, "nested", id)).status, 204);
    assert.deepEqual(await fs.readdir(folder), []);
    assert.equal((await changeFile(baseUrl, "notes.txt", undefined, "", id)).status, 404);
    assert.equal(await fs.readFile(path.join(projectPath, "notes.txt"), "utf8"), "first version\n");
  });
});

test("rename never replaces a destination and concurrent requests have only one winner", async () => {
  await withEnv(async ({ baseUrl, projectPath }) => {
    assert.equal((await changeFile(baseUrl, "notes.txt", "README.md")).status, 409);
    assert.equal(await fs.readFile(path.join(projectPath, "README.md"), "utf8"), "v1\n");
    const results = await Promise.all(["notes.txt", "README.md"].map(name =>
      changeFile(baseUrl, name, "shared")
    ));
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    const sameSource = await Promise.all(["a", "b"].map(name => changeFile(baseUrl, "shared", name)));
    assert.deepEqual(sameSource.map(r => r.status).sort(), [200, 404]);
    const contents = await Promise.all((await fs.readdir(projectPath)).map(name =>
      fs.readFile(path.join(projectPath, name), "utf8")
    ));
    assert.deepEqual(contents.sort(), ["first version\n", "v1\n"]);
  });
});

test("rename and delete reject traversal, folders, symlinks and missing worktrees", async () => {
  await withEnv(async ({ baseUrl, projectPath }) => {
    const outside = path.join(projectPath, "../projects.json");
    const original = await fs.readFile(outside, "utf8");
    await fs.symlink(outside, path.join(projectPath, "leaf"));
    await fs.symlink(path.dirname(outside), path.join(projectPath, "alias"));
    await fs.mkdir(path.join(projectPath, "folder"));
    for (const newName of [undefined, "renamed"]) {
      for (const name of ["../projects.json", "folder", "leaf", "", "."]) {
        assert.equal((await changeFile(baseUrl, name, newName)).status, 400);
      }
      assert.equal((await changeFile(baseUrl, "projects.json", newName, "alias")).status, 403);
      assert.equal((await changeFile(baseUrl, "notes.txt", newName, "", "missing")).status, 404);
    }
    assert.equal((await changeFile(baseUrl, "notes.txt", "leaf")).status, 409);
    assert.equal((await changeFile(baseUrl, "notes.txt", "../oops")).status, 400);
    assert.equal(await fs.readFile(outside, "utf8"), original);
    assert.equal(await fs.readFile(path.join(projectPath, "notes.txt"), "utf8"), "first version\n");
  });
});

test("PATCH /files leaves the original intact when the filesystem denies rename", {
  skip: process.platform !== "darwin" && "Uses macOS file ACLs",
}, async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const chmod = promisify(execFile);
  await withEnv(async ({ baseUrl, projectPath }) => {
    const source = path.join(projectPath, "notes.txt");
    const target = path.join(projectPath, "renamed.txt");
    await chmod("/bin/chmod", ["+a", `${os.userInfo().username} deny delete`, source]);
    try {
      const response = await changeFile(baseUrl, "notes.txt", "renamed.txt");
      assert.equal(response.status, 403);
      await assert.rejects(fs.lstat(target), { code: "ENOENT" });
      assert.equal(await fs.readFile(source, "utf8"), "first version\n");
    } finally {
      await chmod("/bin/chmod", ["-N", source]);
    }
  });
});

function folderRequest(baseUrl: string, method: string, name: string, directory = "", newName?: string, worktreeId = "main") {
  return fetch(new URL(`files?worktreeId=${worktreeId}`, baseUrl), {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "directory", name, directory, newName }),
  });
}

test("folder lifecycle preserves descendants on rename and never follows links when deleting contents", async () => {
  await withEnv(async ({ baseUrl, projectPath }) => {
    const { addWorktree } = await import("../worktrees.js");
    const feature = path.join(projectPath, "../feature");
    await fs.mkdir(feature);
    const { id } = await addWorktree({ projectId: "proj-1", name: "feature", path: feature, isMain: false });
    const create = await folderRequest(baseUrl, "POST", "guides", "", undefined, id);
    assert.equal(create.status, 201);
    assert.equal((await create.json()).type, "directory");
    assert.equal((await folderRequest(baseUrl, "POST", "api", "guides", undefined, id)).status, 201);
    const api = path.join(feature, "guides/api");
    await fs.writeFile(path.join(api, ".hidden"), "contents");
    await fs.symlink(projectPath, path.join(api, "outside"));
    await fs.symlink("missing", path.join(api, "broken"));
    const rename = await folderRequest(baseUrl, "PATCH", "guides", "", "docs", id);
    assert.equal(rename.status, 200);
    assert.equal((await rename.json()).relativePath, "docs");
    assert.equal(await fs.readFile(path.join(feature, "docs/api/.hidden"), "utf8"), "contents");
    assert.equal((await folderRequest(baseUrl, "DELETE", "docs", "", undefined, id)).status, 204);
    assert.deepEqual(await fs.readdir(feature), []);
    assert.equal(await fs.readFile(path.join(projectPath, "README.md"), "utf8"), "v1\n");
  });
});

test("folder operations reject collisions, invalid paths, links, file targets and stale selections", async () => {
  await withEnv(async ({ baseUrl, projectPath }) => {
    await fs.symlink(path.dirname(projectPath), path.join(projectPath, "alias"));
    for (const name of ["one", "two"]) {
      assert.equal((await folderRequest(baseUrl, "POST", name)).status, 201);
      assert.equal((await folderRequest(baseUrl, "POST", name)).status, 409);
    }
    for (const method of ["POST", "PATCH", "DELETE"]) {
      for (const name of [".", "..", "", "a/b", ".git"]) {
        assert.equal((await folderRequest(baseUrl, method, name, "", "valid")).status, 400);
      }
      assert.equal((await folderRequest(baseUrl, method, "x", "alias", "valid")).status, 403);
      assert.equal((await folderRequest(baseUrl, method, "x", "..", "valid")).status, 400);
    }
    for (const method of ["PATCH", "DELETE"]) {
      for (const name of ["alias", "README.md"]) {
        assert.equal((await folderRequest(baseUrl, method, name, "", "valid")).status, 400);
      }
    }
    for (const target of ["two", "alias", "notes.txt"]) {
      assert.equal((await folderRequest(baseUrl, "PATCH", "one", "", target)).status, 409);
    }
    assert.equal((await folderRequest(baseUrl, "PATCH", "one", "", "../bad")).status, 400);
    const results = await Promise.all(["one", "two"].map(name => folderRequest(baseUrl, "PATCH", name, "", "shared")));
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    assert.equal(await fs.readFile(path.join(projectPath, "notes.txt"), "utf8"), "first version\n");
    assert.equal((await fs.lstat(path.join(projectPath, "alias"))).isSymbolicLink(), true);
  });
});

test("folder deletion and rename cannot consume a registered nested worktree", async () => {
  await withEnv(async ({ baseUrl, projectPath }) => {
    const { addWorktree } = await import("../worktrees.js");
    const feature = path.join(projectPath, "nested/feature");
    await fs.mkdir(feature, { recursive: true });
    await addWorktree({ projectId: "proj-1", name: "feature", path: feature, isMain: false });
    for (const method of ["PATCH", "DELETE"]) {
      assert.equal((await folderRequest(baseUrl, method, "nested", "", "other")).status, 403);
    }
    assert.ok((await fs.stat(feature)).isDirectory());
  });
});

test("partial folder deletion reports removed and surviving children through the refreshed listing", {
  skip: process.platform !== "darwin" && "Uses macOS file ACLs",
}, async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const chmod = promisify(execFile);
  await withEnv(async ({ baseUrl, projectPath }) => {
    const folder = path.join(projectPath, "reports");
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, "first"), "one");
    const locked = path.join(folder, "locked");
    await fs.writeFile(locked, "two");
    await chmod("/bin/chmod", ["+a", `${os.userInfo().username} deny delete`, locked]);
    try {
      const response = await folderRequest(baseUrl, "DELETE", "reports");
      assert.equal(response.status, 409);
      assert.equal((await response.json()).code, "PARTIAL_DELETE");
      const listing = await fetch(new URL("files?path=reports", baseUrl));
      assert.deepEqual((await listing.json()).entries.map((entry: { name: string }) => entry.name), ["locked"]);
      assert.equal(await fs.readFile(locked, "utf8"), "two");
    } finally {
      await chmod("/bin/chmod", ["-N", locked]);
    }
  });
});
