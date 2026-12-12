import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { ensureCoordinator } from "../coordinators.js";
import { coordinatorActivity, markCoordinatorSeen } from "../coordinator-unread.js";
import { getProject } from "../projects.js";
import { dequeueFirst, listQueue, removeFromQueue } from "../session-queue.js";
import { appendEvent, getEvents, getSession } from "../sessions.js";
import { createTask, readTask } from "../tasks.js";
import { dispatchTaskVerification, publishTaskNotification, reportVerification, verificationIsCurrent } from "../task-verification.js";
import { plantSession, withTaskFixture } from "./task-fixtures.js";

test("independent failure stays on task, stale approval is discarded, and the durable reply is delivered once", async () => {
  await withTaskFixture([
    { id: "main", name: "main", isMain: true },
    { id: "feature", name: "feature", isMain: false },
  ], async (fixture) => {
    const cwd = fixture.worktreePath("feature");
    const git = (...args: string[]) => execFileSync("git", args, { cwd });
    git("init", "-q");
    const file = path.join(cwd, "result.txt");
    await fs.writeFile(file, "original\n");
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
    const coordinator = await ensureCoordinator(fixture.projectId);
    const project = (await getProject(fixture.projectId))!;
    const main = fixture.worktreePath("main");
    plantSession(fixture, "feature", { id: "implementation", createdAt: new Date().toISOString() });
    const task = await createTask({
      projectId: fixture.projectId, worktreeId: "feature", title: "Change result",
      description: "Use the full result.", primarySessionId: "implementation",
      createdBy: { kind: "coordinator", sessionId: coordinator.sessionId },
    });
    const dispatch = () => dispatchTaskVerification(task.id, async () => {});
    const report = (action: Parameters<typeof reportVerification>[1], text: string, sessionId: string, attempt?: string) =>
      reportVerification(task.id, action, text, sessionId, attempt);
    await dispatch();
    assert.deepEqual(await listQueue(coordinator.sessionId), []);

    await fs.writeFile(file, "partial\n");
    let work = (await report("ready", "Observed partial result", "implementation")).verification!;
    const { verifierId, attempt } = work;
    await dispatch();
    assert.equal((await getSession(cwd, verifierId))?.worktreeId, "feature");
    const verify = (await listQueue(verifierId))[0];
    assert.match(verify.text, /Observed partial result/);
    assert.doesNotMatch(verify.text, /Use the full result/);
    work = (await report("review", "Check the behavior independently", verifierId, attempt)).verification!;
    const reviewerId = work.reviewerId!;
    assert.notEqual(reviewerId, verifierId);
    await dispatch();
    assert.ok((await readTask(task.id))?.sessionIds.includes(reviewerId));
    assert.equal((await getSession(cwd, reviewerId))?.worktreeId, "feature");
    const review = (await listQueue(reviewerId))[0];
    assert.match(review.text, /Check the behavior independently/);
    assert.doesNotMatch(review.text, /Use the full result/);
    await report("fail", "Only the partial result is present", reviewerId, attempt);
    await assert.rejects(report("approve", "Pass", verifierId, attempt), /Independent review failed/);
    await report("revise", "Write the full result", verifierId, attempt);
    await dispatch();
    const revision = (await listQueue("implementation"))[0];
    assert.match(revision.text, /Write the full result/);
    assert.ok(revision.text.includes(task.id));
    assert.doesNotMatch(revision.text, /Use the full result|Observed partial result/);
    assert.deepEqual(await listQueue(coordinator.sessionId), []);
    assert.equal((await coordinatorActivity(project)).coordinatorUnread, false);

    await fs.writeFile(file, "full\n");
    work = (await report("ready", "Full result observed", "implementation")).verification!;
    await assert.rejects(report("approve", "Pass", verifierId, attempt), /stale/);
    await report("approve", "Checked the full result", verifierId, work.attempt);
    await dispatch();
    const stale = (await listQueue(coordinator.sessionId))[0];
    await fs.writeFile(file, "changed after approval\n");
    assert.equal(await verificationIsCurrent(stale), false);
    assert.equal((await readTask(task.id))?.verification?.stage, "revise");
    await removeFromQueue(coordinator.sessionId, stale.id);

    await fs.writeFile(file, "full\n");
    work = (await report("ready", "Rechecked full result", "implementation")).verification!;
    await report("approve", "Checked the full result again", verifierId, work.attempt);
    await dispatch();
    await dispatch();
    const message = (await dequeueFirst(coordinator.sessionId, { retainCodex: true }))!;
    assert.equal(message.verification?.notify, true);
    assert.equal((await listQueue(coordinator.sessionId)).length, 1);
    assert.equal((await coordinatorActivity(project)).coordinatorUnread, false);
    const publish = () => publishTaskNotification(project.id, "main", main, coordinator.sessionId, message, "Ready for review.");
    assert.equal(await publish(), true);
    // Simulate recovering with the original queue record still present.
    assert.equal(await publish(), false);
    assert.deepEqual((await getEvents(main, coordinator.sessionId)).map(({ type }) => type), ["assistant_response"]);
    assert.equal((await coordinatorActivity(project)).coordinatorUnread, true);

    await appendEvent(main, coordinator.sessionId, {
      type: "assistant_response", id: "later", sessionId: coordinator.sessionId, timestamp: new Date().toISOString(), data: {},
    });
    await markCoordinatorSeen(project, coordinator.sessionId, message.id);
    assert.equal((await coordinatorActivity(project)).coordinatorUnread, true);
    await markCoordinatorSeen(project, coordinator.sessionId, "later");
    await markCoordinatorSeen(project, coordinator.sessionId, message.id);
    assert.equal((await coordinatorActivity(project)).coordinatorUnread, false);
  });
});
