import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { withTaskFixture, plantSession, type Fixture } from "./task-fixtures.js";
import { subscribeProjectEvents, type ProjectEvent } from "../events.js";
import { getSession, readEventHistory } from "../sessions.js";
import { getWorktree } from "../worktrees.js";
import { projectStoreDir } from "../paths.js";
import { findTaskBySessionId } from "../tasks.js";
import { enqueue, listQueue, type QueuedMessage } from "../session-queue.js";
import { getSessionRuntime, markSessionInactive } from "../session-runtime.js";
import {
  acknowledgeTurnDispatch,
  attachedTurn,
  createSessionStartPersistence,
  headlessTurn,
  turnOrigin,
  turnSubmissionId,
  type SessionStartSetup,
  type TurnContext,
} from "../session-turn.js";

const WORKTREES = [
  { id: "main", name: "main", isMain: true },
  { id: "wt-1", name: "feature", isMain: false },
];

async function setupFor(
  fixture: Fixture,
  worktreeId: string,
  overrides: Partial<SessionStartSetup> & { turn?: TurnContext } = {},
): Promise<SessionStartSetup> {
  const worktree = await getWorktree(fixture.projectId, worktreeId);
  assert.ok(worktree);
  return {
    turn: attachedTurn(),
    projectId: fixture.projectId,
    worktree,
    provider: "claude",
    historyText: "Fix the bug",
    attachments: [],
    record: { title: "Fix the bug", model: "sonnet", mode: "default" },
    isCoordinator: () => false,
    ...overrides,
  };
}

function captureEvents() {
  const seen: ProjectEvent[] = [];
  const stop = subscribeProjectEvents((event) => seen.push(event));
  return { seen, stop };
}

async function userMessages(fixture: Fixture, worktreeId: string, sessionId: string) {
  const { events } = await readEventHistory(fixture.worktreePath(worktreeId), sessionId);
  return events.filter((event) => event.type === "user_message");
}

test("a new session records the message once, joins a task and notifies the sidebar", async () => {
  await withTaskFixture(WORKTREES, async (fixture) => {
    const events = captureEvents();
    const start = createSessionStartPersistence(await setupFor(fixture, "wt-1", {
      record: { title: "Fix the bug", parentId: "parent-1", model: "sonnet", mode: "default", agentInactivityTimeoutMs: 60_000 },
    }));
    try {
      await start.persist("new-1");
      // A later persist in the same turn (e.g. run.started after an early
      // resume persist) must not duplicate the transcript entry.
      await start.persist("new-1");
    } finally {
      events.stop();
      markSessionInactive("new-1");
    }
    assert.equal(start.userMessageWritten, true);
    const session = await getSession(fixture.worktreePath("wt-1"), "new-1");
    assert.equal(session?.title, "Fix the bug");
    assert.equal(session?.parentId, "parent-1");
    assert.equal(session?.provider, "claude");
    assert.equal(session?.agentInactivityTimeoutMs, 60_000);
    const messages = await userMessages(fixture, "wt-1", "new-1");
    assert.equal(messages.length, 1);
    assert.equal(messages[0].data.origin, "user");
    assert.equal(messages[0].data.text, "Fix the bug");
    assert.ok(await findTaskBySessionId("new-1"), "a feature-worktree session joins the worktree task");
    assert.equal(events.seen.filter((event) => event.type === "session_added").length, 1);
  });
});

test("a resumed session keeps a cleared title, its parent and thread while switching provider", async () => {
  await withTaskFixture(WORKTREES, async (fixture) => {
    plantSession(fixture, "main", { id: "old-1", createdAt: "2026-01-01T00:00:00.000Z", parentId: "original-parent" });
    const sessionFile = path.join(projectStoreDir(fixture.worktreePath("main")), "sessions", "old-1.json");
    const planted = JSON.parse(readFileSync(sessionFile, "utf8"));
    delete planted.title; // the user cleared it
    planted.providerThreadId = "thread-1";
    writeFileSync(sessionFile, JSON.stringify(planted));
    // The session is the project's coordinator, so a provider switch is announced.
    const projectsFile = path.join(fixture.home, "projects.json");
    const projects = JSON.parse(readFileSync(projectsFile, "utf8"));
    projects[0].coordinatorSessionId = "old-1";
    writeFileSync(projectsFile, JSON.stringify(projects));

    const events = captureEvents();
    const start = createSessionStartPersistence(await setupFor(fixture, "main", {
      provider: "codex",
      controllerSessionId: "old-1",
      record: { title: "Would-be title", parentId: "new-parent", mode: "default" },
      // Runtime registration announces coordinators itself; isolate the
      // provider-switch announcement from the project record.
      isCoordinator: () => false,
    }));
    try {
      await start.persist("old-1");
      assert.equal(getSessionRuntime("old-1").provider, "codex");
    } finally {
      events.stop();
      markSessionInactive("old-1");
    }
    const session = await getSession(fixture.worktreePath("main"), "old-1");
    assert.equal(session?.title, undefined, "a cleared title survives later turns");
    assert.equal(session?.parentId, "original-parent", "resume cannot re-parent a session");
    assert.equal(session?.providerThreadId, "thread-1");
    assert.equal(session?.provider, "codex");
    assert.deepEqual(events.seen.map((event) => event.type), ["coordinator_activity"]);
  });
});

