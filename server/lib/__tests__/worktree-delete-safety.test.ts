import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import http from "node:http";
import { promisify } from "node:util";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { waitForRunLeasesReleased } from "./run-lease-teardown.js";

/*
 * Issue #332: the DELETE /projects/:id/worktrees/:wt route used to call
 * `git worktree remove --force` and then `fs.rm --recursive` after
 * checking only for an *active runtime session*. A paused worktree
 * with uncommitted changes would be silently destroyed. This test
 * covers the new gate: dirty worktrees require `?force=1`, and force
 * deletes still refuse to wipe uncommitted changes when no archive
 * script is configured to recover them.
 */

interface Env {
  homeDir: string;
  baseUrl: string;
  projectId: string;
  worktreeId: string;
  projectPath: string;
  worktreePath: string;
}

function runGit(cwd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("close", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`git ${args.join(" ")} failed: ${stderr}`))
    );
    child.on("error", reject);
  });
}

async function buildRepo(projectPath: string): Promise<void> {
  await runGit(projectPath, ["init", "--initial-branch=main"]);
  await runGit(projectPath, ["config", "user.email", "test@example.com"]);
  await runGit(projectPath, ["config", "user.name", "Test"]);
  await runGit(projectPath, ["config", "commit.gpgsign", "false"]);
  await fs.writeFile(path.join(projectPath, "README.md"), "v1\n");
  await runGit(projectPath, ["add", "README.md"]);
  await runGit(projectPath, ["commit", "-m", "v1"]);
}

async function withDeleteEnv<T>(
  setup: (ctx: Env) => Promise<void>,
  fn: (ctx: Env) => Promise<T>
): Promise<T> {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "wt-delete-test-"));
  const previous = process.env.CONTROLLER_HOME;
  process.env.CONTROLLER_HOME = homeDir;

  const projectId = "proj-1";
  const worktreeId = "wt-1";
  const projectPath = path.join(homeDir, "source");
  const worktreePath = path.join(projectPath, "wt", "issue-1");
  await fs.mkdir(projectPath, { recursive: true });
  await buildRepo(projectPath);
  await runGit(projectPath, ["worktree", "add", "-b", "issue-1", worktreePath]);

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
  await fs.writeFile(
    path.join(homeDir, "worktrees.json"),
    JSON.stringify([
      {
        id: worktreeId,
        projectId,
        name: "issue-1",
        path: worktreePath,
        branch: "issue-1",
        isMain: false,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ])
  );

  await setup({ homeDir, baseUrl: "", projectId, worktreeId, projectPath, worktreePath });

  const { worktreesRouter } = await import("../../routes/worktrees.js");
  const app = express();
  app.use(express.json());
  app.use("/api/projects", worktreesRouter);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api/projects/${projectId}/worktrees/${worktreeId}`;

  try {
    return await fn({ homeDir, baseUrl, projectId, worktreeId, projectPath, worktreePath });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previous === undefined) delete process.env.CONTROLLER_HOME;
    else process.env.CONTROLLER_HOME = previous;
    if (await waitForRunLeasesReleased(homeDir)) await fs.rm(homeDir, { recursive: true, force: true });
  }
}

test("DELETE refuses a dirty worktree with 409 (default-on safety)", async () => {
  await withDeleteEnv(async ({ worktreePath }) => {
    // Drop a tracked modification in the worktree so `git status`
    // reports it as dirty.
    await fs.writeFile(path.join(worktreePath, "README.md"), "v1-edited\n");
  }, async ({ baseUrl, projectPath, worktreePath }) => {
    const res = await fetch(baseUrl, { method: "DELETE" });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: string; dirtyFiles: string[] };
    assert.match(body.error, /uncommitted changes/);
    assert.ok(body.dirtyFiles.length > 0);

    // The directory must still exist on disk — refusing is the whole
    // point of the gate.
    const stat = await fs.stat(worktreePath);
    assert.ok(stat.isDirectory());

    // And the worktree must still be registered in the orchestrator.
    const list = await fetch(`http://127.0.0.1:${new URL(baseUrl).port}/api/projects/proj-1/worktrees`);
    const rows = (await list.json()) as Array<{ id: string }>;
    assert.ok(rows.some((row) => row.id === "wt-1"));
    // Project root should also still be a git worktree of itself.
    await runGit(projectPath, ["worktree", "list"]);
  });
});

