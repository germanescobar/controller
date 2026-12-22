/*
 * Tests for the Controller home migration (issue #564).
 *
 * Each case builds a disposable pre-223 home under a temp directory: a real
 * Git repository with a linked worktree inside `<home>/worktrees/`, the
 * worktree registry, a session store keyed by the checkout path, an event
 * log, a schedule created through the real schedules module, and a task.
 * The migration then runs against real Git, and the result is read back
 * through the same modules the server uses.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  HomeMigrationError,
  migrateControllerHome,
  planHomeMigration,
  rollbackControllerHome,
} from "../home-migration.js";
import { projectStoreDir, projectStoreDirName } from "../paths.js";
import { getAttachment, getSessions, getEvents, saveAttachment } from "../sessions.js";
import { createSchedule, listSchedules } from "../schedules.js";
import { tryAcquireSharedLoopOwner } from "../shared-loop-owner.js";

const PROJECT_ID = "project-1";
const ATTACHMENT_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

interface Fixture {
  root: string;
  repo: string;
  from: string;
  to: string;
  backup: string;
  oldCheckout: string;
  newCheckout: string;
  scheduleId: string;
  attachmentId: string;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
  });
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function withHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.CONTROLLER_HOME;
  process.env.CONTROLLER_HOME = home;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.CONTROLLER_HOME;
    else process.env.CONTROLLER_HOME = previous;
  }
}

async function makeFixture(): Promise<Fixture> {
  // realpath: macOS tmp lives behind /var -> /private/var and Git records
  // resolved paths in its backlinks.
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "home-migration-")));
  const repo = path.join(root, "repo");
  await fs.mkdir(repo);
  git(repo, "init", "-q", "-b", "main");
  await fs.writeFile(path.join(repo, "README.md"), "fixture\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");

  const from = path.join(root, "coding-orchestrator");
  const to = path.join(root, "Library", "Application Support", "Controller");
  const oldCheckout = path.join(from, "worktrees", PROJECT_ID, "feature");
  const newCheckout = path.join(to, "worktrees", PROJECT_ID, "feature");
  await fs.mkdir(path.dirname(oldCheckout), { recursive: true });
  git(repo, "worktree", "add", "-q", "-b", "feature", oldCheckout);

  const createdAt = "2026-01-01T00:00:00.000Z";
  await writeJson(path.join(from, "projects.json"), [{ id: PROJECT_ID, name: "Repo", path: repo, createdAt }]);
  await writeJson(path.join(from, "worktrees.json"), [
    { id: "wt-main", projectId: PROJECT_ID, name: "main", path: repo, isMain: true, createdAt },
    { id: "wt-feature", projectId: PROJECT_ID, name: "feature", path: oldCheckout, isMain: false, createdAt },
  ]);

  const session = (id: string, workingDirectory: string, worktreeId: string) => ({
    id,
    title: id,
    workingDirectory,
    worktreeId,
    provider: "claude",
    mode: "default",
    messages: [],
    createdAt,
    lastActiveAt: createdAt,
    status: "active",
  });
  const featureStore = path.join(from, "projects", projectStoreDirName(oldCheckout));
  await writeJson(path.join(featureStore, "sessions", "s-feature.json"), session("s-feature", oldCheckout, "wt-feature"));
  await fs.mkdir(path.join(featureStore, "events"), { recursive: true });
  await fs.writeFile(
    path.join(featureStore, "events", "s-feature.jsonl"),
    `${JSON.stringify({ id: "e1", sessionId: "s-feature", type: "message", timestamp: createdAt, data: { text: `cwd is ${oldCheckout}` } })}\n`
  );
  const mainStore = path.join(from, "projects", projectStoreDirName(repo));
  await writeJson(path.join(mainStore, "sessions", "s-main.json"), session("s-main", repo, "wt-main"));

  // Uploaded image: metadata records the absolute payload path, which
  // embeds both the home and the store key.
  await withHome(from, () =>
    saveAttachment(
      oldCheckout,
      { id: "att-1", name: "image.png", mimeType: "image/png", size: 4, path: "", isImage: true, createdAt },
      ATTACHMENT_BYTES
    )
  );
  const schedule = await withHome(from, () =>
    createSchedule(oldCheckout, PROJECT_ID, {
      worktreeId: "wt-feature",
      prompt: "nightly",
      cron: "0 3 * * *",
      timezone: "UTC",
      source: "user",
    })
  );
  await writeJson(path.join(from, "tasks", "task-1.json"), {
    id: "task-1",
    projectId: PROJECT_ID,
    worktreeId: "wt-feature",
    sessionIds: ["s-feature"],
    title: "Task",
    description: "Edit files",
  });

  return {
    root,
    repo,
    from,
    to,
    backup: path.join(root, "backup"),
    oldCheckout,
    newCheckout,
    scheduleId: schedule.id,
    attachmentId: "att-1",
  };
}

/** Every file under `dir` with its contents, for byte-for-byte comparison. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (current: string) => {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) out[path.relative(dir, full)] = (await fs.readFile(full)).toString("base64");
    }
  };
  await walk(dir);
  return out;
}

function worktreeList(repo: string): string {
  return git(repo, "worktree", "list", "--porcelain");
}

test("migration preserves Git backlinks, registry paths, sessions, and schedules", async () => {
  const fx = await makeFixture();
  try {
    const result = await migrateControllerHome({ from: fx.from, to: fx.to, backupDir: fx.backup });
    assert.equal(result.manifest?.status, "applied");

    await assert.rejects(fs.access(fx.from), "old home is gone");

    // Git: the linked checkout is registered at its new path and not prunable.
    const list = worktreeList(fx.repo);
    assert.match(list, new RegExp(`worktree ${escape(fx.newCheckout)}\\n`));
    assert.doesNotMatch(list, /prunable/);
    assert.doesNotMatch(list, new RegExp(escape(fx.oldCheckout)));
    assert.equal(git(fx.newCheckout, "rev-parse", "--abbrev-ref", "HEAD").trim(), "feature");

    // Registry: the linked worktree path moved; the main checkout did not.
    const registry = JSON.parse(await fs.readFile(path.join(fx.to, "worktrees.json"), "utf-8"));
    assert.deepEqual(registry.map((w: { path: string }) => w.path), [fx.repo, fx.newCheckout]);

    await withHome(fx.to, async () => {
      // Sessions: the store is keyed by the new path and keeps its history.
      const sessions = await getSessions(fx.newCheckout);
      assert.deepEqual(sessions.map((s) => [s.id, s.workingDirectory]), [["s-feature", fx.newCheckout]]);
      const events = await getEvents(fx.newCheckout, "s-feature");
      assert.equal(events.length, 1);
      assert.match(JSON.stringify(events[0]), new RegExp(escape(fx.oldCheckout)), "event history is untouched");
      assert.deepEqual((await getSessions(fx.repo)).map((s) => s.id), ["s-main"]);
      assert.equal(path.basename(projectStoreDir(fx.repo)), projectStoreDirName(fx.repo));

      // Schedules: found through the new checkout path.
      // Attachments: metadata follows the home and the store re-key; the
      // payload bytes are unchanged and readable through the stored path.
      const attachment = await getAttachment(fx.newCheckout, fx.attachmentId);
      assert.ok(attachment);
      assert.equal(
        attachment.path,
        path.join(projectStoreDir(fx.newCheckout), "attachments", fx.attachmentId, "image.png")
      );
      assert.deepEqual(await fs.readFile(attachment.path), ATTACHMENT_BYTES);

      const schedules = await listSchedules(fx.newCheckout);
      assert.deepEqual(schedules.map((s) => s.id), [fx.scheduleId]);
    });

    // Nothing remains under the old store key.
    await assert.rejects(fs.access(path.join(fx.to, "projects", projectStoreDirName(fx.oldCheckout))));
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("rollback restores the original home, stores, and Git backlinks exactly", async () => {
  const fx = await makeFixture();
  try {
    const before = await snapshot(fx.from);
    const listBefore = worktreeList(fx.repo);
    await migrateControllerHome({ from: fx.from, to: fx.to, backupDir: fx.backup });

    const manifest = await rollbackControllerHome(fx.backup);
    assert.equal(manifest.status, "rolled-back");
    await assert.rejects(fs.access(fx.to), "new home is gone");
    assert.deepEqual(await snapshot(fx.from), before);
    const restored = await withHome(fx.from, () => getAttachment(fx.oldCheckout, fx.attachmentId));
    assert.ok(restored && restored.path.startsWith(fx.from + path.sep));
    assert.deepEqual(await fs.readFile(restored.path), ATTACHMENT_BYTES);
    assert.equal(worktreeList(fx.repo), listBefore);
    assert.doesNotMatch(worktreeList(fx.repo), /prunable/);

    // Rolling back twice is a no-op.
    assert.equal((await rollbackControllerHome(fx.backup)).status, "rolled-back");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("a failed Git repair rolls the whole migration back", async () => {
  const fx = await makeFixture();
  try {
    const before = await snapshot(fx.from);
    const listBefore = worktreeList(fx.repo);
    await assert.rejects(
      migrateControllerHome({
        from: fx.from,
        to: fx.to,
        backupDir: fx.backup,
        git: async () => {
          throw new Error("git exploded");
        },
      }),
      /git exploded/
    );
    await assert.rejects(fs.access(fx.to));
    assert.deepEqual(await snapshot(fx.from), before);
    assert.equal(worktreeList(fx.repo), listBefore);
    const manifest = JSON.parse(await fs.readFile(path.join(fx.backup, "manifest.json"), "utf-8"));
    assert.equal(manifest.status, "rolled-back");
    assert.equal(manifest.error, "git exploded");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("rollback refuses to overwrite records edited after the migration unless forced", async () => {
  const fx = await makeFixture();
  try {
    await migrateControllerHome({ from: fx.from, to: fx.to, backupDir: fx.backup });
    const registryFile = path.join(fx.to, "worktrees.json");
    await fs.writeFile(registryFile, "[]\n");
    await assert.rejects(rollbackControllerHome(fx.backup), /worktrees\.json/);
    await fs.access(fx.to);

    await rollbackControllerHome(fx.backup, { force: true });
    const registry = JSON.parse(await fs.readFile(path.join(fx.from, "worktrees.json"), "utf-8"));
    assert.equal(registry[1].path, fx.oldCheckout);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("dry run reports the plan without touching disk", async () => {
  const fx = await makeFixture();
  try {
    const before = await snapshot(fx.from);
    const result = await migrateControllerHome({ from: fx.from, to: fx.to, backupDir: fx.backup, dryRun: true });
    assert.equal(result.manifest, null);
    assert.deepEqual(
      result.plan.storeRenames.map((r) => [r.from, r.to]),
      [[projectStoreDirName(fx.oldCheckout), projectStoreDirName(fx.newCheckout)]]
    );
    assert.deepEqual(result.plan.linkedCheckouts.map((c) => c.relativePath), [path.join("worktrees", PROJECT_ID, "feature")]);
    assert.ok(result.plan.rewrittenFiles.some((f) => f.path === "worktrees.json"));
    assert.ok(!result.plan.rewrittenFiles.some((f) => f.path.endsWith(".jsonl")));
    assert.deepEqual(await snapshot(fx.from), before);
    await assert.rejects(fs.access(fx.to));
    await assert.rejects(fs.access(fx.backup));
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("refuses unsafe destinations and a running Controller", async () => {
  const fx = await makeFixture();
  try {
    await fs.mkdir(fx.to, { recursive: true });
    await assert.rejects(migrateControllerHome({ from: fx.from, to: fx.to, backupDir: fx.backup }), HomeMigrationError);
    await fs.rm(fx.to, { recursive: true });

    await assert.rejects(
      planHomeMigration({ from: fx.from, to: path.join(fx.from, "nested"), backupDir: fx.backup }),
      HomeMigrationError
    );
    await assert.rejects(
      planHomeMigration({ from: fx.from, to: fx.to, backupDir: path.join(fx.from, "backup") }),
      HomeMigrationError
    );

    const release = await tryAcquireSharedLoopOwner(fx.from, () => {});
    assert.ok(release);
    try {
      await assert.rejects(
        migrateControllerHome({ from: fx.from, to: fx.to, backupDir: fx.backup }),
        /Controller server is running/
      );
    } finally {
      await release();
    }
    await assert.rejects(fs.access(fx.to));
    await assert.rejects(fs.access(fx.backup));
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("forced rollback restores records deleted after the migration", async () => {
  const fx = await makeFixture();
  try {
    const before = await snapshot(fx.from);
    await migrateControllerHome({ from: fx.from, to: fx.to, backupDir: fx.backup });
    // A top-level registry and a record inside a re-keyed store.
    await fs.rm(path.join(fx.to, "worktrees.json"));
    const newStore = path.join(fx.to, "projects", projectStoreDirName(fx.newCheckout));
    await fs.rm(path.join(newStore, "sessions", "s-feature.json"));

    await assert.rejects(rollbackControllerHome(fx.backup), /worktrees\.json/);
    await rollbackControllerHome(fx.backup, { force: true });
    assert.deepEqual(await snapshot(fx.from), before);
    await withHome(fx.from, async () => {
      assert.deepEqual((await getSessions(fx.oldCheckout)).map((s) => s.workingDirectory), [fx.oldCheckout]);
    });
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("refuses, without changes, a home holding a main repository with linked worktrees", async () => {
  const fx = await makeFixture();
  try {
    // A repository inside the home whose linked worktree is also inside it:
    // moving the home breaks the link in both directions.
    const innerRepo = path.join(fx.from, "worktrees", PROJECT_ID, "inner");
    await fs.mkdir(innerRepo);
    git(innerRepo, "init", "-q", "-b", "main");
    await fs.writeFile(path.join(innerRepo, "a.txt"), "a\n");
    git(innerRepo, "add", ".");
    git(innerRepo, "commit", "-q", "-m", "init");
    const innerLinked = path.join(fx.from, "worktrees", PROJECT_ID, "inner-feature");
    git(innerRepo, "worktree", "add", "-q", "-b", "feature", innerLinked);
    const before = await snapshot(fx.from);

    for (const dryRun of [true, false]) {
      await assert.rejects(
        migrateControllerHome({ from: fx.from, to: fx.to, backupDir: fx.backup, dryRun }),
        (error: unknown) =>
          error instanceof HomeMigrationError &&
          error.message.includes(`${innerRepo} is a main repository with linked worktrees`) &&
          error.message.includes(`${innerLinked} is linked to a repository inside the home`) &&
          error.message.includes(`CONTROLLER_HOME=${fx.from}`)
      );
    }
    assert.deepEqual(await snapshot(fx.from), before);
    await assert.rejects(fs.access(fx.to));
    await assert.rejects(fs.access(fx.backup));
    assert.doesNotMatch(git(innerRepo, "worktree", "list", "--porcelain"), /prunable/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("refuses, without changes, a linked checkout with initialized submodules", async () => {
  const fx = await makeFixture();
  try {
    const subSource = path.join(fx.root, "sub-source");
    await fs.mkdir(subSource);
    git(subSource, "init", "-q", "-b", "main");
    await fs.writeFile(path.join(subSource, "s.txt"), "s\n");
    git(subSource, "add", ".");
    git(subSource, "commit", "-q", "-m", "init");
    // Initialized inside the linked checkout: its Git data lives under the
    // main repo's per-worktree admin dir, reached by a relative path.
    git(fx.oldCheckout, "-c", "protocol.file.allow=always", "submodule", "add", "-q", subSource, "sub");
    const submodule = path.join(fx.oldCheckout, "sub");
    assert.match(await fs.readFile(path.join(submodule, ".git"), "utf-8"), /^gitdir: \.\./);
    const before = await snapshot(fx.from);

    // fx.to is deeper than fx.from, so the relative pointer would break.
    for (const dryRun of [true, false]) {
      await assert.rejects(
        migrateControllerHome({ from: fx.from, to: fx.to, backupDir: fx.backup, dryRun }),
        (error: unknown) =>
          error instanceof HomeMigrationError &&
          error.message.includes(`${fx.oldCheckout} has initialized submodules`) &&
          error.message.includes(`CONTROLLER_HOME=${fx.from}`)
      );
    }
    assert.deepEqual(await snapshot(fx.from), before);
    await assert.rejects(fs.access(fx.to));
    await assert.rejects(fs.access(fx.backup));
    // The source checkout and its submodule still work.
    git(fx.oldCheckout, "status", "--short");
    assert.equal(git(submodule, "rev-parse", "--show-toplevel").trim(), submodule);
    assert.doesNotMatch(worktreeList(fx.repo), /prunable/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("a standalone repository inside the home moves without refusal", async () => {
  const fx = await makeFixture();
  try {
    const standalone = path.join(fx.from, "worktrees", PROJECT_ID, "standalone");
    await fs.mkdir(standalone);
    git(standalone, "init", "-q", "-b", "main");
    await fs.writeFile(path.join(standalone, "a.txt"), "a\n");
    git(standalone, "add", ".");
    git(standalone, "commit", "-q", "-m", "init");

    await migrateControllerHome({ from: fx.from, to: fx.to, backupDir: fx.backup });
    const moved = path.join(fx.to, "worktrees", PROJECT_ID, "standalone");
    assert.equal(git(moved, "rev-parse", "--show-toplevel").trim(), moved);
    assert.doesNotMatch(worktreeList(fx.repo), /prunable/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

function escape(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
