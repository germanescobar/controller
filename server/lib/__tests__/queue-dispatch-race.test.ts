import { readCoordinatorReply, stopWatchingCoordinator } from "../voice-replies.js";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import express from "express";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { subscribeProjectEvents } from "../events.js";
import { setProjectCoordinator } from "../projects.js";
import { archiveBlockersFor } from "../archive-blockers.js";
import { createTask, markTaskDone } from "../tasks.js";
import { dispatchTaskVerification, reportVerification } from "../task-verification.js";
import { clearCommandResolverCache } from "../command-resolver.js";
import { getEvents } from "../sessions.js";
import { clearQueue, deferQueuedMessage, enqueue, getQueuePause, listQueue, pauseQueue, removeFromQueue } from "../session-queue.js";
import {
  claimSessionRunStart,
  getSessionRuntime,
  hasLiveSessionRunLease,
  releaseSessionRunLease,
  releaseSessionRunStart,
} from "../session-runtime.js";
import { runQueueRecovery } from "../queue-recovery.js";
import { getProjectWorktrees } from "../worktrees.js";
import { projectStoreDir, sessionQueuesDir } from "../paths.js";
import {
  advanceSessionQueueFromConsumer,
  sendBySessionIdRouter,
  sessionsRouter,
} from "../../routes/sessions.js";
import { waitForRunLeasesReleased } from "./run-lease-teardown.js";

const run = promisify(execFile);

// Session runtimes and queue locks live in this process, so a session id
// shared across tests lets one hung turn fail every later test (issue #566).
let dispatchEnvCount = 0;

async function withDispatchEnv(
  exercise: (env: {
    baseUrl: string;
    projectId: string;
    worktreeId: string;
    sessionId: string;
    projectPath: string;
    startsFile: string;
  }) => Promise<void>
): Promise<void> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "queue-dispatch-"));
  const previousHome = process.env.CONTROLLER_HOME;
  const previousPath = process.env.PATH;
  process.env.CONTROLLER_HOME = home;
  process.env.PATH = `${path.join(home, "bin")}${path.delimiter}${previousPath ?? ""}`;
  const projectPath = path.join(home, "source");
  const projectId = "dispatch-project";
  const sessionId = `dispatch-target-${++dispatchEnvCount}`;
  const startsFile = path.join(home, "starts.txt");
  await fs.mkdir(projectPath, { recursive: true });
  await fs.mkdir(path.join(home, "bin"));
  await run("git", ["init", "--initial-branch=main"], { cwd: projectPath });
  await fs.writeFile(path.join(projectPath, "README.md"), "test\n");
  await fs.writeFile(path.join(home, "projects.json"), JSON.stringify([{
    id: projectId, name: "dispatch", path: projectPath, createdAt: new Date().toISOString(),
  }]));
  const worktree = (await getProjectWorktrees(projectId)).find((item) => item.isMain);
  assert.ok(worktree);
  const sessionsDir = path.join(projectStoreDir(projectPath), "sessions");
  await fs.mkdir(sessionsDir, { recursive: true });
  for (const id of ["dispatch-parent", sessionId]) {
    await fs.writeFile(path.join(sessionsDir, `${id}.json`), JSON.stringify({
      id, title: id, workingDirectory: projectPath, worktreeId: worktree.id,
      projectId, provider: "anita", model: "", mode: "default", status: "active",
      createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(),
    }));
  }
  await fs.writeFile(path.join(home, "bin", "anita"), `#!/usr/bin/env bash
set -e
printf 'start\\n' >> '${startsFile}'
sleep 0.2
printf '%s\\n' '{"type":"run.started","sessionId":"${sessionId}","timestamp":"2026-01-01T00:00:00.000Z"}'
sleep 0.2
printf '%s\\n' '{"type":"run.completed","sessionId":"${sessionId}","timestamp":"2026-01-01T00:00:01.000Z"}'
`, { mode: 0o755 });
  clearCommandResolverCache();

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    // Simulate disconnect precisely when the route has accepted the POST.
    if (req.get("x-drop-receipt")) {
      res.json = () => { res.destroy(); return res; };
    }
    next();
  });
  app.use("/api/sessions", sendBySessionIdRouter);
  app.use("/api/projects", sessionsRouter);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await exercise({
      baseUrl: `http://127.0.0.1:${address.port}`,
      projectId, worktreeId: worktree.id, sessionId, projectPath, startsFile,
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    clearCommandResolverCache();
    if (previousHome === undefined) delete process.env.CONTROLLER_HOME;
    else process.env.CONTROLLER_HOME = previousHome;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (await waitForRunLeasesReleased(home)) await fs.rm(home, { recursive: true, force: true });
  }
}

/** Snapshot queue/run state so a dispatch timeout explains itself (issue #566). */
async function queueDiagnostics(projectPath: string, sessionId: string, startsFile?: string): Promise<string> {
  const settle = async <T>(read: () => Promise<T>): Promise<T | string> => {
    try {
      return await read();
    } catch (error) {
      return `unavailable: ${error instanceof Error ? error.message : String(error)}`;
    }
  };
  const runtime = getSessionRuntime(sessionId);
  return JSON.stringify({
    runtime: { active: runtime.active, submissionId: runtime.submissionId },
    liveLease: await settle(() => hasLiveSessionRunLease(sessionId)),
    queue: await settle(async () => (await listQueue(sessionId)).map((item) => ({
      id: item.id, origin: item.origin, text: item.text.slice(0, 80), submissionId: item.submissionId, claim: item.claim,
      retryAfter: item.retryAfter, verificationFailure: item.verification?.failure,
    }))),
    queueFiles: await settle(() => fs.readdir(sessionQueuesDir())),
    events: await settle(async () => (await getEvents(projectPath, sessionId)).map((event) => event.type)),
    starts: startsFile ? await settle(() => fs.readFile(startsFile, "utf8")) : undefined,
  });
}