test("DELETE allows a clean worktree to be deleted", async () => {
  await withDeleteEnv(async ({ worktreePath, worktreeId }) => {
    const { projectStoreDir } = await import("../paths.js");
    const store = projectStoreDir(worktreePath);
    await fs.mkdir(path.join(store, "sessions"), { recursive: true });
    await fs.mkdir(path.join(store, "events"), { recursive: true });
    await fs.writeFile(path.join(store, "sessions", "historical.json"), JSON.stringify({
      id: "historical", title: "Historical conversation", worktreeId,
      workingDirectory: worktreePath, createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(), status: "active", messages: [],
    }));
    await fs.writeFile(path.join(store, "events", "historical.jsonl"),
      JSON.stringify({ id: "event-1", sessionId: "historical", type: "user_message", timestamp: new Date().toISOString(), data: { text: "hello" } }) + "\n");
  }, async ({ baseUrl, worktreePath, projectId, worktreeId }) => {
    const res = await fetch(baseUrl, { method: "DELETE" });
    assert.equal(res.status, 200);
    // Directory should be gone (git worktree remove or fs.rm fallback).
    await assert.rejects(fs.stat(worktreePath), (err: unknown) => {
      assert.equal((err as NodeJS.ErrnoException).code, "ENOENT");
      return true;
    });
    const { getProjectWorktrees } = await import("../worktrees.js");
    // The default response hides removed worktrees from the normal
    // sidebar; the archive view opts in explicitly with
    // `{ includeRemoved: true }` so it can list the soft-archived
    // rows. Both shapes carry the same registry data.
    const removed = (await getProjectWorktrees(projectId, { includeRemoved: true }))
      .find((worktree) => worktree.id === worktreeId);
    assert.equal(removed?.presence, "removed");
    const { getSessions } = await import("../sessions.js");
    assert.equal((await getSessions(worktreePath))[0]?.id, "historical");
    const { projectStoreDir } = await import("../paths.js");
    assert.match(await fs.readFile(path.join(projectStoreDir(worktreePath), "events", "historical.jsonl"), "utf-8"), /hello/);

    // Session storage is keyed by path, so the removed name stays reserved.
    const reuse = await fetch(`http://127.0.0.1:${new URL(baseUrl).port}/api/projects/${projectId}/worktrees`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "issue-1" }),
    });
    assert.equal(reuse.status, 409);
    assert.match(((await reuse.json()) as { error: string }).error, /removed worktree/);
  });
});

test("DELETE with ?force=1 deletes a dirty worktree (archive runs first)", async () => {
  await withDeleteEnv(async ({ homeDir, projectPath, worktreePath }) => {
    // Make the worktree dirty.
    await fs.writeFile(path.join(worktreePath, "README.md"), "v1-edited\n");

    // Install an archive.sh that captures the dirty file by copying
    // it to a known sibling directory. This is the orchestrator's
    // recovery path for destructive deletions.
    const recoveryDir = path.join(homeDir, "recovery");
    await fs.mkdir(recoveryDir, { recursive: true });
    await fs.mkdir(path.join(projectPath, ".coding-orchestrator"), { recursive: true });
    const archiveScript = path.join(projectPath, ".coding-orchestrator", "archive.sh");
    await fs.writeFile(
      archiveScript,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        // WORKTREE_PATH is provided by `buildScriptEnv`. The
        // orchestrator doesn't expose HOME to project scripts (it
        // uses its own home), so we copy into the parent of
        // WORKTREE_PATH, which is the project root.
        `cp "${worktreePath}/README.md" "${recoveryDir}/archived-readme.md"`,
        "echo archived",
        "",
      ].join("\n"),
      { mode: 0o755 }
    );
  }, async ({ baseUrl, homeDir, worktreePath }) => {
    const res = await fetch(`${baseUrl}?force=1`, { method: "DELETE" });
    assert.equal(res.status, 200);

    // The archive script must have captured the dirty README before
    // the directory was destroyed.
    const archived = await fs.readFile(
      path.join(homeDir, "recovery", "archived-readme.md"),
      "utf-8"
    );
    assert.match(archived, /v1-edited/);

    // Worktree directory is gone.
    await assert.rejects(fs.stat(worktreePath));
  });
});

