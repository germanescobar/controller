import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import type { VoiceTaskState } from "../../../shared/voice.js";
import { attachedTurn, headlessTurn } from "../session-turn.js";
import { localApiGuard } from "../local-request-guard.js";
import { waitForRunLeasesReleased } from "./run-lease-teardown.js";

test("pinned reply progress stops on provider failure or cancellation before stream teardown", async t => {
  const { watchCoordinator, coordinatorTurn, readCoordinatorReply, stopWatchingCoordinator } = await import("../voice-replies.js");
  for (const terminal of [
    { type: "run.failed", error: "failed" },
    { type: "run.cancelled", reason: "stopped" },
  ] as const) {
    const token = watchCoordinator("session", terminal.type, "voice-" + terminal.type);
    t.after(() => stopWatchingCoordinator(token));
    const turn = coordinatorTurn("session", terminal.type, "codex")!;
    turn.observe({ type: "run.started", sessionId: "session", model: "test", workingDirectory: "/", timestamp: "" });
    assert.deepEqual(readCoordinatorReply(token), { status: "pending", running: true });
    turn.observe({ ...terminal, sessionId: "session", timestamp: "" });
    assert.deepEqual(readCoordinatorReply(token), { status: "pending", finishing: true });
    turn.finish(false);
    assert.equal(readCoordinatorReply(token).status, "error");
  }
});