async function waitForRun(projectPath: string, sessionId: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const events = await getEvents(projectPath, sessionId);
    if (
      events.some((event) => event.type === "user_message") &&
      !getSessionRuntime(sessionId).active &&
      !await hasLiveSessionRunLease(sessionId)
    ) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for queued run to finish: ${await queueDiagnostics(projectPath, sessionId)}`);
}

test("idle send and a concurrent consumer tick dispatch one run and one user message", async () => {
  await withDispatchEnv(async (env) => {
    const response = await fetch(`${env.baseUrl}/api/sessions/${env.sessionId}/send-from`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ fromSessionId: "dispatch-parent", message: "hello" }),
    });
    assert.equal(response.status, 201);
    await advanceSessionQueueFromConsumer(env.projectId, env.worktreeId, env.sessionId);
    await waitForRun(env.projectPath, env.sessionId);
    assert.equal((await fs.readFile(env.startsFile, "utf-8")).trim(), "start");
    const events = await getEvents(env.projectPath, env.sessionId);
    assert.equal(events.filter((event) => event.type === "user_message").length, 1);
    assert.deepEqual(await listQueue(env.sessionId), []);
  });
});

test("send starts behind a pending wake and leaves the wake scheduled", async () => {
  await withDispatchEnv(async (env) => {
    const wake = await enqueue(env.sessionId, {
      text: "later", visibleText: "later", origin: "wake", provider: "anita",
      model: "", mode: "default", attachmentIds: [],
      runAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const response = await fetch(`${env.baseUrl}/api/sessions/${env.sessionId}/send-from`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ fromSessionId: "dispatch-parent", message: "now" }),
    });
    assert.equal(response.status, 201);
    await waitForRun(env.projectPath, env.sessionId);
    assert.equal((await fs.readFile(env.startsFile, "utf-8")).trim(), "start");
    assert.deepEqual((await listQueue(env.sessionId)).map((item) => item.id), [wake.id]);
    const messages = (await getEvents(env.projectPath, env.sessionId)).filter((event) => event.type === "user_message");
    assert.equal(messages.length, 1);
    assert.equal(messages[0].data.origin, "send");
  });
});

test("sending a new message resumes a paused queue", async () => {
  await withDispatchEnv(async (env) => {
    await pauseQueue(env.sessionId, "cancelled");
    const response = await fetch(`${env.baseUrl}/api/sessions/${env.sessionId}/send-from`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ fromSessionId: "dispatch-parent", message: "resume" }),
    });
    assert.equal(response.status, 201);
    await waitForRun(env.projectPath, env.sessionId);
    assert.equal(await getQueuePause(env.sessionId), null);
    assert.equal((await fs.readFile(env.startsFile, "utf-8")).trim(), "start");
    assert.deepEqual(await listQueue(env.sessionId), []);
  });
});

test("two racing queue dispatch attempts start one run", async () => {
  await withDispatchEnv(async (env) => {
    await enqueue(env.sessionId, {
      text: "race", visibleText: "race", provider: "anita", model: "",
      mode: "default", attachmentIds: [],
    });
    await Promise.all([
      advanceSessionQueueFromConsumer(env.projectId, env.worktreeId, env.sessionId),
      advanceSessionQueueFromConsumer(env.projectId, env.worktreeId, env.sessionId),
    ]);
    await waitForRun(env.projectPath, env.sessionId);
    assert.equal((await fs.readFile(env.startsFile, "utf-8")).trim(), "start");
    const events = await getEvents(env.projectPath, env.sessionId);
    assert.equal(events.filter((event) => event.type === "user_message").length, 1);
  });
});

test("two server processes sharing a home dispatch one sent message once", async () => {
  await withDispatchEnv(async (env) => {
    const childCode = `
      import express from "express";
      import http from "node:http";
      import { advanceSessionQueueFromConsumer } from ${JSON.stringify(new URL("../../routes/sessions.ts", import.meta.url).href)};
      const app = express();
      app.post("/advance", async (_req, res) => {
        await advanceSessionQueueFromConsumer(${JSON.stringify(env.projectId)}, ${JSON.stringify(env.worktreeId)}, ${JSON.stringify(env.sessionId)});
        res.end();
      });
      const server = http.createServer(app);
      server.listen(0, "127.0.0.1", () => console.log(server.address().port));
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", childCode], {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      const port = await new Promise<number>((resolve, reject) => {
        let output = "";
        child.stdout.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          const line = output.split("\n")[0];
          if (/^\d+$/.test(line)) resolve(Number(line));
        });
        child.once("error", reject);
        child.once("exit", (code) => reject(new Error(`Second server exited before ready: ${code}`)));
      });
      const send = fetch(`${env.baseUrl}/api/sessions/${env.sessionId}/send-from`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ fromSessionId: "dispatch-parent", message: "hello" }),
      });
      const advance = fetch(`http://127.0.0.1:${port}/advance`, { method: "POST" });
      const [sent, advanced] = await Promise.all([send, advance]);
      assert.equal(sent.status, 201);
      assert.equal(advanced.status, 200);
      await waitForRun(env.projectPath, env.sessionId);
      assert.equal((await fs.readFile(env.startsFile, "utf-8")).trim(), "start");
      assert.equal((await getEvents(env.projectPath, env.sessionId)).filter((event) => event.type === "user_message").length, 1);
    } finally {
      child.kill();
    }
  });
});