test("DELETE with ?force=1 refuses when the worktree is dirty but no archive.sh is configured", async () => {
  await withDeleteEnv(async ({ worktreePath }) => {
    await fs.writeFile(path.join(worktreePath, "README.md"), "v1-edited\n");
  }, async ({ baseUrl, worktreePath }) => {
    const res = await fetch(`${baseUrl}?force=1`, { method: "DELETE" });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: string };
    assert.match(body.error, /archive script/);

    // Directory survives — the gate refuses the destructive removal.
    const stat = await fs.stat(worktreePath);
    assert.ok(stat.isDirectory());
  });
});
/*
 * Issue #332 follow-ups from PR review.
 *
 * Two regressions we want to guard against:
 *
 *   (a) P1: when `git worktree remove` exits non-zero, the handler
 *       must NOT fall through to `fs.rm --recursive`. The previous
 *       behavior would silently destroy uncommitted changes that the
 *       user had every right to assume were protected.
 *
 *   (b) P2: Controller-owned files under `.coding-agent/` (setup.log,
 *       archive.log, focus sidecars) must not appear in the dirty
 *       list. Projects that don't gitignore `.coding-agent/` would
 *       otherwise see orchestrator bookkeeping as uncommitted user
 *       changes.
 */

/*
 * Issue #332 follow-ups from PR review.
 *
 * Two regressions we want to guard against:
 *
 *   (a) P1: when `git worktree remove` exits non-zero, the handler
 *       must NOT fall through to `fs.rm --recursive`. The previous
 *       behavior would silently destroy uncommitted changes that the
 *       user had every right to assume were protected.
 *
 *   (b) P2: Controller-owned files under `.coding-agent/` (setup.log,
 *       archive.log, focus sidecars) must not appear in the dirty
 *       list. Projects that don't gitignore `.coding-agent/` would
 *       otherwise see orchestrator bookkeeping as uncommitted user
 *       changes.
 */

test("DELETE leaves the worktree alone when git worktree remove fails (P1)", async () => {
  await withDeleteEnv(async ({ worktreePath }) => {
    // Fresh dirty file. The clean-tree `git worktree remove` will
    // refuse with exit 128 because the tree is no longer pristine.
    await fs.writeFile(path.join(worktreePath, "README.md"), "v1-edited\n");
  }, async ({ baseUrl, projectPath, worktreePath }) => {
    // No `?force=1` — the safe-by-default path. The handler must
    // report 409 rather than silently rm-ing the directory.
    const res = await fetch(baseUrl, { method: "DELETE" });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error?: string; dirtyFiles?: string[] };
    assert.match(body.error ?? "", /uncommitted changes/);

    // Directory survives. The orchestrator must not have done an
    // `fs.rm --recursive` after git's failure.
    const stat = await fs.stat(worktreePath);
    assert.ok(stat.isDirectory());
    const content = await fs.readFile(path.join(worktreePath, "README.md"), "utf-8");
    assert.match(content, /v1-edited/);

    // And the worktree must still be registered with git itself —
    // a half-removed worktree that's invisible to the UI but still
    // on disk would let the next "create worktree" call collide
    // with the orphaned directory.
    const gitOutput = await new Promise<string>((resolve, reject) => {
      const child = spawn("git", ["worktree", "list"], { cwd: projectPath });
      let out = "";
      child.stdout?.on("data", (d: Buffer) => {
        out += d.toString();
      });
      child.on("close", (code) =>
        code === 0 ? resolve(out) : reject(new Error(`git exit ${code}`)),
      );
      child.on("error", reject);
    });
    assert.match(gitOutput, new RegExp(escapeForRegex(worktreePath)));
  });
});