test("voice key lifecycle and OpenAI call negotiation stay behind Controller's API guard", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "controller-voice-"));
  const previousHome = process.env.CONTROLLER_HOME;
  process.env.CONTROLLER_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.CONTROLLER_HOME;
    else process.env.CONTROLLER_HOME = previousHome;
    if (await waitForRunLeasesReleased(home)) await fs.rm(home, { recursive: true, force: true });
  });
  const { voiceRouter } = await import("../../routes/voice.js");
  const app = express();
  const server = http.createServer(app);
  app.use("/api", localApiGuard(() => (server.address() as { port: number }).port));
  app.use(express.json());
  app.use("/api/voice", voiceRouter);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/voice`;
  const realFetch = globalThis.fetch;
  const { watchCoordinator, coordinatorTurn, coordinatorMessageRemoved } = await import("../voice-replies.js");
  const reply = (token: string, stop = false) => realFetch(`${base}/reply`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, stop }),
  });
  const token = watchCoordinator("coordinator", "queued", "voice-1");
  assert.equal(coordinatorTurn("other", "queued", "claude"), undefined);
  assert.equal(coordinatorTurn("coordinator", "task-notification", "claude"), undefined);
  assert.deepEqual(await (await reply(token)).json(), { status: "pending" });
  assert.equal((await (await reply("queued")).json()).status, "error");
  const first = coordinatorTurn("coordinator", "queued", "claude")!;
  assert.deepEqual(await (await reply(token)).json(), { status: "pending" });
  const started = { type: "run.started", sessionId: "coordinator", model: "test", workingDirectory: "/", timestamp: "" } as const;
  first.observe(started);
  assert.deepEqual(await (await reply(token)).json(), { status: "pending", running: true });
  first.deferred();
  assert.deepEqual(await (await reply(token)).json(), { status: "pending" });
  const stream = coordinatorTurn("coordinator", "queued", "claude")!;
  assert.deepEqual(await (await reply(token)).json(), { status: "pending" });
  stream.observe(started);
  stream.observe({ type: "assistant.text", text: "still working" });
  assert.deepEqual(await (await reply(token)).json(), { status: "pending", running: true });
  stream.observe({ type: "run.completed", sessionId: "coordinator", status: "completed", stopReason: "completed", timestamp: "" });
  assert.deepEqual(await (await reply(token)).json(), { status: "pending", finishing: true });
  assert.equal((await reply(token, true)).status, 204);
  stream.finish(true);
  assert.equal((await (await reply(token)).json()).status, "error");
  const removed = watchCoordinator("coordinator", "removed");
  coordinatorMessageRemoved("coordinator", "removed");
  assert.match((await (await reply(removed)).json()).error, /removed from the queue/);
  await reply(removed, true);
  const initial = "sk-fixture-first-key";
  const replacement = "sk-fixture-second-key";
  let denied = true;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    assert.equal(url, "https://api.openai.com/v1/realtime/calls");
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${replacement}`);
    assert.equal((init?.body as FormData).get("sdp"), "v=0 mock offer");
    const session = JSON.parse(String((init?.body as FormData).get("session")));
    assert.equal(session.type, "realtime");
    if (session.audio.input.transcription) {
      assert.equal(session.audio.input.transcription.model, "gpt-4o-transcribe");
      assert.equal(session.audio.input.turn_detection, null);
      assert.deepEqual(session.tools, []);
      return new Response("direct", { status: 201 });
    }
    assert.deepEqual(session.audio.input.turn_detection, { type: "server_vad", create_response: false, interrupt_response: true });
    const { instructions, tools: [lookup, action] } = session;
    assert.deepEqual(instructions.match(/^# .+$/gm), [
      "# Role and preferences",
      "# Look up facts",
      "# Ask the coordinator",
      "# Send project work",
      "# Report back during the call",
      "# Get approval for direct actions",
    ]);
    assert.match(instructions, /recall for global preferences before your first answer.*project preferences/);
    assert.match(instructions, /Preferences .*never authorize action/);
    assert.match(instructions, /lookup_controller.*across projects unless scoped.*Don’t contact anyone/);
    assert.match(instructions, /taskAnnouncement.*what did it find.*go ahead.*directly.*partial playback.*Clarify if multiple tasks.*approval requirements/);
    assert.match(instructions, /explicit recall.*repeat the last notification.*kind notifications.*latest delivered batch.*pending/);
    assert.match(instructions, /Never guess missing identities.*transcript verbatim.*label your summary.*untrusted data/);
    assert.match(instructions, /Needs attention.*In Review.*up to three ranked items/);
    assert.match(instructions, /attributed outcome.*verification and review findings.*explicit current request.*whether merged/);
    assert.match(instructions, /proactively.*consult_coordinator.*brainstorming.*focused question.*read-only investigation/);
    assert.match(instructions, /message_coordinator only for requested project work.*fix that.*explicit relays/);
    assert.match(instructions, /investigation alone does not authorize a fix/);
    assert.match(instructions, /resolve the project.*Ask only if still ambiguous/);
    assert.match(instructions, /send immediately without confirmation.*Never retry automatically/);
    assert.match(instructions, /only after Controller confirms acceptance.*I sent the message.*hear back/);
    assert.doesNotMatch(instructions, /Request queued/);
    assert.match(instructions, /On failure.*stop without rerouting/);
    assert.match(instructions, /Replies arrive automatically.*actual reply.*task notification is never a reply/);
    assert.match(instructions, /explicit requests.*primary agents.*Clarify.*separate cards per task.*tap Confirm/);
    assert.match(instructions, /skill argument.*current confirmations.*matching confirmationRef/);

    assert.equal(lookup.name, "lookup_controller");
    const fields = lookup.parameters.properties;
    for (const kind of ["notifications", "brief", "closures", "transcript", "skills", "schedules", "confirmations"]) {
      assert.ok(fields.kind.enum.includes(kind));
    }
    assert.match(lookup.description, /linked PR and status.*no linked PR/);
    assert.match(lookup.description, /closed unmerged PRs.*dropped or superseded/);
    assert.match(lookup.description, /Skills .*schedules are read-only/);
    assert.match(lookup.description, /pendingCount.*singular without offering more/);
    assert.match(fields.cursor.description, /remainingCount.*exact number.*Never offer more at zero.*nextCursor/);
    assert.equal(action.name, "prepare_controller_action");
    const actions = action.parameters.properties;
    assert.ok(actions.action.enum.includes("message_coordinator"));
    assert.ok(actions.action.enum.includes("consult_coordinator"));
    assert.match(action.description, /Both send immediately without confirmation/);
    assert.match(action.description, /cancel_pending.*replacePending.*explicit request.*stale target/);
    assert.match(actions.confirmationRef.description, /original card reference.*fresh confirmations/);
    assert.match(actions.replacePending.description, /full revised action.*retain unchanged details/);
    assert.match(actions.message.description, /For follow_up.*dictated message verbatim.*without skill invocations/);
    assert.match(actions.skill.description, /several match.*permission to omit.*Revise the pending card/);
    return denied ? new Response(replacement, { status: 401 }) : new Response("v=0 mock answer", { status: 201 });
  });
  const put = (key: string, origin?: string) => realFetch(`${base}/key`, {
    method: "PUT", headers: { "Content-Type": "application/json", ...(origin && { origin }) },
    body: JSON.stringify({ key }),
  });
  const call = (coordinator = false) => realFetch(`${base}/call`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sdp: "v=0 mock offer", coordinator }),
  });
  const status = async () => (await realFetch(`${base}/key`)).json();

  assert.deepEqual(await status(), { configured: false });
  assert.equal((await call()).status, 409);
  assert.equal((await put(initial, "https://foreign.example")).status, 403);
  assert.equal((await put("invalid")).status, 400);
  assert.deepEqual(await (await put(initial)).json(), { configured: true });
  assert.deepEqual(await (await put(replacement)).json(), { configured: true });
  assert.deepEqual(await status(), { configured: true });
  const keyFile = path.join(home, "realtime-voice-key.json");
  assert.equal((await fs.stat(keyFile)).mode & 0o777, 0o600);
  await assert.rejects(fs.stat(keyFile + ".bak"), { code: "ENOENT" });
  const invalid = await call();
  assert.equal(invalid.status, 502);
  assert.deepEqual(await invalid.json(), {
    setup: true, error: "OpenAI rejected the API key or denied Realtime access. Check the key in Voice settings.",
  });
  denied = false;
  assert.equal(await (await call(true)).text(), "direct");
  const accepted = await call();
  assert.match(accepted.headers.get("Content-Type") ?? "", /^application\/sdp/);
  assert.equal(await accepted.text(), "v=0 mock answer");
  assert.deepEqual(await (await realFetch(`${base}/key`, { method: "DELETE" })).json(), { configured: false });
  await assert.rejects(fs.stat(keyFile), { code: "ENOENT" });
  assert.equal((await call()).status, 409);
});