test("a branched first turn records the message but stays unstarted until the provider reports a thread", async () => {
  await withTaskFixture(WORKTREES, async (fixture) => {
    plantSession(fixture, "main", { id: "branch-1", title: "Branch", createdAt: "2026-01-01T00:00:00.000Z" });
    const sessionFile = path.join(projectStoreDir(fixture.worktreePath("main")), "sessions", "branch-1.json");
    writeFileSync(sessionFile, JSON.stringify({ ...JSON.parse(readFileSync(sessionFile, "utf8")), unstarted: true }));
    const start = createSessionStartPersistence(await setupFor(fixture, "main", {
      controllerSessionId: "branch-1",
      branchedFirstTurn: true,
    }));
    try {
      await start.persist("branch-1");
      assert.equal((await getSession(fixture.worktreePath("main"), "branch-1"))?.unstarted, true);
      assert.equal((await userMessages(fixture, "main", "branch-1")).length, 1);

      await start.persist("branch-1", { providerThreadId: "provider-thread" });
    } finally {
      markSessionInactive("branch-1");
    }
    const session = await getSession(fixture.worktreePath("main"), "branch-1");
    assert.equal(session?.unstarted, undefined);
    assert.equal(session?.providerThreadId, "provider-thread");
    assert.equal(session?.title, "Branch");
    assert.equal((await userMessages(fixture, "main", "branch-1")).length, 1);
  });
});

test("queued turns carry their origin and submission until dispatch is acknowledged", async () => {
  await withTaskFixture(WORKTREES, async (fixture) => {
    plantSession(fixture, "main", { id: "queued-1", title: "Queued", createdAt: "2026-01-01T00:00:00.000Z" });
    const message = await enqueue("queued-1", {
      text: "follow up",
      visibleText: "follow up",
      provider: "claude",
      mode: "default",
      attachmentIds: [],
      origin: "user",
      submissionId: "submission-1",
    }) as QueuedMessage;
    const turn = headlessTurn({ queued: { sessionId: "queued-1", message } });
    assert.equal(turn.attached, false);
    assert.equal(turnOrigin(turn), "user");
    assert.equal(turnSubmissionId(turn), "submission-1");

    const start = createSessionStartPersistence(await setupFor(fixture, "main", {
      turn,
      historyText: "follow up",
      controllerSessionId: "queued-1",
    }));
    try {
      await start.persist("queued-1");
    } finally {
      markSessionInactive("queued-1");
    }
    const [recorded] = await userMessages(fixture, "main", "queued-1");
    assert.equal(recorded.data.submissionId, "submission-1");

    await acknowledgeTurnDispatch(turn);
    assert.equal(turn.queued, undefined);
    assert.equal(turnSubmissionId(turn), undefined);
    assert.equal((await listQueue("queued-1")).length, 0);
  });
});

test("a notification-only verification turn writes no user message", async () => {
  await withTaskFixture(WORKTREES, async (fixture) => {
    plantSession(fixture, "main", { id: "verify-1", title: "Verify", createdAt: "2026-01-01T00:00:00.000Z" });
    const message = {
      id: "notify-1",
      text: "notify",
      visibleText: "notify",
      provider: "claude",
      mode: "default",
      attachmentIds: [],
      origin: "task",
      verification: { notify: true },
    } as unknown as QueuedMessage;
    const start = createSessionStartPersistence(await setupFor(fixture, "main", {
      turn: headlessTurn({ verification: { message } }),
      controllerSessionId: "verify-1",
    }));
    try {
      await start.persist("verify-1");
    } finally {
      markSessionInactive("verify-1");
    }
    assert.equal(start.userMessageWritten, false);
    assert.equal((await userMessages(fixture, "main", "verify-1")).length, 0);
  });
});