test("DELETE still removes the directory when ?force=1 is set and git succeeds", async () => {
  await withDeleteEnv(async () => {
    // Clean worktree.
  }, async ({ baseUrl, worktreePath }) => {
    const res = await fetch(`${baseUrl}?force=1`, { method: "DELETE" });
    assert.equal(res.status, 200);
    await assert.rejects(fs.stat(worktreePath));
  });
});

test("listDirtyFiles excludes Controller-owned files under .coding-agent/", async () => {
  await withDeleteEnv(
    async ({ worktreePath }) => {
      // Make the worktree dirty with a mix of user and Controller-owned
      // files. The project doesn't gitignore `.coding-agent/`, so git
      // will report everything as uncommitted.
      await fs.mkdir(path.join(worktreePath, ".coding-agent"), { recursive: true });
      await fs.writeFile(path.join(worktreePath, "user-note.txt"), "scratch\n");
      await fs.writeFile(
        path.join(worktreePath, ".coding-agent", "setup.log"),
        "controller wrote this\n",
      );
      await fs.writeFile(
        path.join(worktreePath, ".coding-agent", "archive.log"),
        "controller wrote this too\n",
      );
    },
    async ({ baseUrl }) => {
      const res = await fetch(baseUrl, { method: "DELETE" });
      assert.equal(res.status, 409);
      const body = (await res.json()) as { dirtyFiles: string[]; error: string };
      // User file is reported…
      assert.ok(
        body.dirtyFiles.includes("user-note.txt"),
        `expected user-note.txt in dirtyFiles, got: ${body.dirtyFiles.join(", ")}`,
      );
      // …but the Controller-owned files under `.coding-agent/` are
      // filtered out, including the directory itself if it appears as
      // an untracked entry.
      for (const file of body.dirtyFiles) {
        assert.ok(
          file !== ".coding-agent" && !file.startsWith(".coding-agent/"),
          `unexpected Controller-owned file in dirtyFiles: ${file}`,
        );
      }
    },
  );
});

function escapeForRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const runtimeUrl = JSON.stringify(new URL("../session-runtime.ts", import.meta.url).href);
const streamsUrl = JSON.stringify(new URL("../../routes/sessions.ts", import.meta.url).href);

async function otherController(code: string) {
  await promisify(execFile)(process.execPath, [
    "--import", "tsx", "--input-type=module", "--eval",
    `import assert from "node:assert/strict"; ${code}`,
  ], { timeout: 30_000 });
}

async function seedArchivedSession({ worktreePath }: Env) {
  const { projectStoreDir } = await import("../paths.js");
  const dir = path.join(projectStoreDir(worktreePath), "sessions");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "remote.json"), JSON.stringify({ id: "remote", status: "archived" }));
}

for (const external of [false, true]) {
  test(`a remote session lease blocks normal and forced ${external ? "external" : "managed"} removal`, async () => {
    await withDeleteEnv(async (env) => {
      await seedArchivedSession(env);
      if (external) {
        const registry = path.join(env.homeDir, "worktrees.json");
        const rows = JSON.parse(await fs.readFile(registry, "utf8"));
        rows[0].origin = "external";
        await fs.writeFile(registry, JSON.stringify(rows));
      }
    }, async ({ baseUrl, worktreePath }) => {
      await otherController(`
        import { claimSessionRunStart, releaseSessionRunLease, releaseSessionRunStart } from ${runtimeUrl};
        assert.ok(await claimSessionRunStart("remote"));
        releaseSessionRunStart("remote");
        for (const suffix of ["", "?force=1"]) {
          const response = await fetch(${JSON.stringify(baseUrl)} + suffix, { method: "DELETE" });
          assert.equal(response.status, 409);
          assert.deepEqual((await response.json()).activeSessionIds, ["remote"]);
        }
        await releaseSessionRunLease("remote");
      `);
      await fs.access(worktreePath);
      assert.equal((await fetch(baseUrl, { method: "DELETE" })).status, 200);
      if (external) await fs.access(worktreePath);
    });
  });
}