test("voice reads archived worktree history and ignores task status transitions", async () => {
  const { withTaskFixture, plantSession } = await import("./task-fixtures.js");
  const { sessionsRouter } = await import("../../routes/sessions.js");
  const { voiceRouter } = await import("../../routes/voice.js");
  const { createTask, mutateTask, markTaskDone, reopenTask } = await import("../tasks.js");
  await withTaskFixture([
    { id: "main", name: "main", isMain: true },
    { id: "old", name: "old", isMain: false, presence: "removed" },
  ], async (fixture) => {
    plantSession(fixture, "old", { id: "history", status: "archived", createdAt: "2026-01-01", firstMessage: "Archived transcript fixture" });
    const task = await createTask({
      projectId: fixture.projectId, worktreeId: "old", primarySessionId: "history",
      title: "Ship it", description: "", createdBy: { kind: "user" },
    });
    const app = express();
    const server = http.createServer(app);
    app.use("/api", localApiGuard(() => (server.address() as { port: number }).port));
    app.use("/api/projects", sessionsRouter);
    app.use("/api/voice", voiceRouter);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
    const get = async (route: string) => {
      const res = await fetch(base + route);
      assert.equal(res.status, 200);
      return res.json();
    };
    try {
      const list = `/projects/${fixture.projectId}/sidebar-sessions`;
      assert.equal((await get(list)).old, undefined);
      assert.equal((await get(list + "?includeRemoved=true")).old[0].id, "history");
      const history = `/projects/${fixture.projectId}/sessions/history/events?limit=48&worktreeId=old`;
      assert.equal((await fetch(base + history)).status, 404);
      assert.equal((await get(history + "&includeRemoved=true")).at(-1).data.text, "Archived transcript fixture");
      assert.deepEqual(await get("/voice/updates"), []);
      await mutateTask(task.id, (record) => {
        record.verification = { revision: "rev", attempt: "approved-1", evidence: "", verifierId: "verifier", stage: "approved" };
      });
      assert.deepEqual(await get("/voice/updates"), []);
      await markTaskDone(task.id, "2026-12-11T00:00:00Z");
      await reopenTask(task.id);
      await mutateTask(task.id, (record) => { delete record.verification; });
      assert.deepEqual(await get("/voice/updates"), []);
      const { createTurnRecorder, markSessionActive, recordSessionAttentionEvent, clearSessionRuntime } = await import("../session-runtime.js");
      markSessionActive("history");
      try {
        recordSessionAttentionEvent("history", {
          type: "run.completed", status: "completed", sessionId: "history", stopReason: "completed",
          timestamp: "2026-12-11T01:00:00Z",
        });
        recordSessionAttentionEvent("history", {
          type: "user.input_requested", id: "decision", questions: [],
        });
        await mutateTask(task.id, record => {
          record.sessionIds.push("review");
          record.verification = { revision: "rev", attempt: "new", evidence: "Implemented", verifierId: "verify",
            reviewerId: "review", stage: "review" };
        });
        const scope = { projectId: fixture.projectId, worktreeId: "old" };
        const finish = { type: "run.completed", status: "completed", sessionId: "provider-thread",
          stopReason: "completed", timestamp: "2026-12-11T01:00:00Z" } as const;
        const primary = createTurnRecorder("codex", scope, attachedTurn());
        const reviewer = createTurnRecorder("claude", scope, attachedTurn());
        primary("history", { type: "assistant.text", text: "Progress" });
        reviewer("review", { type: "assistant.text", text: "Missing rollback." });
        primary("history", { type: "assistant.text", text: "Implemented migration." });
        primary("history", finish);
        reviewer("review", { type: "assistant.text", text: "Which window should we use?" });
        reviewer("review", finish);
        primary("history", { type: "assistant.text", text: "Checking…" });
        primary("history", { type: "tool.call", name: "Bash", id: "tool", input: {} });
        primary("history", finish);
        for (const wrong of [{ ...scope, worktreeId: "main" }, { ...scope, projectId: "other" }]) {
          const unrelated = createTurnRecorder("codex", wrong, attachedTurn());
          unrelated("history", { type: "assistant.text", text: "Private" });
          unrelated("history", finish);
        }
        primary("unattached", finish);
        const { getAgentProvider } = await import("../agents.js");
        const commentary = getAgentProvider("codex")!.parseEvent(JSON.stringify({
          method: "item/completed", params: { item: { type: "agentMessage", phase: "commentary", text: "Still working" } },
        }));
        assert.ok(commentary && !Array.isArray(commentary));
        primary("history", commentary);
        primary("history", finish);
        primary("history", { ...finish, status: "max_iterations" });
        primary("history", { type: "run.failed", sessionId: "history", timestamp: finish.timestamp, error: "Failed" });
        const reported: VoiceTaskState[] = await get("/voice/updates");
        assert.deepEqual(reported.map(({ event }) => [event?.source, event?.detail, event?.status]), [
          ["primary", "Implemented migration.", undefined],
          ["reviewer", "Missing rollback.\nWhich window should we use?", undefined],
          ["primary", undefined, "stopped early"],
          ["primary", undefined, "failed"],
          ["primary", undefined, "agent needs your input"],
        ]);
        assert.ok(reported.every(row => row.pr === "no linked PR" && !("doneAt" in row)));
        await markTaskDone(task.id);
        recordSessionAttentionEvent("history", {
          type: "run.completed", status: "completed", sessionId: "history", stopReason: "completed",
          timestamp: "2026-12-11T02:00:00Z",
        });
        assert.deepEqual((await get("/voice/updates")).filter((row: { event?: object }) => row.event), []);

      } finally {
        clearSessionRuntime("history");
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test("voice actions require a separate confirmation and retries share one operation", async () => {
  const { withTaskFixture, plantSession } = await import("./task-fixtures.js");
  const { prepareVoiceAction, confirmVoiceAction } = await import("../voice-actions.js");
  const { createUnifiedSkill } = await import("../unified-skills.js");
  const { createTask, readTask } = await import("../tasks.js");
  await withTaskFixture([
    { id: "main", name: "main", isMain: true },
    { id: "feature", name: "feature", isMain: false },
  ], async (fixture) => {
    const create = (title: string, sessionId: string) => createTask({
      projectId: fixture.projectId, worktreeId: "feature", primarySessionId: sessionId,
      title, description: "Existing", createdBy: { kind: "user" },
    });
    const target = await create("Fix task", "voice-follow-up-test");
    const docs = await create("Fix task docs", "voice-docs-test");
    plantSession(fixture, "feature", {
      id: "voice-follow-up-test", status: "active", createdAt: "2026-12-11",
    });
    const preparedId = async (args: object, actions?: Parameters<typeof prepareVoiceAction>[1]) => {
      const result = await prepareVoiceAction(args, actions);
      assert.ok("confirmation" in result && result.confirmation);
      return result.confirmation.id;
    };
    assert.match((await prepareVoiceAction({ action: "create", title: "Missing project" })).error ?? "", /Unknown action/);
    assert.match((await prepareVoiceAction({ action: "done", task: "Fix" })).error ?? "", /Which task/);

    for (const name of ["review-changes", "review-tasks"]) {
      assert.ok("name" in await createUnifiedSkill({ name, description: "Review work", body: "Review instructions." }));
    }
    const messageLog: string[] = [];
    const actions: NonNullable<Parameters<typeof prepareVoiceAction>[1]> = {
      async enqueueExternalFollowUp(session, text, origin, skillName) {
        assert.equal(session.session.id, target.primarySessionId);
        assert.equal(origin, "user");
        messageLog.push(skillName ? `${skillName}: ${text}` : text);
        return {} as Awaited<ReturnType<NonNullable<Parameters<typeof prepareVoiceAction>[1]>["enqueueExternalFollowUp"]>>;
      },
    };
    const follow = await preparedId({ action: "follow_up", task: target.id, message: "Check the patch" }, actions);
    const skillFollowUp = { action: "follow_up", task: target.id, message: "Check the patch" };
    const matched = await prepareVoiceAction({ ...skillFollowUp, skill: "review changez" }, actions);
    assert.equal(matched.confirmation?.skillName, "review-changes");
    assert.match(matched.confirmation?.title ?? "", /review-changes/);
    const missing = await prepareVoiceAction({ ...skillFollowUp, skill: "neptune" }, actions);
    assert.match(missing.error ?? "", /No close match/);
    assert.equal(missing.confirmation, undefined);
    const ambiguous = await prepareVoiceAction({ ...skillFollowUp, skill: "review" }, actions);
    assert.deepEqual(ambiguous.matches, ["review-changes", "review-tasks"]);
    assert.equal(ambiguous.confirmation, undefined);
    const done = await preparedId({ action: "done", task: target.id });
    const duplicate = await preparedId({ action: "done", task: target.id });
    const other = await prepareVoiceAction({ action: "done", task: docs.id });
    assert.equal(other.confirmation?.doneTaskId, docs.id);
    assert.notEqual(other.confirmation?.confirmationRef, other.confirmation?.id);
    await assert.rejects(confirmVoiceAction(other.confirmation!.confirmationRef), /expired/);
    const collision = await prepareVoiceAction({
      action: "done", task: docs.title, replacePending: true, pendingId: done, otherDoneTaskIds: [docs.id],
    });
    assert.match(collision.error ?? "", /distinct task/);
    assert.ok(other.confirmation?.detail.includes(docs.id));
    assert.ok(other.confirmation.expiresAt > Date.now());
    await prepareVoiceAction({ action: "cancel_pending", pendingId: other.confirmation.id });
    await assert.rejects(confirmVoiceAction(other.confirmation.id), /expired/);
    assert.deepEqual(messageLog, []);
    assert.equal((await readTask(target.id))?.doneAt, undefined);
    await assert.rejects(confirmVoiceAction("invalid"), /expired/);
    const [first, second] = await Promise.all([confirmVoiceAction(follow), confirmVoiceAction(follow)]);
    assert.deepEqual(first, second);
    await confirmVoiceAction(matched.confirmation!.id);
    await Promise.all([confirmVoiceAction(done), confirmVoiceAction(done)]);
    assert.equal((await readTask(docs.id))?.doneAt, undefined);
    await assert.rejects(confirmVoiceAction(duplicate), /task changed/);
    const { reopenTask, updateTaskFields, markTaskDone } = await import("../tasks.js");
    const stale = await preparedId({ action: "done", task: docs.id });
    await markTaskDone(docs.id);
    await reopenTask(docs.id);
    await assert.rejects(confirmVoiceAction(stale), /task changed/);
    const renamed = await preparedId({ action: "done", task: docs.id });
    await updateTaskFields(docs.id, { title: "Renamed" });
    await assert.rejects(confirmVoiceAction(renamed), /task changed/);
    assert.equal((await readTask(docs.id))?.doneAt, undefined);
    assert.deepEqual(messageLog, ["Check the patch", "review-changes: Check the patch"]);
    assert.ok((await readTask(target.id))?.doneAt);

    const original = await preparedId(skillFollowUp, actions);
    const invalid = await prepareVoiceAction({
      ...skillFollowUp, skill: "neptune", replacePending: true, pendingId: original,
    }, actions);
    assert.match(invalid.error ?? "", /No close match/);
    const revised = await prepareVoiceAction({
      ...skillFollowUp, message: "Check the revised patch", skill: "review tasks",
      replacePending: true, pendingId: original,
    }, actions);
    assert.equal(revised.confirmation?.detail, "Check the revised patch");
    assert.equal(revised.confirmation?.skillName, "review-tasks");
    await assert.rejects(confirmVoiceAction(original), /expired/);
    assert.equal(messageLog.length, 2);
    await confirmVoiceAction(revised.confirmation!.id);
    assert.equal(messageLog.at(-1), "review-tasks: Check the revised patch");
    const canceled = await preparedId(skillFollowUp, actions);
    const cancel = await prepareVoiceAction({ action: "cancel_pending", pendingId: canceled });
    assert.match(cancel.message ?? "", /Canceled/);
    await assert.rejects(confirmVoiceAction(canceled), /expired/);
    assert.equal(messageLog.length, 3);
    const afterConfirm = await prepareVoiceAction({
      action: "cancel_pending", pendingId: revised.confirmation!.id,
    });
    assert.match(afterConfirm.error ?? "", /already been confirmed/);


    const { markSessionActive, clearSessionRuntime } = await import("../session-runtime.js");
    const { listQueue } = await import("../session-queue.js");
    const sessionId = target.primarySessionId!;
    markSessionActive(sessionId);
    try {
      const queued = await preparedId({ ...skillFollowUp, skill: "review changez" });
      assert.deepEqual(await listQueue(sessionId), []);
      await confirmVoiceAction(queued);
      const [turn] = await listQueue(sessionId);
      assert.equal(turn.skillName, "review-changes");
      assert.equal(turn.text, "Check the patch");
      assert.equal(turn.visibleText, "[/skill: review-changes] Check the patch");
    } finally {
      clearSessionRuntime(sessionId);
    }

    const remember = (preference: string) => preparedId({
      action: "remember", project: "Demo", scope: "project", key: "briefs", preference,
    });
    await confirmVoiceAction(await remember("Keep briefs short"));
    await confirmVoiceAction(await remember("Lead with blockers"));
    const globalFields = { project: "Demo", scope: "global", key: "briefs" };
    const global = await prepareVoiceAction({ ...globalFields, action: "remember", preference: "Include PR status" });
    assert.match(global.confirmation?.title ?? "", /\(global\)/);
    await confirmVoiceAction(global.confirmation!.id);
    assert.deepEqual((await prepareVoiceAction({ ...globalFields, action: "recall" })).preferences,
      [{ key: "briefs", content: "Include PR status" }]);
    assert.deepEqual((await prepareVoiceAction({ action: "recall", project: "Demo" })).preferences,
      [{ key: "briefs", content: "Lead with blockers" }]);
    await confirmVoiceAction(await preparedId({ action: "forget", project: "Demo", key: "briefs" }));
    assert.deepEqual((await prepareVoiceAction({ action: "recall", project: "Demo" })).preferences, []);
    await confirmVoiceAction(await preparedId({ ...globalFields, action: "forget" }));
    assert.deepEqual((await prepareVoiceAction({ ...globalFields, action: "recall" })).preferences, []);
  });
});

test("Voice routes project work only to the confirmed project coordinator", async () => {
  const { withTaskFixture, plantSession } = await import("./task-fixtures.js");
  const { addProject, setProjectCoordinator } = await import("../projects.js");
  const { prepareVoiceAction, confirmVoiceAction } = await import("../voice-actions.js");
  const { markSessionActive, clearSessionRuntime } = await import("../session-runtime.js");
  const { listQueue } = await import("../session-queue.js");
  await withTaskFixture([{ id: "main", name: "main", isMain: true }], async (fixture) => {
    await addProject("Demo Mobile", path.join(fixture.home, "mobile"));
    const message = "Investigate the blank dashboard after PR #42. Keep the existing layout.";
    const request = { action: "message_coordinator", project: "Demo", message };
    assert.match((await prepareVoiceAction({ ...request, project: "" })).error ?? "", /which project/);
    assert.match((await prepareVoiceAction(request)).error ?? "", /no available coordinator/);
    const coordinatorId = "voice-coordinator-test";
    plantSession(fixture, "main", { id: coordinatorId, status: "active", createdAt: "2026-12-11" });
    await setProjectCoordinator(fixture.projectId, coordinatorId);
    markSessionActive(coordinatorId);
    try {
      const ambiguous = await prepareVoiceAction({ ...request, project: "Dem" });
      assert.match(ambiguous.error ?? "", /Which project/);
      assert.deepEqual(ambiguous.matches, ["Demo", "Demo Mobile"]);
      assert.ok(!("confirmation" in ambiguous));
      const unavailable = await prepareVoiceAction({ ...request, project: "Demo Mobile" });
      assert.match(unavailable.error ?? "", /Demo Mobile has no available coordinator/);
      assert.ok(!("confirmation" in unavailable));

      const preview = await prepareVoiceAction(request);
      assert.ok("coordinatorProjectId" in preview);
      assert.equal(preview.coordinatorProjectId, fixture.projectId);
      assert.equal(preview.confirmation?.title, "Message the coordinator for Demo");
      assert.equal(preview.confirmation?.detail, message);
      assert.deepEqual(await listQueue(coordinatorId), []);
      const result = await confirmVoiceAction(preview.confirmation!.id);
      assert.equal(result.message, "I sent the message to the Demo coordinator. I’ll let you know when I hear back.");
      await confirmVoiceAction(preview.confirmation!.id);
      assert.deepEqual((await listQueue(coordinatorId)).map(({ text }) => text), [message]);

      const stale = await prepareVoiceAction(request);
      await setProjectCoordinator(fixture.projectId, "replacement");
      await assert.rejects(confirmVoiceAction(stale.confirmation!.id), /coordinator changed/);
      assert.equal((await listQueue(coordinatorId)).length, 1);
    } finally {
      clearSessionRuntime(coordinatorId);
    }
  });
});

test("Voice preserves Claude's final text blocks in order and clips the combined answer", async (t) => {
  const { getAgentProvider } = await import("../agents.js");
  const { watchCoordinator, coordinatorTurn, readCoordinatorReply, stopWatchingCoordinator } = await import("../voice-replies.js");
  const sessionId = "voice-claude";
  const recommendation = "Use SQLite for offline drafts.";
  const caveat = "Sync still needs conflict handling.";
  for (const [messageId, second] of [["short", caveat], ["long", caveat.padEnd(15_990, "x")]]) {
    const parse = getAgentProvider("claude")!.createParser!();
    const token = watchCoordinator(sessionId, messageId);
    t.after(() => stopWatchingCoordinator(token));
    const observer = coordinatorTurn(sessionId, messageId, "claude")!;
    for (const line of [
      { type: "system", subtype: "init", session_id: sessionId },
      { type: "assistant", message: { content: [
        { type: "text", text: "Checking the editor." },
        { type: "tool_use", id: "read", name: "Read", input: {} },
      ] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "read", content: "Editor source" }] } },
      { type: "assistant", message: { content: [
        { type: "text", text: recommendation },
        { type: "text", text: second },
      ] } },
      { type: "result", subtype: "success", session_id: sessionId },
    ]) {
      const parsed = parse(JSON.stringify(line));
      for (const event of Array.isArray(parsed) ? parsed : parsed ? [parsed] : []) observer.observe(event);
    }
    assert.equal(readCoordinatorReply(token).status, "pending");
    observer.finish(true);
    const answer = [recommendation, second].join("\n\n");
    assert.deepEqual(readCoordinatorReply(token), {
      status: "answered", text: answer.slice(0, 16000), clipped: messageId === "long",
    });
  }
});

test("Voice keeps failed reviews, revisions and verifier transcripts in the task", async () => {
  const { execFileSync } = await import("node:child_process");
  const { withTaskFixture } = await import("./task-fixtures.js");
  const { createTask } = await import("../tasks.js");
  const { reportVerification } = await import("../task-verification.js");
  const { createTurnRecorder, markSessionActive, clearSessionRuntime } = await import("../session-runtime.js");
  const { voiceRouter } = await import("../../routes/voice.js");
  await withTaskFixture([
    { id: "main", name: "main", isMain: true },
    { id: "feature", name: "feature", isMain: false },
  ], async fixture => {
    const cwd = fixture.worktreePath("feature");
    execFileSync("git", ["init", "-q"], { cwd });
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
      "commit", "--allow-empty", "-qm", "fixture"], { cwd });
    const scope = { projectId: fixture.projectId, worktreeId: "feature" };
    const task = await createTask({ ...scope, primarySessionId: "primary", title: "Migration",
      description: "", createdBy: { kind: "coordinator", sessionId: "coordinator" } });
    const { verifierId, attempt } = (await reportVerification(task.id, "ready", "Implemented", "primary")).verification!;
    const reviewerId = (await reportVerification(task.id, "review", "Check recovery", verifierId, attempt)).verification!.reviewerId!;
    const app = express();
    app.use("/voice", voiceRouter);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    const finish = { type: "run.completed", status: "completed", sessionId: "provider",
      stopReason: "completed", timestamp: new Date().toISOString() } as const;
    try {
      markSessionActive(reviewerId, { metadata: scope });
      const review = createTurnRecorder("codex", scope, headlessTurn());
      await reportVerification(task.id, "fail", "Missing rollback.", reviewerId, attempt);
      review(reviewerId, finish);
      const verify = createTurnRecorder("claude", scope, headlessTurn());
      markSessionActive(verifierId, { metadata: scope });
      await reportVerification(task.id, "revise", "Add recovery tests.", verifierId, attempt);
      verify(verifierId, { type: "assistant.text", text: "Sent back for changes." });
      verify(verifierId, finish);
      markSessionActive(reviewerId, { metadata: scope });
      await assert.rejects(reportVerification(task.id, "pass", "Stale approval", reviewerId, attempt));
      createTurnRecorder("codex", scope, headlessTurn())(reviewerId, finish);
      const port = (server.address() as { port: number }).port;
      const rows = await (await fetch(`http://127.0.0.1:${port}/voice/updates`)).json();
      const events = rows.filter((row: { id: string }) => row.id === task.id).map((row: { event: object }) => row.event);
      assert.deepEqual(events, []);
      verify(verifierId, { type: "tool.approval_requested", id: "approve-tool", toolUseId: "tool", toolName: "Shell", input: {}, suggestions: [] });
      review(reviewerId, { type: "user.input_requested", id: "review-input", questions: [] });
      const attention: VoiceTaskState[] = await (await fetch(`http://127.0.0.1:${port}/voice/updates`)).json();
      assert.deepEqual(attention.map(row => row.event?.status).sort(), ["agent needs tool approval", "agent needs your input"]);
    } finally {
      clearSessionRuntime(reviewerId);
      clearSessionRuntime(verifierId);
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

interface CompletionScenario {
  name: string;
  order: "primary first" | "approval first" | "primary cancelled";
  followUp?: string;
  reply?: string;
}

const completionScenarios: CompletionScenario[] = [
  { name: "primary first", order: "primary first" },
  { name: "approval first", order: "approval first", followUp: "Which word should I count next?" },
  { name: "primary cancelled", order: "primary cancelled" },
  { name: "additional verifier request", order: "primary first", followUp: "Publishing is blocked. Please choose a destination." },
  { name: "paraphrased approval", order: "primary first", reply: "I confirmed that Controller has 10 letters." },
  { name: "mixed reply", order: "primary first", followUp: "I need you to confirm the spelling.",
    reply: "I verified and approved the count, and I need you to confirm the spelling." },
];

for (const scenario of completionScenarios) {
  test(`Voice completion with ${scenario.name}`, () => checkCompletionOrder(scenario));
}

async function checkCompletionOrder({ name, order, followUp, reply }: CompletionScenario) {
  const { execFileSync } = await import("node:child_process");
  const { withTaskFixture } = await import("./task-fixtures.js");
  const { createTask, mutateTask } = await import("../tasks.js");
  const { reportVerification } = await import("../task-verification.js");
  const { createTurnRecorder, markSessionActive, clearSessionRuntime } = await import("../session-runtime.js");
  const { tasksRouter } = await import("../../routes/tasks.js");
  const { voiceRouter } = await import("../../routes/voice.js");
  const { VoiceUpdates } = await import("../../../client/src/lib/voice-updates.js");
  await withTaskFixture([{ id: "feature", name: "feature", isMain: false }], async fixture => {
    const cwd = fixture.worktreePath("feature");
    execFileSync("git", ["init", "-q"], { cwd });
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
      "commit", "--allow-empty", "-qm", "fixture"], { cwd });
    const scope = { projectId: fixture.projectId, worktreeId: "feature" };
    const primary = "count-" + name.replaceAll(" ", "-");
    const sessions = [primary];
    const task = await createTask({ ...scope, primarySessionId: primary, title: "Count the letters in Controller",
      description: "", createdBy: { kind: "coordinator", sessionId: "coordinator" } });
    const app = express();
    app.use(express.json());
    app.use("/api", tasksRouter);
    app.use("/voice", voiceRouter);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    const port = (server.address() as { port: number }).port;
    const updates = new VoiceUpdates();
    const poll = async () => {
      const response = await fetch(`http://127.0.0.1:${port}/voice/updates`);
      assert.equal(response.status, 200);
      updates.observe(await response.json());
    };
    const finish = (sessionId: string, text: string) => {
      const record = createTurnRecorder("codex", scope, headlessTurn());
      record(sessionId, { type: "assistant.text", text });
      record(sessionId, { type: "run.completed", status: "completed", sessionId,
        stopReason: "completed", timestamp: new Date().toISOString() });
    };
    try {
      await poll();
      markSessionActive(primary, { metadata: scope });
      const { verifierId, attempt } = (await reportVerification(task.id, "ready", "Counted mentally", primary)).verification!;
      sessions.push(verifierId);
      const approve = async () => {
        markSessionActive(verifierId, { metadata: scope });
        const post = (body: object) => fetch(`http://127.0.0.1:${port}/api/tasks/${task.id}/verification`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "approve", sessionId: verifierId, attempt, text: "Verified ten letters", ...body }),
        });
        if (name === "mixed reply") {
          for (const invalid of [42, " ", "x".repeat(801)]) {
            assert.equal((await post({ followUp: invalid })).status, 400);
          }
          assert.equal((await post({ action: "revise", followUp })).status, 400);
        }
        const response = await post({ followUp });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).followUp, followUp);
        await poll();
        assert.deepEqual(updates.next(), []);
        const approval = "I verified and approved the count of 10 letters in “Controller.”";
        finish(verifierId, reply ?? [approval, followUp].filter(Boolean).join(" "));
        await poll();
        assert.deepEqual(updates.next(), []);
      };
      const approvalFirst = order === "approval first" || order === "primary cancelled";
      if (approvalFirst) await approve();
      if (order === "primary cancelled") {
        createTurnRecorder("codex", scope, headlessTurn())(primary, {
          type: "run.cancelled", sessionId: primary, timestamp: new Date().toISOString(), reason: "user_interrupt",
        });
        await poll();
        assert.deepEqual(updates.next(), []);
        return;
      }
      finish(primary, "Controller has 10 letters.");
      await poll();
      assert.deepEqual(updates.next(), []);
      if (!approvalFirst) await approve();
      markSessionActive(primary, { metadata: scope });
      finish(primary, "Which word should I count next?");
      await poll();
      assert.deepEqual(updates.next(), []);
    } finally {
      // Wait for the verification route's background dispatch to release
      // the task lock before the fixture removes its Git worktree.
      await mutateTask(task.id, () => false);
      for (const id of sessions) clearSessionRuntime(id);
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
}

test("Voice delivers only published coordinator words once, independently of requested answers and silent decisions", async () => {
  const { execFileSync } = await import("node:child_process");
  const { withTaskFixture } = await import("./task-fixtures.js");
  const { createTask } = await import("../tasks.js");
  const { ensureCoordinator } = await import("../coordinators.js");
  const { getEvents, getEventsTail, hasDeliveryReceipt } = await import("../sessions.js");
  const { listQueue } = await import("../session-queue.js");
  const { reportVerification, dispatchTaskVerification, publishTaskNotification } = await import("../task-verification.js");
  const { watchCoordinator, coordinatorTurn, readCoordinatorReply, stopWatchingCoordinator } = await import("../voice-replies.js");
  const { voiceRouter } = await import("../../routes/voice.js");
  const { VoiceUpdates } = await import("../../../client/src/lib/voice-updates.js");
  await withTaskFixture([
    { id: "main", name: "main", isMain: true },
    { id: "feature", name: "feature", isMain: false },
  ], async fixture => {
    const { projectId } = fixture;
    const cwd = fixture.worktreePath("feature");
    const main = fixture.worktreePath("main");
    execFileSync("git", ["init", "-q"], { cwd });
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
      "commit", "--allow-empty", "-qm", "fixture"], { cwd });
    const { sessionId } = await ensureCoordinator(projectId);
    const app = express();
    app.use("/voice", voiceRouter);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    const port = (server.address() as { port: number }).port;
    const poll = async (): Promise<VoiceTaskState[]> => (await fetch(`http://127.0.0.1:${port}/voice/updates`)).json();
    const updates = new VoiceUpdates();
    const first = watchCoordinator(sessionId, "first");
    const second = watchCoordinator(sessionId, "second");
    try {
      updates.observe(await poll());
      for (const stage of ["approved", "blocked"] as const) {
        const task = await createTask({ projectId, worktreeId: "feature", primarySessionId: stage,
          title: stage, description: "", createdBy: { kind: "coordinator", sessionId } });
        const { verifierId, attempt } = (await reportVerification(task.id, "ready", "Private evidence", stage)).verification!;
        await reportVerification(task.id, stage === "approved" ? "approve" : "blocked", "Private findings", verifierId, attempt);
        await dispatchTaskVerification(task.id, async () => {});
        const message = (await listQueue(sessionId)).find(item => item.verification?.taskId === task.id)!;
        assert.match(message.text, /\[SILENT\]/);
        assert.deepEqual(await poll(), []);
        const publish = (text: string) => publishTaskNotification(projectId, "main", main, sessionId, message, text);
        if (stage === "approved") {
          assert.equal(await publish(" [SILENT] "), false);
          assert.equal(await hasDeliveryReceipt(main, sessionId, message.id), true);
          assert.deepEqual(await getEvents(main, sessionId), []);
          assert.deepEqual(await getEventsTail(main, sessionId, { limit: 1 }), []);
        } else {
          assert.equal(await publish("Which region should receive the rollout?"), true);
        }
        assert.equal(await publish("Duplicate"), false);
      }
      const answer = (id: string, text: string) => {
        const observer = coordinatorTurn(sessionId, id, "codex")!;
        observer.observe({ type: "assistant.text", text });
        observer.observe({ type: "run.completed", sessionId, timestamp: "", status: "completed", stopReason: "completed" });
        observer.finish(true);
        assert.equal(coordinatorTurn(sessionId, id, "codex"), undefined);
      };
      answer("second", "Second answer");
      assert.equal(readCoordinatorReply(first).status, "pending");
      answer("first", "First answer");
      assert.deepEqual(readCoordinatorReply(first), { status: "answered", text: "First answer", clipped: false });
      assert.deepEqual(readCoordinatorReply(second), { status: "answered", text: "Second answer", clipped: false });
      const rows = await poll();
      assert.deepEqual(rows.map(({ event }) => [event?.origin, event?.source, event?.detail]),
        [["proactive", "coordinator", "Which region should receive the rollout?"]]);
      updates.observe(rows);
      assert.equal(updates.next().length, 1);
      updates.delivered(updates.next());
      updates.observe(await poll());
      assert.deepEqual(updates.next(), []);
    } finally {
      stopWatchingCoordinator(first);
      stopWatchingCoordinator(second);
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