test("a direct resume refuses a second concurrent run", async () => {
  await withDispatchEnv(async (env) => {
    const url = new URL(`${env.baseUrl}/api/projects/${env.projectId}/sessions/stream`);
    url.searchParams.set("worktreeId", env.worktreeId);
    url.searchParams.set("resumeSessionId", env.sessionId);
    url.searchParams.set("provider", "anita");
    url.searchParams.set("message", "first");
    const first = await fetch(url);
    assert.equal(first.status, 200);
    url.searchParams.set("message", "second");
    const second = await fetch(url);
    assert.equal(second.status, 409);
    await first.text();
    await waitForRun(env.projectPath, env.sessionId);
    assert.equal((await fs.readFile(env.startsFile, "utf-8")).trim(), "start");
  });
});

test("a direct resume that fails preflight drains a message queued behind its lease", async () => {
  await withDispatchEnv(async (env) => {
    await enqueue(env.sessionId, {
      text: "after failure", visibleText: "after failure", provider: "anita",
      model: "", mode: "default", attachmentIds: [],
    });
    const url = new URL(`${env.baseUrl}/api/projects/${env.projectId}/sessions/stream`);
    url.searchParams.set("worktreeId", env.worktreeId);
    url.searchParams.set("resumeSessionId", env.sessionId);
    url.searchParams.set("provider", "unavailable-provider");
    url.searchParams.set("message", "fails preflight");
    const response = await fetch(url);
    assert.equal(response.status, 400);
    await waitForRun(env.projectPath, env.sessionId);
    assert.equal((await fs.readFile(env.startsFile, "utf-8")).trim(), "start");
    assert.equal((await getEvents(env.projectPath, env.sessionId)).filter((event) => event.type === "user_message").length, 1);
    assert.deepEqual(await listQueue(env.sessionId), []);
  });
});

test("owner recovery tick dispatches a plain queue behind a stale lease once", async () => {
  await withDispatchEnv(async (env) => {
    await enqueue(env.sessionId, {
      text: "recover", visibleText: "recover", provider: "anita",
      model: "", mode: "default", attachmentIds: [],
    });
    const lockDir = path.join(sessionQueuesDir(), `${env.sessionId}.run.lock`);
    await fs.mkdir(lockDir);
    const stale = new Date(Date.now() - 60_000);
    await fs.utimes(lockDir, stale, stale);
    const deps = { advanceSessionQueue: advanceSessionQueueFromConsumer };
    await Promise.all([runQueueRecovery(deps), runQueueRecovery(deps)]);
    await waitForRun(env.projectPath, env.sessionId);
    assert.equal((await fs.readFile(env.startsFile, "utf-8")).trim(), "start");
    assert.equal((await getEvents(env.projectPath, env.sessionId)).filter((event) => event.type === "user_message").length, 1);
    assert.deepEqual(await listQueue(env.sessionId), []);
  });
});