test("remote starts block forced removal before any session record exists", async () => {
  await withDeleteEnv(async () => {}, async ({ baseUrl, worktreeId }) => {
    await otherController(`
      import { claimWorktreeRun } from ${JSON.stringify(new URL("../run-leases.ts", import.meta.url).href)};
      import { claimSessionRunStart, releaseSessionRunLease, releaseSessionRunStart } from ${runtimeUrl};
      const id = ${JSON.stringify(worktreeId)};
      const release = await claimWorktreeRun(id);
      assert.ok(release);
      assert.ok(await claimSessionRunStart("pending", id));
      for (const expected of [["pending"], []]) {
        const response = await fetch(${JSON.stringify(baseUrl + "?force=1")}, { method: "DELETE" });
        assert.equal(response.status, 409);
        assert.deepEqual((await response.json()).activeSessionIds, expected);
        releaseSessionRunStart("pending");
        await releaseSessionRunLease("pending");
      }
      await release();
    `);
    assert.equal((await fetch(baseUrl, { method: "DELETE" })).status, 200);
  });
});

test("forced removal excludes first turns and resumes in another process throughout archive", async () => {
  await withDeleteEnv(async ({ projectPath, homeDir }) => {
    const scripts = path.join(projectPath, ".coding-orchestrator");
    await fs.mkdir(scripts);
    await fs.writeFile(path.join(scripts, "archive.sh"), `#!/bin/bash
touch "${homeDir}/started"
for i in {1..600}; do
  if test -f "${homeDir}/finish"; then exit 0; fi
  sleep 0.1
done
exit 1
`, { mode: 0o755 });
  }, async ({ homeDir, baseUrl, projectId, worktreeId }) => {
    const deletion = fetch(baseUrl + "?force=1", { method: "DELETE" });
    try {
      const deadline = Date.now() + 10_000;
      while (!await fs.stat(path.join(homeDir, "started")).catch(() => null)) {
        assert.ok(Date.now() < deadline, "archive did not start");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await otherController(`
        import { handleSessionStream, advanceSessionQueueFromConsumer } from ${streamsUrl};
        import { enqueue, listQueue } from ${JSON.stringify(new URL("../session-queue.ts", import.meta.url).href)};
        const worktreeId = ${JSON.stringify(worktreeId)};
        const message = await enqueue("queued", {
          text: "wait", visibleText: "wait", provider: "anita", model: "",
          mode: "default", attachmentIds: [], origin: "send",
        });
        await advanceSessionQueueFromConsumer(${JSON.stringify(projectId)}, worktreeId, "queued");
        assert.deepEqual((await listQueue("queued")).map(item => item.id), [message.id]);
        for (const resumeSessionId of [undefined, "remote"]) {
          const req = { params: { projectId: ${JSON.stringify(projectId)} }, query: { worktreeId, resumeSessionId } };
          let status;
          await handleSessionStream(req, { status(code) { status = code; return this; }, json() {} });
          assert.equal(status, 409);
        }
      `);
    } finally {
      await fs.writeFile(path.join(homeDir, "finish"), "");
      assert.equal((await deletion).status, 200);
    }
  });
});

test("stale session, worktree run and deletion leases allow removal", async () => {
  await withDeleteEnv(seedArchivedSession, async ({ baseUrl, homeDir, worktreeId }) => {
    const queues = path.join(homeDir, "queues");
    const dir = path.join(queues, "worktrees", worktreeId);
    const old = new Date(Date.now() - 60_000);
    for (const lease of [path.join(queues, "remote.run.lock"), path.join(dir, ".dead.run.lock"), path.join(dir, "delete.lock")]) {
      await fs.mkdir(lease, { recursive: true });
      await fs.utimes(lease, old, old);
    }
    assert.equal((await fetch(baseUrl, { method: "DELETE" })).status, 200);
  });
});

test("task rollback preserves a published checkout and branch under a remote first turn", async () => {
  await withDeleteEnv(async () => {}, async ({ projectId, projectPath, worktreeId, worktreePath }) => {
    const { getProject } = await import("../projects.js");
    const { getWorktree } = await import("../worktrees.js");
    const { claimWorktreeRun } = await import("../run-leases.js");
    const project = await getProject(projectId);
    const worktree = await getWorktree(projectId, worktreeId);
    assert.ok(project && worktree);

    const release = await claimWorktreeRun(worktreeId);
    assert.ok(release);
    try {
      await otherController(`
        import { rollbackWorktreeCreate } from ${JSON.stringify(new URL("../../routes/worktrees.ts", import.meta.url).href)};
        await rollbackWorktreeCreate(${JSON.stringify(project)}, ${JSON.stringify(worktree)}, true);
      `);
      await fs.access(path.join(worktreePath, "README.md"));
      await runGit(projectPath, ["show-ref", "--verify", "refs/heads/issue-1"]);
      assert.equal((await getWorktree(projectId, worktreeId))?.presence, "active");
    } finally {
      await release();
    }

    const { rollbackWorktreeCreate } = await import("../../routes/worktrees.js");
    await rollbackWorktreeCreate(project, worktree, true);
    await assert.rejects(fs.stat(worktreePath), { code: "ENOENT" });
    await assert.rejects(runGit(projectPath, ["show-ref", "--verify", "refs/heads/issue-1"]));
    assert.equal(await getWorktree(projectId, worktreeId, { includeRemoved: true }), null);
  });
});

test("task rollback excludes a remote start before git removes the checkout", async () => {
  await withDeleteEnv(async () => {}, async ({ homeDir, projectId, worktreeId, worktreePath }) => {
    const { rollbackWorktreeCreate } = await import("../../routes/worktrees.js");
    const { getProject } = await import("../projects.js");
    const { getWorktree } = await import("../worktrees.js");
    const project = await getProject(projectId);
    const worktree = await getWorktree(projectId, worktreeId);
    assert.ok(project && worktree);

    // Probe from another process at the destructive boundary, then delegate
    // to the real git. Check the result separately since rollback tolerates
    // git failures and can fall back to recursive removal.
    const result = path.join(homeDir, "start-status");
    const originalPath = process.env.PATH;
    await fs.writeFile(path.join(homeDir, "git"), `#!/bin/sh
export PATH="\${PATH#*:}"
if [ "$1 $2" = "worktree remove" ]; then
  "${process.execPath}" --import "${import.meta.resolve("tsx")}" --input-type=module > "${result}" <<'NODE'
import { handleSessionStream } from ${streamsUrl};
const req = { params: { projectId: ${JSON.stringify(projectId)} }, query: { worktreeId: ${JSON.stringify(worktreeId)} } };
await handleSessionStream(req, { status(code) { console.log(code); return this; }, json() {} });
NODE
fi
exec git "$@"
`, { mode: 0o755 });
    try {
      process.env.PATH = homeDir + path.delimiter + originalPath;
      await rollbackWorktreeCreate(project, worktree, true);
    } finally {
      process.env.PATH = originalPath;
    }
    assert.equal((await fs.readFile(result, "utf8")).trim(), "409");
    await assert.rejects(fs.stat(worktreePath), { code: "ENOENT" });
  });
});
