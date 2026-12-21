import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import {
  appendEvent,
  archiveSession,
  getSession,
  getSessionSummaries,
  saveSession,
  updateSessionTitle,
  updateSessionActivity,
  createUnstartedSession,
  type SessionState,
} from "../sessions.js";
import { InvalidIdError, projectStoreDir } from "../paths.js";

/*
 * Runs `run` against a fresh temp project directory and an isolated
 * Controller home (`CONTROLLER_HOME`), so session stores never leak
 * between tests or into the real user directory.
 */
function withTempProject(run: (projectPath: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sessions-"));
  const home = mkdtempSync(path.join(os.tmpdir(), "orch-home-"));
  const prevHome = process.env.CONTROLLER_HOME;
  process.env.CONTROLLER_HOME = home;
  return run(dir).finally(() => {
    if (prevHome === undefined) delete process.env.CONTROLLER_HOME;
    else process.env.CONTROLLER_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
}

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    id: overrides.id ?? "session-1",
    workingDirectory: "/tmp/proj",
    model: "test-model",
    messages: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    lastActiveAt: "2026-01-01T00:00:00.000Z",
    status: "active",
    ...overrides,
  };
}

test("session and event storage lives under the Controller home, not the project tree", async () => {
  // The `anita` CLI falls back to writing its own session storage into a
  // project-local `.coding-agent/`. If Controller wrote there too, every
  // transcript event would be recorded twice. Storage must stay under the
  // Controller home so the namespaces never overlap.
  await withTempProject(async (projectPath) => {
    await saveSession(projectPath, makeSession());
    await appendEvent(projectPath, "session-1", {
      id: "evt-1",
      sessionId: "session-1",
      timestamp: "2026-01-01T00:00:00.000Z",
      type: "assistant_response",
      data: { content: [{ type: "text", text: "hi" }] },
    });

    const store = projectStoreDir(projectPath);
    assert.ok(
      store.startsWith(process.env.CONTROLLER_HOME!),
      "store must live under the Controller home"
    );
    assert.ok(
      !existsSync(path.join(projectPath, ".coding-agent")),
      "Controller must not write into the project-local .coding-agent/"
    );
    assert.ok(
      existsSync(path.join(store, "sessions", "session-1.json")),
      "session file must land in the Controller-home store"
    );
    assert.ok(
      existsSync(path.join(store, "events", "session-1.jsonl")),
      "event file must land in the Controller-home store"
    );
  });
});

test("updateSessionTitle sets a trimmed title", async () => {
  await withTempProject(async (projectPath) => {
    await saveSession(projectPath, makeSession());
    const updated = await updateSessionTitle(projectPath, "session-1", "  My title  ");
    assert.equal(updated?.title, "My title");
    const persisted = await getSession(projectPath, "session-1");
    assert.equal(persisted?.title, "My title");
  });
});

test("updateSessionTitle clears the title when given a blank string", async () => {
  await withTempProject(async (projectPath) => {
    await saveSession(projectPath, makeSession({ title: "Existing" }));
    const updated = await updateSessionTitle(projectPath, "session-1", "   ");
    assert.equal(updated?.title, undefined);
  });
});

test("updateSessionTitle returns null for unknown session", async () => {
  await withTempProject(async (projectPath) => {
    const updated = await updateSessionTitle(projectPath, "does-not-exist", "x");
    assert.equal(updated, null);
  });
});

test("getSessionSummaries strips the transcript but keeps metadata", async () => {
  // The sidebar endpoint must not ship conversation transcripts:
  // they dominate the payload (tens of MB across many sessions). The summary
  // is built from an allowlist, so it must also drop undeclared transcript
  // fields that providers persist alongside `messages` (e.g.
  // `conversationItems`), not just the declared one.
  await withTempProject(async (projectPath) => {
    const heavy = {
      ...makeSession({
        id: "session-heavy",
        title: "Heavy session",
        provider: "codex",
        messages: [{ role: "user", content: "x".repeat(10_000) }],
      }),
      // Undeclared provider field that lives in the persisted JSON.
      conversationItems: [{ text: "y".repeat(10_000) }],
    } as SessionState;
    await saveSession(projectPath, heavy);

    const [summary] = await getSessionSummaries(projectPath);
    assert.ok(summary, "summary should be returned");
    assert.equal(summary.id, "session-heavy");
    assert.equal(summary.title, "Heavy session");
    assert.equal(summary.provider, "codex");
    assert.equal(
      Object.hasOwn(summary, "messages"),
      false,
      "messages must be stripped from the summary"
    );
    assert.equal(
      Object.hasOwn(summary, "conversationItems"),
      false,
      "undeclared transcript fields must be stripped too"
    );
  });
});

test("getSessionSummaries surfaces parentId (issue #353)", async () => {
  // The CLI's `sessions list --parent <id>` filter reads parentId from
  // the JSON shape returned by `GET /api/projects/:id/sessions`. The
  // session file already persists parentId, but the explicit summary
  // allowlist in `getSessionSummaries` had silently dropped it before
  // the PR #354 review caught it. This regression test guards against
  // the field being dropped from the allowlist again.
  await withTempProject(async (projectPath) => {
    // `makeSession` doesn't model the optional `parentId` field
    // (it was added after the helper), so spread it in here.
    await saveSession(projectPath, {
      ...makeSession({ id: "session-child", provider: "codex" }),
      parentId: "session-parent",
    } as SessionState);

    const [summary] = await getSessionSummaries(projectPath);
    assert.ok(summary, "summary should be returned");
    assert.equal(
      summary.parentId,
      "session-parent",
      "parentId should round-trip through the summary allowlist"
    );
  });
});

// Regression tests for the PR #142 review comment: `getSession`,
// `archiveSession`, and `updateSessionTitle` must keep treating a
// malformed (or transiently empty/partial) session file as a
// missing session, not as an unhandled exception. For legacy
// resumed sessions the agent still co-writes
// `.coding-agent/sessions/<id>.json` via its `.coding-agent/`
// fallback (see #165), and a reader can race the writer.

function writeSessionFile(
  projectPath: string,
  sessionId: string,
  body: string
): void {
  const sessionsDir = path.join(projectStoreDir(projectPath), "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(path.join(sessionsDir, `${sessionId}.json`), body);
}

test("getSession returns null for a malformed session file (PR #142 review)", async () => {
  await withTempProject(async (projectPath) => {
    writeSessionFile(projectPath, "session-1", "{ not valid json");
    const session = await getSession(projectPath, "session-1");
    assert.equal(session, null, "malformed file must be treated as a missing session");
  });
});

test("getSession returns null for a transiently empty session file (PR #142 review)", async () => {
  await withTempProject(async (projectPath) => {
    writeSessionFile(projectPath, "session-1", "");
    const session = await getSession(projectPath, "session-1");
    assert.equal(session, null, "empty file must be treated as a missing session");
  });
});

test("archiveSession returns false for a malformed session file (PR #142 review)", async () => {
  await withTempProject(async (projectPath) => {
    writeSessionFile(projectPath, "session-1", "{ not valid json");
    const ok = await archiveSession(projectPath, "session-1");
    assert.equal(ok, false, "archiving a malformed file must report failure, not throw");
  });
});

test("updateSessionTitle returns null for a malformed session file (PR #142 review)", async () => {
  await withTempProject(async (projectPath) => {
    writeSessionFile(projectPath, "session-1", "{ not valid json");
    const updated = await updateSessionTitle(projectPath, "session-1", "new title");
    assert.equal(updated, null, "title update on a malformed file must report failure, not throw");
  });
});

test("session file accessors reject traversal ids without touching files outside the store (issue #453)", async () => {
  await withTempProject(async (projectPath) => {
    // The sessions dir is `<home>/projects/<key>/sessions`, so three `..`
    // segments land on `<home>/decoy.json`.
    const home = process.env.CONTROLLER_HOME as string;
    const decoy = path.join(home, "decoy.json");
    const original = JSON.stringify(makeSession({ id: "decoy" }));
    writeFileSync(decoy, original);

    await assert.rejects(getSession(projectPath, "../../../decoy"), InvalidIdError);
    await assert.rejects(archiveSession(projectPath, "../../../decoy"), InvalidIdError);
    await assert.rejects(updateSessionTitle(projectPath, "../../../decoy", "pwned"), InvalidIdError);
    assert.equal(readFileSync(decoy, "utf-8"), original);
  });
});

function stageRename(projectPath: string) {
  return spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import fs from "node:fs/promises";
    import { once } from "node:events";
    import { updateSessionTitle } from ${JSON.stringify(new URL("../sessions.ts", import.meta.url).href)};
    const rename = fs.rename;
    fs.rename = async (...args) => {
      if (!String(args[1]).endsWith(".json")) return rename(...args);
      process.stdout.write("staged");
      await once(process.stdin, "data");
      process.stdin.pause();
      await rename(...args);
    };
    await updateSessionTitle(process.argv[1], "session-1", "Renamed");
  `, projectPath], { stdio: ["pipe", "pipe", "inherit"] });
}

test("a stale claim with a reused live PID cannot block metadata updates", async () => {
  await withTempProject(async (projectPath) => {
    const session = makeSession();
    await saveSession(projectPath, session);
    // Simulate a crash followed by PID reuse. This process is alive but
    // does not hold the lock left by the former owner.
    const claim = path.join(projectStoreDir(projectPath), "sessions",
      session.id + ".json.metadata-lock", process.pid + "-old-owner");
    await fs.mkdir(claim, { recursive: true });
    await updateSessionTitle(projectPath, session.id, "Recovered");
    assert.equal((await getSession(projectPath, session.id))?.title, "Recovered");
  });
});

test("a stopped writer retains ownership past the old ten-second lease", {
  skip: process.platform === "win32", timeout: 30000,
}, async () => {
  await withTempProject(async (projectPath) => {
    const session = makeSession({ title: "Original" });
    await saveSession(projectPath, session);
    const child = stageRename(projectPath);
    const exited = once(child, "exit");
    try {
      const [stage] = await Promise.race([once(child.stdout, "data"), exited]);
      assert.equal(String(stage), "staged");
      child.kill("SIGSTOP");
      await new Promise((resolve) => setTimeout(resolve, 10500));
      const archive = archiveSession(projectPath, session.id);
      const during = await Promise.race([
        archive,
        new Promise((resolve) => setTimeout(() => resolve("waiting"), 300)),
      ]);
      child.stdin.end("continue");
      child.kill("SIGCONT");
      const [archived, [code]] = await Promise.all([archive, exited]);
      const saved = await getSession(projectPath, session.id);
      assert.equal(saved?.status, "archived");
      assert.equal(saved?.title, "Renamed");
      assert.equal(during, "waiting");
      assert.equal(archived, true);
      assert.equal(code, 0);
    } finally {
      child.kill("SIGKILL");
    }
  });
});

test("another process can recover the session after a writer dies before rename", async () => {
  await withTempProject(async (projectPath) => {
    const session = makeSession({ title: "Original" });
    await saveSession(projectPath, session);
    const child = stageRename(projectPath);
    const exited = once(child, "exit");
    try {
      const [stage] = await Promise.race([once(child.stdout, "data"), exited]);
      assert.equal(String(stage), "staged");
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
    assert.equal(await archiveSession(projectPath, session.id), true);
    assert.deepEqual(await getSession(projectPath, session.id), { ...session, status: "archived" });
  });
});

test("a rename in another process serializes with resume, activity and archive", { timeout: 15000 }, async () => {
  await withTempProject(async (projectPath) => {
    const original = {
      ...makeSession({
        title: "Original", parentId: "parent", agentInactivityTimeoutMs: 9000,
        unstarted: true, coordinatorHandoff: "first turn only", provider: "codex",
        messages: [{ role: "user", content: "keep" }],
      }),
      conversationItems: [{ opaque: { key: "provider data" } }],
    };
    await saveSession(projectPath, original);

    const child = stageRename(projectPath);
    const exited = once(child, "exit");
    try {
      const staged = await Promise.race([once(child.stdout, "data"), exited]);
      assert.equal(String(staged[0]), "staged");
      const writes = Promise.all([
        saveSession(projectPath, makeSession({
          title: "Stale", providerThreadId: "thread", model: "new", parentId: "wrong",
          duplicates: [],
        })),
        archiveSession(projectPath, original.id),
        updateSessionActivity(projectPath, original.id),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const during = await getSession(projectPath, original.id);
      child.stdin.end("continue");
      const [[, archived], [code]] = await Promise.all([writes, exited]);
      assert.equal(code, 0);
      assert.equal(archived, true);
      assert.deepEqual(during, original);
      const saved = await getSession(projectPath, original.id);
      assert.ok(saved);
      assert.notEqual(saved.lastActiveAt, original.lastActiveAt);
      const { unstarted, coordinatorHandoff, ...rest } = original;
      assert.deepEqual(saved, {
        ...rest, title: "Renamed", status: "archived", model: "new",
        providerThreadId: "thread", lastActiveAt: saved.lastActiveAt,
      });
    } finally {
      child.kill();
    }
  });
});

test("resume preserves a cleared title, archive status and provider thread", async () => {
  await withTempProject(async (projectPath) => {
    const stale = makeSession({ title: "Old title" });
    const lastActiveAt = "2026-02-01T00:00:00.000Z";
    await saveSession(projectPath, { ...stale, providerThreadId: "thread", lastActiveAt, mode: "plan" });
    await updateSessionTitle(projectPath, stale.id, " ");
    await archiveSession(projectPath, stale.id);
    await saveSession(projectPath, { ...stale, model: "changed" });
    const saved = await getSession(projectPath, stale.id);
    assert.equal(saved?.title, undefined);
    assert.equal(saved?.status, "archived");
    assert.equal(saved?.providerThreadId, "thread");
    assert.equal(saved?.model, "changed");
    assert.equal(saved?.lastActiveAt, lastActiveAt);
    assert.equal(saved?.mode, "plan");
  });
});

test("failed replacement leaves the previous session intact and releases the lock", async (t) => {
  await withTempProject(async (projectPath) => {
    const original = makeSession({ title: "Intact" });
    await saveSession(projectPath, original);
    const dir = path.join(projectStoreDir(projectPath), "sessions");
    const realRename = fs.rename;
    const rename = t.mock.method(fs, "rename", async (from: string, to: string) => {
      if (to.endsWith(".json")) throw new Error("rename failed");
      await realRename(from, to);
    });
    await assert.rejects(updateSessionTitle(projectPath, original.id, "Lost"), /rename failed/);
    await assert.rejects(archiveSession(projectPath, original.id), /rename failed/);
    await assert.rejects(createUnstartedSession(
      { id: "wt", path: projectPath }, "Replacement", undefined, original.id
    ), /rename failed/);
    rename.mock.restore();
    assert.deepEqual(await fs.readdir(dir), ["session-1.json"]);
    assert.deepEqual(await getSession(projectPath, original.id), original);
    assert.equal((await updateSessionTitle(projectPath, original.id, "Retry"))?.title, "Retry");
  });
});

test("resume refuses to replace unreadable metadata with a fresh session", async () => {
  await withTempProject(async (projectPath) => {
    writeSessionFile(projectPath, "session-1", "{");
    await assert.rejects(saveSession(projectPath, makeSession()), /Failed to parse/);
    assert.equal(readFileSync(path.join(projectStoreDir(projectPath), "sessions", "session-1.json"), "utf8"), "{");
  });
});

test("a partial write cannot truncate the live session or publish a new one", async (t) => {
  await withTempProject(async (projectPath) => {
    const original = makeSession();
    await saveSession(projectPath, original);
    const writeFile = fs.writeFile;
    const failure = t.mock.method(fs, "writeFile", async (file: string) => {
      await writeFile(file, "{");
      throw new Error("disk full");
    });
    await assert.rejects(saveSession(projectPath, { ...original, model: "new" }), /disk full/);
    await assert.rejects(saveSession(projectPath, makeSession({ id: "new" })), /disk full/);
    failure.mock.restore();
    assert.deepEqual(await getSession(projectPath, original.id), original);
    assert.deepEqual(await fs.readdir(path.join(projectStoreDir(projectPath), "sessions")), ["session-1.json"]);
  });
});