test("owner recovery dispatches a ready message behind a pending wake", async () => {
  await withDispatchEnv(async (env) => {
    const wake = await enqueue(env.sessionId, {
      text: "later", visibleText: "later", origin: "wake", provider: "anita",
      model: "", mode: "default", attachmentIds: [],
      runAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await enqueue(env.sessionId, {
      text: "recover", visibleText: "recover", provider: "anita",
      model: "", mode: "default", attachmentIds: [],
    });
    await runQueueRecovery({ advanceSessionQueue: advanceSessionQueueFromConsumer });
    await waitForRun(env.projectPath, env.sessionId);
    assert.deepEqual((await listQueue(env.sessionId)).map((item) => item.id), [wake.id]);
  });
});

test("owner recovery tick leaves a live lease alone", async () => {
  await withDispatchEnv(async (env) => {
    await enqueue(env.sessionId, {
      text: "wait", visibleText: "wait", provider: "anita",
      model: "", mode: "default", attachmentIds: [],
    });
    assert.equal(await claimSessionRunStart(env.sessionId), true);
    try {
      await runQueueRecovery({ advanceSessionQueue: advanceSessionQueueFromConsumer });
      assert.equal((await listQueue(env.sessionId)).length, 1);
      await assert.rejects(fs.readFile(env.startsFile), { code: "ENOENT" });
    } finally {
      releaseSessionRunStart(env.sessionId);
      await releaseSessionRunLease(env.sessionId);
    }
  });
});

for (const reason of ["cancelled", "user_input"] as const) {
  test(`${reason} pauses queued work until an explicit resume`, async () => {
    await withDispatchEnv(async (env) => {
      const firstEvent = reason === "cancelled"
        ? JSON.stringify({ type: "run.cancelled", sessionId: env.sessionId, reason: "user_interrupt" })
        : "{\"type\":\"user.input_requested\",\"id\":\"request-1\",\"questions\":[]}";
      await fs.writeFile(path.join(path.dirname(env.startsFile), "bin", "anita"), `#!/usr/bin/env bash
set -e
printf 'start\\n' >> '${env.startsFile}'
printf '%s\\n' '{"type":"run.started","sessionId":"${env.sessionId}","timestamp":"2026-01-01T00:00:00.000Z"}'
if [ "$(wc -l < '${env.startsFile}')" -eq 1 ]; then
  printf '%s\\n' '${firstEvent}'
else
  printf '%s\\n' '{"type":"run.completed","sessionId":"${env.sessionId}","timestamp":"2026-01-01T00:00:01.000Z"}'
fi
`, { mode: 0o755 });
      clearCommandResolverCache();
      await enqueue(env.sessionId, {
        text: "queued", visibleText: "queued", provider: "anita",
        model: "", mode: "default", attachmentIds: [],
      });
      const url = new URL(`${env.baseUrl}/api/projects/${env.projectId}/sessions/stream`);
      url.searchParams.set("worktreeId", env.worktreeId);
      url.searchParams.set("resumeSessionId", env.sessionId);
      url.searchParams.set("provider", "anita");
      url.searchParams.set("message", "first");
      const first = await fetch(url);
      assert.equal(first.status, 200);
      await first.text();
      assert.equal(await getQueuePause(env.sessionId), reason);
      await runQueueRecovery({ advanceSessionQueue: advanceSessionQueueFromConsumer });
      assert.equal((await listQueue(env.sessionId)).length, 1);
      assert.equal((await fs.readFile(env.startsFile, "utf-8")).trim(), "start");

      url.searchParams.set("message", "resume");
      const resumed = await fetch(url);
      assert.equal(resumed.status, 200);
      await resumed.text();
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const starts = (await fs.readFile(env.startsFile, "utf-8")).trim().split("\n").length;
        if (starts === 3 && (await listQueue(env.sessionId)).length === 0 && !getSessionRuntime(env.sessionId).active) break;
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(await getQueuePause(env.sessionId), null);
      assert.deepEqual(await listQueue(env.sessionId), []);
      assert.equal((await fs.readFile(env.startsFile, "utf-8")).trim().split("\n").length, 3);
      const events = await getEvents(env.projectPath, env.sessionId);
      assert.equal(events.filter((event) => event.type === "user_message" && event.data.text === "queued").length, 1);
    });
  });
}

test("a malformed queue does not keep a completed stream open", async () => {
  await withDispatchEnv(async (env) => {
    const url = new URL(`${env.baseUrl}/api/projects/${env.projectId}/sessions/stream`);
    url.searchParams.set("worktreeId", env.worktreeId);
    url.searchParams.set("resumeSessionId", env.sessionId);
    url.searchParams.set("provider", "anita");
    url.searchParams.set("message", "finish despite broken queue");
    const response = await fetch(url);
    assert.equal(response.status, 200);
    await fs.mkdir(sessionQueuesDir(), { recursive: true });
    await fs.writeFile(path.join(sessionQueuesDir(), `${env.sessionId}.json`), "{truncated");
    const stream = await response.text();
    assert.match(stream, /"type":"done"/);
    assert.equal(getSessionRuntime(env.sessionId).active, false);
  });
});

for (const timing of ["before", "during", "at publication of", "after", "with lost receipt during", "by voice during"] as const) {
  test(`coordinator Send ${timing} verification notification processes both turns once`, async (t) => {
    await withDispatchEnv(async ({ projectId, worktreeId, projectPath, sessionId, startsFile, baseUrl }) => {
      await run("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org",
        "commit", "--allow-empty", "-m", "initial"], { cwd: projectPath });
      await setProjectCoordinator(projectId, sessionId);
      const task = await createTask({
        projectId, worktreeId, primarySessionId: "dispatch-parent",
        title: "Test delivery", description: "Check the change",
        createdBy: { kind: "coordinator", sessionId },
      });
      const work = (await reportVerification(task.id, "ready", "done", "dispatch-parent")).verification!;
      await reportVerification(task.id, "approve", "verified", work.verifierId, work.attempt);

      // Gate the first provider turn so the test controls publication.
      const gate = startsFile + ".release";
      await fs.writeFile(path.join(path.dirname(startsFile), "bin", "anita"), `#!/bin/bash
case "$*" in
  *"Internal delegated task event."*) reply=Verified ;;
  *"My question"*) reply=Answered ;;
  *) exit 1 ;;
esac
echo "$reply" >> '${startsFile}'
echo '{"type":"run.started","sessionId":"${sessionId}"}'
while [[ ! -f '${gate}' && -d '${projectPath}' ]]; do sleep 0.02; done
echo '{"type":"assistant.text.delta","text":"'"$reply"'"}'
echo '{"type":"run.completed","sessionId":"${sessionId}"}'
`);
      const url = `${baseUrl}/api/projects/${projectId}/sessions`;
      const voice = timing === "by voice during";
      const submissionId = voice ? "voice-12345678-0000-4000-8000-000000000001" : "send-original";
      let token: string | undefined;
      const send = async (dropReceipt = false) => {
        const response = await fetch(`${url}/${sessionId}/queue`, {
          method: "POST",
          headers: { "content-type": "application/json", ...(dropReceipt ? { "x-drop-receipt": "1" } : {}) },
          body: JSON.stringify({
            origin: "user", provider: "anita", model: "", text: "My question", submissionId, voice,
          }),
        });
        assert.equal(response.status, 200);
        const receipt = await response.json();
        if (voice) {
          assert.ok(receipt.token);
          token ??= receipt.token;
          assert.equal(receipt.token, token);
        }
        if (timing === "before" || timing === "after") assert.equal(receipt.waiting, false);
        if (timing === "during" || receipt.existing) assert.equal(receipt.waiting, true);
        return receipt.message;
      };
      const waitUntil = async (condition: () => Promise<boolean>, label = "provider") => {
        const deadline = Date.now() + 15_000;
        while (!await condition()) {
          if (Date.now() > deadline) {
            assert.fail(`Timed out waiting for ${label}: ${await queueDiagnostics(projectPath, sessionId, startsFile)}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      };
      if (timing === "before") await send();
      else await dispatchTaskVerification(task.id);
      await waitUntil(async () => fs.stat(startsFile).then(() => true, () => false));
      assert.equal(getSessionRuntime(sessionId).submissionId, timing === "before" ? "send-original" : undefined);
      if (timing === "before") await dispatchTaskVerification(task.id);
      if (timing === "during") {
        // An idle client that has not polled the runtime yet used to lose this send.
        const stream = await fetch(`${url}/stream?worktreeId=${worktreeId}&resumeSessionId=${sessionId}&message=My%20question`);
        assert.equal(stream.status, 409);
        assert.deepEqual((await (await fetch(`${url}/${sessionId}/queue`)).json()).queue, []);
        await send();
      }
      if (voice || timing === "with lost receipt during") {
        await assert.rejects(send(true), /fetch failed/);
        assert.equal(await send(), null, "retry while waiting must acknowledge the existing submission");
        assert.equal((await listQueue(sessionId)).filter((item) => item.origin === "user").length, 1);
      }
      if (timing === "at publication of") {
        // Publication is synchronous. Block the owner's lease cleanup until
        // the HTTP handler has acknowledged the POST, even on slow machines.
        const releaseFile = path.join(await fs.realpath(sessionQueuesDir()), sessionId + ".run.lock.json");
        const remove = fs.rm;
        let published = false;
        let releasing = false;
        let resumeRelease!: () => void;
        const accepted = new Promise<void>((resolve) => { resumeRelease = resolve; });
        const unsubscribe = subscribeProjectEvents((event) => {
          if (event.type === "session_updated" && event.sessionId === sessionId) published = true;
        });
        t.after(unsubscribe);
        t.mock.method(fs, "rm", async (file: Parameters<typeof remove>[0], options?: Parameters<typeof remove>[1]) => {
          if (file === releaseFile) {
            releasing = true;
            await accepted;
          }
          return remove(file, options);
        });
        try {
          await fs.writeFile(gate, "");
          await waitUntil(async () => releasing);
          assert.ok(published);
          assert.ok(await send());
          assert.equal(await hasLiveSessionRunLease(sessionId), true);
          assert.deepEqual((await listQueue(sessionId)).map((item) => item.text), ["My question"]);
        } finally {
          resumeRelease();
        }
      } else {
        await fs.writeFile(gate, "");
      }
      if (timing === "after") {
        await waitUntil(async () => !getSessionRuntime(sessionId).active && !(await listQueue(sessionId)).length);
        await send();
      }
      await waitUntil(async () => !getSessionRuntime(sessionId).active &&
        !(await listQueue(sessionId)).length && (await getEvents(projectPath, sessionId))
          .filter((event) => event.type === "assistant_response").length === 2);
      if (voice || timing === "with lost receipt during") {
        assert.equal(await send(), null, "reloading the draft after drain must not dispatch a second turn");
        assert.deepEqual(await listQueue(sessionId), []);
      }
      if (voice) {
        assert.ok(token);
        assert.deepEqual(readCoordinatorReply(token), { status: "answered", text: "Answered", clipped: false });
        stopWatchingCoordinator(token);
        const playback = () => fetch(`${url}/${sessionId}/playback`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: "play-12345678-0000-4000-8000-000000000002", kind: "reply", submissionId, text: "Spoken." }),
        });
        const responses = await Promise.all([playback(), playback()]);
        assert.deepEqual(responses.map(r => r.status), [204, 204]);
        const events = await getEvents(projectPath, sessionId);
        assert.equal(events.filter(e => e.type === "voice_playback").length, 1);
        assert.equal(events.findLast(e => e.type === "assistant_response")?.data.submissionId, submissionId);
        assert.equal(events.find(e => e.type === "assistant_response")?.data.submissionId, undefined);
      }
      assert.deepEqual((await fs.readFile(startsFile, "utf8")).trim().split("\n"),
        timing === "before" ? ["Answered", "Verified"] : ["Verified", "Answered"]);
      for (const suffix of ["", "&limit=100"]) {
        const events = await (await fetch(`${url}/${sessionId}/events?worktreeId=${worktreeId}${suffix}`)).json();
        assert.doesNotMatch(JSON.stringify(events), /Internal delegated task event/);
        assert.equal(events.find((event: { type: string }) => event.type === "user_message").data.submissionId, submissionId);
        assert.deepEqual(events.flatMap((event: { type: string; data: { text: string; content: { text: string }[] } }) =>
          event.type === "user_message" ? [event.data.text] :
            event.type === "assistant_response" ? [event.data.content[0].text] : []),
          timing === "before" ? ["My question", "Answered", "Verified"] : ["Verified", "My question", "Answered"]);
      }
    });
  });
}

test("Stop identifies the active coordinator submission even with another send waiting", async () => {
  await withDispatchEnv(async ({ projectId, worktreeId, sessionId, baseUrl, startsFile, projectPath }) => {
    await setProjectCoordinator(projectId, sessionId);
    const url = `${baseUrl}/api/projects/${projectId}/sessions/${sessionId}`;
    await fs.writeFile(path.join(path.dirname(startsFile), "bin", "anita"), `#!/bin/bash
echo '{"type":"run.started","sessionId":"${sessionId}"}'
exec sleep 10
`);
    const send = async (submissionId: string) => {
      const response = await fetch(url + "/queue", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ origin: "user", provider: "anita", model: "", text: "same", submissionId }),
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).waiting, submissionId === "waiting");
    };
    await send("running");
    const deadline = Date.now() + 5000;
    // The CLI user echo precedes run.started. Wait for the actual
    // acknowledgment before stopping the running submission.
    while ((await listQueue(sessionId)).some(item => item.submissionId === "running")) {
      if (Date.now() > deadline) assert.fail("provider did not start");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const turn = (await getEvents(projectPath, sessionId)).find(event => event.type === "user_message");
    assert.equal(turn?.data.origin, "user");
    await send("waiting");
    await pauseQueue(sessionId, "cancelled");
    const response = await fetch(url + "/stop?worktreeId=" + worktreeId, { method: "POST" });
    assert.deepEqual(await response.json(), { ok: true, submissionId: "running" });
    assert.equal(getSessionRuntime(sessionId).submissionId, undefined);
    assert.deepEqual((await listQueue(sessionId)).map(item => item.submissionId), ["waiting"]);
    while (await hasLiveSessionRunLease(sessionId)) {
      if (Date.now() > deadline) assert.fail("stop did not release lease");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
});

test("coordinator receipt follows dispatch precedence and retry reports current placement", async () => {
  await withDispatchEnv(async ({ projectId, sessionId, baseUrl, worktreeId }) => {
    await setProjectCoordinator(projectId, sessionId);
    const url = `${baseUrl}/api/projects/${projectId}/sessions/${sessionId}/queue`;
    const input = { text: "same", visibleText: "same", provider: "anita", model: "", mode: "default", attachmentIds: [] } as const;
    const send = async (submissionId: string) => (await fetch(url, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...input, origin: "user", submissionId }),
    })).json();
    assert.ok(await claimSessionRunStart(sessionId));
    try {
      await enqueue(sessionId, { ...input, attachmentIds: [], origin: "wake", runAt: "2099-01-01T00:00:00Z" });
      await enqueue(sessionId, { ...input, attachmentIds: [], origin: "monitor" });
      const first = await send("first");
      assert.equal(first.waiting, false);
      await deferQueuedMessage(sessionId, first.message.id, "2099-01-01T00:00:00Z");
      const second = await send("second");
      assert.equal(second.waiting, true);
      const snapshot = async () => (await fetch(url + "?submissionId=second")).json();
      assert.equal((await snapshot()).waiting, true);
      await fetch(url + "/" + first.message.id, { method: "DELETE" });
      const retry = await send("second");
      assert.equal(retry.message, null);
      assert.equal(retry.existing.id, second.message.id);
      assert.equal(retry.waiting, false);
      assert.equal((await snapshot()).pending, true);
      await fetch(url + "/" + second.message.id, { method: "DELETE" });
      assert.equal((await snapshot()).pending, false);
    } finally {
      await clearQueue(sessionId);
      releaseSessionRunStart(sessionId);
      await releaseSessionRunLease(sessionId);
      await advanceSessionQueueFromConsumer(projectId, worktreeId, sessionId);
    }
  });
});

test("failed coordinator notification holds only its own task and never publishes the partial reply", async () => {
  await withDispatchEnv(async ({ projectId, worktreeId, projectPath, sessionId, startsFile }) => {
    await run("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org",
      "commit", "--allow-empty", "-m", "initial"], { cwd: projectPath });
    await setProjectCoordinator(projectId, sessionId);
    const task = await createTask({
      projectId, worktreeId, primarySessionId: "dispatch-parent",
      title: "Test delivery", description: "Check the change",
      createdBy: { kind: "coordinator", sessionId },
    });
    const work = (await reportVerification(task.id, "ready", "done", "dispatch-parent")).verification!;
    const approved = await reportVerification(task.id, "approve", "verified", work.verifierId, work.attempt);
    await fs.writeFile(path.join(path.dirname(startsFile), "bin", "anita"), `#!/bin/sh
echo '{"type":"run.started","sessionId":"${sessionId}"}'
echo '{"type":"assistant.text.delta","text":"partial"}'
echo '{"type":"run.failed","sessionId":"${sessionId}","error":"Quota exhausted"}'
`);
    await dispatchTaskVerification(task.id, async () => {});
    await advanceSessionQueueFromConsumer(projectId, worktreeId, sessionId);
    for (let i = 0; i < 250 && getSessionRuntime(sessionId).active; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const { buildTaskViews } = await import("../task-views.js");
    const [view] = await buildTaskViews([approved], [approved]);
    assert.equal(view.status, "needs_attention");
    assert.equal(view.verificationFailure?.text, "Quota exhausted");
    assert.deepEqual((await getEvents(projectPath, sessionId)).map(event => event.type), ["run.failed"]);
    const [item] = await listQueue(sessionId);
    assert.equal(item.verification?.failure?.id, view.verificationFailure?.id);
    assert.equal(await getQueuePause(sessionId), null);

    const queuedBlockers = async () => (await archiveBlockersFor(sessionId)).filter(b => b.kind === "queued-messages");
    assert.deepEqual(await queuedBlockers(), [{ kind: "queued-messages", count: 1 }]);
    const other = await enqueue(sessionId, {
      origin: "user", text: "Next", visibleText: "Next", provider: "anita", model: "", mode: "default", attachmentIds: [],
    });
    await markTaskDone(task.id);
    assert.deepEqual(await listQueue(sessionId), [other]);
    await removeFromQueue(sessionId, other.id);
    assert.deepEqual(await queuedBlockers(), []);
  });
});

for (const origin of ["user", "wake"] as const) {
  for (const stage of ["selected", "dispatching", "acknowledged"] as const) {
    test(`${origin} recovery after a server crash while ${stage}`, async () => {
      await withDispatchEnv(async ({ sessionId, projectId, worktreeId, projectPath, startsFile }) => {
        const { runDueWakes } = await import("../wakes.js");
        const { withSessionQueueTransaction } = await import("../session-queue.js");
        const item = await enqueue(sessionId, {
          origin, text: "once", visibleText: "once", provider: "claude", model: "", mode: "default",
          attachmentIds: [], ...(origin === "wake" ? { runAt: new Date(0).toISOString() } : { submissionId: "retry" }),
        });
        // A normal resume echoes the user message before Claude's init.
        // Keep the provider alive across the simulated dispatcher crash.
        await fs.writeFile(path.join(path.dirname(startsFile), "bin", "claude"), `#!/usr/bin/env bash
owner=$PPID
echo start >> '${startsFile}'
${stage === "dispatching" ? "" : `echo '{"type":"system","subtype":"init","session_id":"${sessionId}"}'`}
${stage === "selected" ? `echo '{"type":"result","subtype":"success","session_id":"${sessionId}"}'` :
  'while [ "$SECONDS" -lt 30 ] && kill -0 "$owner" 2>/dev/null; do sleep 0.05; done'}
`, { mode: 0o755 });
        const childCode = `
          import { existsSync } from "node:fs";
          import { claimSessionRunStart } from "${new URL("../session-runtime.ts", import.meta.url)}";
          import { dequeueFirst, getQueuePause, listQueue } from "${new URL("../session-queue.ts", import.meta.url)}";
          import { getEvents } from "${new URL("../sessions.ts", import.meta.url)}";
          import { advanceSessionQueueFromConsumer } from "${new URL("../../routes/sessions.ts", import.meta.url)}";
          const id = ${JSON.stringify(sessionId)};
          if ("${stage}" === "selected") {
            if (!await claimSessionRunStart(id)) throw Error("lease unavailable");
            await dequeueFirst(id, { claim: true });
          } else {
            await advanceSessionQueueFromConsumer(${JSON.stringify(projectId)}, ${JSON.stringify(worktreeId)}, id);
            while (!existsSync(${JSON.stringify(startsFile)}) || !(await getEvents(${JSON.stringify(projectPath)}, id)).length ||
              ("${stage}" === "acknowledged" && (await listQueue(id)).length)) {
              await new Promise(resolve => setTimeout(resolve, 10));
            }
          }
          await getQueuePause(id); // Wait for any in-flight queue rename to release its lock.
          process.kill(process.pid, "SIGKILL");
        `;
        await assert.rejects(run(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", childCode],
          { timeout: 20_000 }), { signal: "SIGKILL" });
        const remaining = await listQueue(sessionId);
        if (stage === "acknowledged") assert.deepEqual(remaining, []);
        else {
          assert.deepEqual(remaining, [{ ...item, claim: stage }]);
          assert.equal(await removeFromQueue(sessionId, item.id), false);
        }

        // Expire the crashed process's heartbeat without a 30s sleep.
        const stale = new Date(Date.now() - 60_000);
        await fs.utimes(path.join(sessionQueuesDir(), sessionId + ".run.lock"), stale, stale);
        const deps = { advanceSessionQueue: advanceSessionQueueFromConsumer };
        const recover = () => origin === "user" ? runQueueRecovery(deps) : runDueWakes(new Date(), deps);
        await Promise.all([recover(), recover()]);
        if (stage === "selected") await waitForRun(projectPath, sessionId);
        await recover();
        assert.deepEqual(await listQueue(sessionId), []);
        assert.equal((await fs.readFile(startsFile, "utf8")).trim(), "start");
        const events = await getEvents(projectPath, sessionId);
        assert.equal(events.filter(event => event.type === "user_message").length, 1);
        const errors = events.filter(event => event.type === "error");
        assert.equal(errors.length, stage === "dispatching" ? 1 : 0);
        if (errors.length) assert.match(String(errors[0].data.text), /Delivery uncertain.*once/);
        if (item.submissionId) {
          assert.equal(await withSessionQueueTransaction(sessionId, queue => queue.hasSubmission("retry")), true);
        }
      });
    });
  }
}

test("recovery recognizes an existing delivery warning in incomplete history", async () => {
  await withDispatchEnv(async ({ projectPath, sessionId }) => {
    const { appendEvent, eventsFilePath, readEventHistory } = await import("../sessions.js");
    const { beginQueuedDispatch, dequeueFirst } = await import("../session-queue.js");
    const item = await enqueue(sessionId, {
      text: "once", visibleText: "once", provider: "anita", model: "", mode: "default", attachmentIds: [],
    });
    await dequeueFirst(sessionId, { claim: true });
    await beginQueuedDispatch(sessionId, item.id);
    // The previous owner wrote the warning but died before retiring its claim.
    const warning = {
      id: item.id, sessionId, timestamp: new Date().toISOString(), type: "error",
      data: { text: "Delivery uncertain" },
    } as const;
    await appendEvent(projectPath, sessionId, warning);
    await fs.appendFile(eventsFilePath(projectPath, sessionId), '{"torn"');
    await runQueueRecovery({ advanceSessionQueue: advanceSessionQueueFromConsumer });
    assert.deepEqual(await listQueue(sessionId), []);
    assert.deepEqual(await readEventHistory(projectPath, sessionId), { incomplete: true, events: [warning] });
  });
});

for (const outcome of ["start", "rejection"] as const) {
  for (const boundary of ["before persistence", "after acknowledgment"] as const) {
    test(`queued Codex ${outcome} survives a crash ${boundary}`, async () => {
      await withDispatchEnv(async ({ projectId, worktreeId, projectPath }) => {
        const { createUnstartedSession, getSession } = await import("../sessions.js");
        const { withSessionQueueTransaction } = await import("../session-queue.js");
        const sessionId = await createUnstartedSession({ id: worktreeId, path: projectPath }, "First turn",
          { provider: "codex", model: "" });
        const item = await enqueue(sessionId, {
          origin: "user", submissionId: "codex-first", text: "once", visibleText: "once",
          provider: "codex", model: "", mode: "default", attachmentIds: [],
        });
        // Kill the dispatcher at the actual storage boundary. Both paths
        // already wrote a user echo, which alone cannot retire the claim.
        const childCode = `
          import fs from "node:fs/promises";
          import { codexAppServerManager } from "${new URL("../codex-app-server.ts", import.meta.url)}";
          import { sessionQueueFile } from "${new URL("../paths.ts", import.meta.url)}";
          import { advanceSessionQueueFromConsumer } from "${new URL("../../routes/sessions.ts", import.meta.url)}";
          const id = ${JSON.stringify(sessionId)};
          const crash = () => process.kill(process.pid, "SIGKILL");
          codexAppServerManager.startPlanTurn = async (_, emit) => {
            if ("${outcome}" === "rejection") throw new Error("Authentication required");
            emit({ type: "run.started", sessionId: "new-thread", timestamp: new Date().toISOString() });
            return { sessionId: "new-thread", done: Promise.resolve() };
          };
          if ("${boundary}" === "before persistence") {
            const { rename, appendFile } = fs;
            fs.rename = async (from, to) => {
              if (String(to).endsWith("/sessions/" + id + ".json") &&
                  JSON.parse(await fs.readFile(from, "utf8")).providerThreadId === "new-thread") crash();
              return rename(from, to);
            };
            fs.appendFile = async (file, data, ...args) => {
              if (String(data).includes('"type":"run.failed"')) crash();
              return appendFile(file, data, ...args);
            };
          } else {
            const { rename } = fs;
            fs.rename = async (from, to) => {
              await rename(from, to);
              if (to === sessionQueueFile(id) && (await fs.readFile(to, "utf8")) === "[]") crash();
            };
          }
          await advanceSessionQueueFromConsumer(${JSON.stringify(projectId)}, ${JSON.stringify(worktreeId)}, id);
        `;
        await assert.rejects(run(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", childCode],
          { timeout: 20_000 }), { signal: "SIGKILL" });
        const acknowledged = boundary === "after acknowledgment";
        assert.deepEqual(await listQueue(sessionId), acknowledged ? [] : [{ ...item, claim: "dispatching" }]);
        const session = await getSession(projectPath, sessionId);
        if (acknowledged && outcome === "start") {
          assert.equal(session?.providerThreadId, "new-thread");
          assert.ok(!session.unstarted);
        } else {
          assert.equal(session?.unstarted, true);
        }
        const expected = acknowledged && outcome === "rejection" ? ["user_message", "run.failed"] : ["user_message"];
        assert.deepEqual((await getEvents(projectPath, sessionId)).map(event => event.type), expected);

        const stale = new Date(Date.now() - 60_000);
        for (const suffix of acknowledged ? [".run.lock", ".lock"] : [".run.lock"]) {
          await fs.utimes(path.join(sessionQueuesDir(), sessionId + suffix), stale, stale);
        }
        const deps = { advanceSessionQueue: advanceSessionQueueFromConsumer };
        await runQueueRecovery(deps);
        await runQueueRecovery(deps);
        assert.deepEqual(await listQueue(sessionId), []);
        assert.equal(await withSessionQueueTransaction(sessionId, queue => queue.hasSubmission("codex-first")), true);
        const events = await getEvents(projectPath, sessionId);
        assert.deepEqual(events.map(event => event.type), acknowledged ? expected : [...expected, "error"]);
        if (!acknowledged) assert.match(String(events.at(-1)?.data.text), /Delivery uncertain/);
      });
    });
  }
}
