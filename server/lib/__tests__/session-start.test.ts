import test from "node:test";
import type { VoiceTaskState } from "../../../shared/voice.js";
import assert from "node:assert/strict";
import express from "express";
import http from "node:http";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { waitForRunLeasesReleased } from "./run-lease-teardown.js";

/*
 * Issue #190: `POST /api/projects/:projectId/sessions` is the headless
 * companion to `GET /api/projects/:projectId/sessions/stream`. It runs the
 * same persistence + agent-spawn pipeline but returns
 * `{ sessionId, url }` once the agent's first `run.started` event lands
 * so the CLI (or any automation) can hand the sessionId back to a human
 * to follow along in the UI.
 *
 * These tests mount the real `sessionsRouter` against a temp
 * `CONTROLLER_HOME` and stand up a fake `anita` agent on PATH
 * that emits a single `run.started` line and exits. The session file
 * the persistence pipeline writes is then inspected on disk to confirm
 * the side effects the real endpoint is supposed to produce.
 */

async function withSessionStartEnv<T>(
  setup: (ctx: { projectPath: string; worktreePath: string; homeDir: string; binDir: string }) => Promise<void>,
  fn: (env: { projectId: string; worktreeId: string; baseUrl: string; homeDir: string; projectPath: string; worktreePath: string }) => Promise<T>
): Promise<T> {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "session-start-test-"));
  const binDir = await fs.mkdtemp(path.join(os.tmpdir(), "session-start-bin-"));
  const previous = process.env.CONTROLLER_HOME;
  const previousPath = process.env.PATH;
  process.env.CONTROLLER_HOME = homeDir;
  // Prepend the fake-agent bin dir to PATH so the unified `controller` CLI's
  // bare `anita` invocation resolves to our fake script. `spawn(command)` walks
  // PATH itself, but `provider.spawn` passes an absolute path when one is
  // configured; the absolute path wins over PATH.
  process.env.PATH = `${binDir}${path.delimiter}${previousPath ?? ""}`;

  const projectId = "proj-1";
  const projectPath = path.join(homeDir, "source");
  await fs.mkdir(projectPath, { recursive: true });

  // Initialize a real git repo so `getProjectWorktrees` / `ensureMainWorktree`
  // don't blow up on a missing worktree path. The agent path under test doesn't
  // shell out to git, so the repo contents don't matter.
  await runGit(projectPath, ["init", "--initial-branch=main"]);
  await runGit(projectPath, ["config", "user.email", "test@example.com"]);
  await runGit(projectPath, ["config", "user.name", "Test"]);
  await fs.writeFile(path.join(projectPath, "README.md"), "v1\n");
  await runGit(projectPath, ["add", "README.md"]);
  await runGit(projectPath, ["commit", "-m", "v1"]);

  await fs.writeFile(
    path.join(homeDir, "projects.json"),
    JSON.stringify([
      {
        id: projectId,
        name: "demo",
        path: projectPath,
        createdAt: new Date().toISOString(),
      },
    ])
  );

  await setup({ projectPath, worktreePath: projectPath, homeDir, binDir });

  // The command resolver caches resolved absolute paths across calls. The
  // happy-path test's `anita` script lives in a temp binDir that gets
  // deleted in `finally`, so the cache would point at a now-missing
  // binary for the next test. Clearing the cache here gives each test a
  // fresh resolution against the current PATH.
  const { clearCommandResolverCache } = await import("../../lib/command-resolver.js");
  clearCommandResolverCache();

  // Stand up the real router so the new endpoint shares the same validation,
  // skill resolution, and persistence pipeline as the SSE handler.
  const { sessionsRouter, sendBySessionIdRouter } = await import("../../routes/sessions.js");
  const { controllerHomeId } = await import("../paths.js");
  const app = express();
  app.get("/api/instance", (_req, res) => { res.json({ homeId: controllerHomeId() }); });
  app.use(express.json({ limit: "50mb" }));
  app.use("/api/projects", sessionsRouter);
  app.use("/api/voice", (await import("../../routes/voice.js")).voiceRouter);
  app.use("/api/sessions", sendBySessionIdRouter);
  app.use("/api", (await import("../../routes/tasks.js")).tasksRouter);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api/projects/${projectId}`;

  try {
    // `ensureMainWorktree` lazily creates the main worktree row on read, so
    // it is already present in the registry by the time we hit the API.
    const { getProjectWorktrees } = await import("../../lib/worktrees.js");
    const worktrees = await getProjectWorktrees(projectId);
    const main = worktrees.find((w) => w.isMain);
    if (!main) throw new Error("main worktree not found in registry");
    return await fn({
      projectId,
      worktreeId: main.id,
      baseUrl,
      homeDir,
      projectPath,
      worktreePath: projectPath,
    });
  } finally {
    const { codexAppServerManager } = await import("../../lib/codex-app-server.js");
    codexAppServerManager.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previous === undefined) delete process.env.CONTROLLER_HOME;
    else process.env.CONTROLLER_HOME = previous;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (await waitForRunLeasesReleased(homeDir)) await fs.rm(homeDir, { recursive: true, force: true });
    await fs.rm(binDir, { recursive: true, force: true });
  }
}

function runGit(cwd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`git ${args.join(" ")} failed (exit ${code}): ${stderr}`));
    });
    child.on("error", reject);
  });
}

/**
 * Read SSE events from a streaming response until the server closes the
 * connection. Each event is the JSON payload of a `data: …` line; ignored
 * lines (heartbeats, comments) are dropped. The reader tolerates premature
 * closes (the server may end the stream mid-read during shutdown) and
 * surfaces whatever events it had accumulated.
 *
 * Mirrors the helper in `events.test.ts` so this test file stays
 * self-contained — sharing helpers across `__tests__/` files would require
 * a new test-utility module and the duplication is small.
 */
async function readSse(res: Response): Promise<unknown[]> {
  if (!res.body) return [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const out: unknown[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf("\n\n");
      while (idx !== -1) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const dataLine = block
          .split("\n")
          .find((line) => line.startsWith("data: "));
        if (dataLine) {
          try {
            out.push(JSON.parse(dataLine.slice(6)));
          } catch {
            // ignore parse errors
          }
        }
        idx = buffer.indexOf("\n\n");
      }
    }
  } catch (err) {
    // Connection aborted (test teardown) or closed by the server — the
    // events we accumulated so far are still useful for assertions.
    if (
      err &&
      typeof err === "object" &&
      "name" in err &&
      ((err as { name?: string }).name === "AbortError" ||
        (err as { name?: string }).name === "ERR_STREAM_PREMATURE_CLOSE")
    ) {
      // fall through and return what we have
    } else {
      throw err;
    }
  }
  return out;
}

async function readLiveFailures(response: Response) {
  const failures = [];
  for (const item of await readSse(response)) {
    if (!item || typeof item !== "object" || !("event" in item)) continue;
    const event = item.event;
    if (!event || typeof event !== "object" || !("type" in event) || event.type !== "run.failed") continue;
    assert.ok("sessionId" in event && typeof event.sessionId === "string" && event.sessionId);
    assert.ok("eventId" in event && typeof event.eventId === "string" && event.eventId);
    assert.ok("error" in event && typeof event.error === "string");
    failures.push({ sessionId: event.sessionId, eventId: event.eventId, error: event.error });
  }
  return failures;
}

/**
 * Stand up a fake agent binary on PATH. The script emits one
 * `run.started` line (with a deterministic sessionId) and a
 * `run.completed` line, then exits 0. The real provider parser only
 * expects newline-delimited JSON; the controller CLI / the SSE handler
 * already speak that shape, so the test exercises the real end-to-end
 * pipeline (validation → persistence → spawn → event stream → shim
 * response) without depending on a real agent install.
 */
async function installFakeAgent(binDir: string, sessionId: string): Promise<void> {
  // A bash script (not a `node` script) keeps the test independent of
  // any `--system-prompt` parsing the real CLI does. The `cat` loop just
  // keeps stdin open until the orchestrator closes it; we don't actually
  // read it.
  const script = `#!/usr/bin/env bash
set -e
# Emit a single run.started line as soon as we're spawned. The orchestrator's
# shim waits for this event before flushing the {sessionId, url} JSON
# response to the client.
printf '%s\\n' '{"type":"run.started","sessionId":"${sessionId}","timestamp":"2026-01-01T00:00:00.000Z"}'
# Then a run.completed so the SSE handler's close path runs cleanly.
printf '%s\\n' '{"type":"run.completed","sessionId":"${sessionId}","timestamp":"2026-01-01T00:00:00.000Z"}'
# Drain stdin so we exit promptly when the orchestrator closes it.
cat >/dev/null || true
exit 0
`;
  await fs.writeFile(path.join(binDir, "anita"), script, { mode: 0o755 });
}

async function plantParentSession(projectPath: string, parentId: string, provider: string): Promise<void> {
  const { projectStoreDir } = await import("../../lib/paths.js");
  const sessionsDir = path.join(projectStoreDir(projectPath), "sessions");
  await fs.mkdir(sessionsDir, { recursive: true });
  await fs.writeFile(path.join(sessionsDir, `${parentId}.json`), JSON.stringify({
    id: parentId,
    workingDirectory: projectPath,
    model: "",
    provider,
    messages: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    lastActiveAt: "2026-01-01T00:00:00.000Z",
    status: "active",
  }));
}

test("POST /api/projects/:projectId/sessions returns sessionId + url and persists the session", async () => {
  const sessionId = "sess-issue-190";
  await withSessionStartEnv(
    async ({ binDir }) => {
      await installFakeAgent(binDir, sessionId);
    },
    async ({ baseUrl, worktreeId, projectPath }) => {
      const res = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          worktreeId,
          message: "Work on issue 190.",
          provider: "anita",
        }),
      });
      const body = (await res.json()) as {
        sessionId?: string;
        url?: string;
        error?: string;
      };
      assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(body)}`);
      assert.equal(body.sessionId, sessionId, "sessionId should match the agent's run.started id");
      assert.match(body.url ?? "", new RegExp(`controller://project/.+/worktree/.+/session/${sessionId}`));

      // The persistence layer should have written the session file under
      // the worktree's Controller-home store, with the user_message event
      // we sent in the request.
      const { projectStoreDir } = await import("../../lib/paths.js");
      const storeDir = projectStoreDir(projectPath);
      const sessionFile = path.join(storeDir, "sessions", `${sessionId}.json`);
      const eventsFile = path.join(storeDir, "events", `${sessionId}.jsonl`);
      const sessionContent = await fs.readFile(sessionFile, "utf-8");
      const session = JSON.parse(sessionContent);
      assert.equal(session.id, sessionId);
      assert.equal(session.provider, "anita");
      assert.equal(session.worktreeId, worktreeId);

      const eventsContent = await fs.readFile(eventsFile, "utf-8");
      const lines = eventsContent.split("\n").filter(Boolean);
      const types = lines.map((line) => JSON.parse(line).type as string);
      assert.ok(
        types.includes("user_message"),
        `user_message should be persisted; got types: ${types.join(", ")}`
      );
    }
  );
});

test("POST /api/projects/:projectId/sessions returns 400 for missing message", async () => {
  await withSessionStartEnv(
    async () => {
      // No fake agent — the request should never reach the spawn step.
    },
    async ({ baseUrl, worktreeId }) => {
      const res = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ worktreeId }),
      });
      const body = (await res.json()) as { error?: string };
      assert.equal(res.status, 400);
      assert.match(body.error ?? "", /message is required/);
    }
  );
});

test("POST /api/projects/:projectId/sessions returns 400 for missing worktreeId", async () => {
  await withSessionStartEnv(
    async () => {
      // No fake agent — the request should never reach the spawn step.
    },
    async ({ baseUrl }) => {
      const res = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "hello" }),
      });
      const body = (await res.json()) as { error?: string };
      assert.equal(res.status, 400);
      assert.match(body.error ?? "", /worktreeId is required/);
    }
  );
});

test("POST /api/projects/:projectId/sessions returns 404 for unknown project", async () => {
  // No real setup needed: a request with an unknown project id should fail
  // before any work happens, returning a clean 404.
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "session-start-404-"));
  const previous = process.env.CONTROLLER_HOME;
  process.env.CONTROLLER_HOME = homeDir;
  const { clearCommandResolverCache } = await import("../../lib/command-resolver.js");
  clearCommandResolverCache();
  let server: http.Server | null = null;
  try {
    const { sessionsRouter, sendBySessionIdRouter } = await import("../../routes/sessions.js");
    const app = express();
    app.use(express.json({ limit: "50mb" }));
    app.use("/api/projects", sessionsRouter);
  app.use("/api/voice", (await import("../../routes/voice.js")).voiceRouter);
  app.use("/api/sessions", sendBySessionIdRouter);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/projects/no-such-project/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ worktreeId: "wt-1", message: "hello" }),
    });
    const body = (await res.json()) as { error?: string };
    assert.equal(res.status, 404);
    assert.match(body.error ?? "", /Project not found/);
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    if (previous === undefined) delete process.env.CONTROLLER_HOME;
    else process.env.CONTROLLER_HOME = previous;
    if (await waitForRunLeasesReleased(homeDir)) await fs.rm(homeDir, { recursive: true, force: true });
  }
});

test("POST /api/projects/:projectId/sessions surfaces a 500 when the agent never reports run.started", async () => {
  await withSessionStartEnv(
    async ({ binDir }) => {
      // Fake agent that emits a run.failed event instead of run.started.
      // The shim's lastError tracking should surface the failure to the
      // client instead of "Agent exited before reporting a sessionId".
      const script = `#!/usr/bin/env bash
set -e
printf '%s\\n' '{"type":"run.failed","sessionId":"","timestamp":"2026-01-01T00:00:00.000Z","error":"agent exploded"}'
cat >/dev/null || true
exit 1
`;
      await fs.writeFile(path.join(binDir, "anita"), script, { mode: 0o755 });
    },
    async ({ baseUrl, worktreeId }) => {
      const res = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          worktreeId,
          message: "Work on issue 190.",
          provider: "anita",
        }),
      });
      const body = (await res.json()) as { error?: string };
      assert.equal(res.status, 500);
      assert.match(body.error ?? "", /agent exploded/);
    }
  );
});

test("new Claude sessions without a model or preference launch Opus 5.6", async () => {
  await withSessionStartEnv(
    async ({ binDir, homeDir }) => {
      const script = `#!/bin/sh
printf '%s\\n' "$@" > "${homeDir}/claude-args"
echo '{"type":"system","subtype":"init","session_id":"claude-default"}'
echo '{"type":"result","subtype":"success","session_id":"claude-default"}'
`;
      await fs.writeFile(path.join(binDir, "claude"), script, { mode: 0o755 });
    },
    async ({ baseUrl, worktreeId, homeDir }) => {
      const res = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ worktreeId, provider: "claude", message: "Hello" }),
      });
      assert.ok(res.ok, await res.text());
      const args = (await fs.readFile(path.join(homeDir, "claude-args"), "utf8")).split("\n");
      assert.equal(args[args.indexOf("--model") + 1], "claude-opus-5-6");
    },
  );
});

test("POST /api/projects/:projectId/sessions falls back to the agent's configured defaultModel when no --model is sent (issue #213)", async () => {
  const sessionId = "sess-issue-213-default-model";
  // The settings file lives at ${CONTROLLER_HOME}/agents.json —
  // the fixture sets CONTROLLER_HOME to `homeDir`, so we can
  // pre-seed it before the request fires.
  await withSessionStartEnv(
    async ({ binDir, homeDir }) => {
      await fs.writeFile(
        path.join(homeDir, "agents.json"),
        JSON.stringify({
          anita: {
            enabled: true,
            path: null,
            defaultModel: "ollama/glm-4.7-flash:latest",
          },
        })
      );
      // Fake anita that dumps its argv to a file the test reads back,
      // then emits run.started + run.completed and exits. The orchestrator
      // resolves the `anita` binary via PATH (with our shim prepended),
      // and `provider.spawn` receives the absolute path, so the shim
      // will see its own argv as `process.argv` only if we use `$@`.
      // Easier path: have the shim echo `$@` into a file at a known
      // location the test fixture knows about.
      const script = `#!/usr/bin/env bash
set -e
# Record the exact argv the orchestrator passed so the test can assert
# which flags made it through (issue #213).
printf '%s\\n' "$*" > "${homeDir}/spawned-args.txt"
# Emit run.started so the preflight shim flushes {sessionId, url}.
printf '%s\\n' '{"type":"run.started","sessionId":"${sessionId}","timestamp":"2026-01-01T00:00:00.000Z"}'
printf '%s\\n' '{"type":"run.completed","sessionId":"${sessionId}","timestamp":"2026-01-01T00:00:00.000Z"}'
cat >/dev/null || true
exit 0
`;
      await fs.writeFile(path.join(binDir, "anita"), script, { mode: 0o755 });
    },
    async ({ baseUrl, worktreeId, homeDir }) => {
      const res = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          worktreeId,
          message: "Test the defaultModel fallback.",
          // Note: no `model` field — the orchestrator must look it up.
          provider: "anita",
        }),
      });
      const body = (await res.json()) as { sessionId?: string; error?: string };
      assert.equal(
        res.status,
        200,
        `expected 200, got ${res.status}: ${JSON.stringify(body)}`
      );
      assert.equal(body.sessionId, sessionId);

      const argvFile = path.join(homeDir, "spawned-args.txt");
      const argv = (await fs.readFile(argvFile, "utf-8")).trim();
      // The recorded argv is a shell-flattened string; tokenize on
      // whitespace to recover the original argv slots.
      const tokens = argv.split(/\s+/);
      const modelIndex = tokens.indexOf("--model");
      assert.ok(
        modelIndex >= 0,
        `expected --model in argv (defaultModel fallback), got: ${argv}`
      );
      assert.equal(
        tokens[modelIndex + 1],
        "ollama/glm-4.7-flash:latest",
        `defaultModel from settings should be forwarded as --model value, got: ${argv}`
      );
    }
  );
});

test("POST /api/projects/:projectId/sessions surfaces a stderr line in the preflight error when the agent crashes before reporting run.started (issue #213)", async () => {
  // Pre-fix, this case returned the generic "Agent exited before reporting
  // a sessionId" — useless for debugging. The fix records the most recent
  // stderr line into `lastError` so the user sees the actual diagnostic.
  await withSessionStartEnv(
    async ({ binDir }) => {
      // The shim writes a recognizable stderr line and exits without ever
      // emitting a `run.started` event. Mirrors the real anita failure
      // mode (model validation error on startup).
      const script = `#!/usr/bin/env bash
set -e
printf '%s\\n' 'Invalid model format: "". Expected "provider/model" (e.g. "ollama/glm-4.7-flash:latest")' >&2
cat >/dev/null || true
exit 1
`;
      await fs.writeFile(path.join(binDir, "anita"), script, { mode: 0o755 });
    },
    async ({ baseUrl, worktreeId }) => {
      const res = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          worktreeId,
          message: "Trigger the stderr-surfacing path.",
          provider: "anita",
        }),
      });
      const body = (await res.json()) as { error?: string };
      assert.equal(res.status, 500);
      assert.match(
        body.error ?? "",
        /Invalid model format/,
        `expected stderr text in preflight error, got: ${JSON.stringify(body)}`
      );
    }
  );
});

test("GET /api/projects/:projectId/sessions/stream appends captured stderr to the synthetic run.failed event (issue #376)", async () => {
  // Issue #376: when an agent child crashes mid-run (e.g. Codex rejecting
  // the argv and printing "Reading prompt from stdin... No prompt provided
  // via stdin." to stderr before exiting 1), the SSE handler must surface
  // that stderr in the synthetic `run.failed` event — not just the generic
  // `${providerName} process exited with code ${code}.` banner. Without
  // the captured stderr the user (and on-call engineer) has no clue what
  // actually broke and has to repro by hand. This test pins the behavior
  // by exercising the full SSE stream end-to-end with a shim that emits
  // run.started, prints a distinctive stderr line, and exits 1.
  const sessionId = "sess-issue-376-synthetic-run-failed";
  const stderrMarker =
    "ISSUE_376_STDERR_MARKER: agent crashed mid-run before producing output";
  await withSessionStartEnv(
    async ({ binDir }) => {
      // The shim emits a real run.started (so the SSE handshake completes
      // and we get a connected stream), then writes a recognizable stderr
      // line, and exits 1 — without ever emitting run.completed or
      // run.failed on stdout. This drives the synthetic run.failed branch
      // in the SSE handler's child.on("close") path with `lastStderrText`
      // populated from the stderr data handler.
      const script = `#!/usr/bin/env bash
set -e
printf '%s\\n' '{"type":"run.started","sessionId":"${sessionId}","timestamp":"2026-01-01T00:00:00.000Z"}'
printf '%s\\n' '${stderrMarker}' >&2
cat >/dev/null || true
exit 1
`;
      await fs.writeFile(path.join(binDir, "anita"), script, { mode: 0o755 });
    },
    async ({ baseUrl, worktreeId }) => {
      // Open the SSE stream directly. We can't use POST here because the
      // synthetic run.failed event fires AFTER the preflight resolves —
      // the POST response just hands back { sessionId, url } and closes,
      // and the synthetic run.failed event then flows to a connected SSE
      // client (the one that owns this turn's stream).
      const res = await fetch(
        `${baseUrl}/sessions/stream?` +
          new URLSearchParams({
            worktreeId,
            message: "Trigger the synthetic-run-failed-with-stderr path.",
            provider: "anita",
          }).toString(),
        {
          headers: { accept: "text/event-stream" },
        }
      );
      assert.equal(
        res.status,
        200,
        `expected 200 from SSE endpoint, got ${res.status}`
      );
      assert.match(
        res.headers.get("content-type") ?? "",
        /text\/event-stream/,
        `expected text/event-stream content-type, got ${res.headers.get("content-type")}`
      );

      const events = await readSse(res);

      // Locate the synthetic run.failed event. The shim does not emit
      // run.completed or run.failed on stdout, so any run.failed that
      // appears in the stream was synthesized by the SSE handler's close
      // path — the exact code path the issue is about.
      const failedEvents = events.filter(
        (event): event is { type: string; event?: { type?: string; error?: string } } =>
          typeof event === "object" &&
          event !== null &&
          (event as { type?: unknown }).type === "anita_event" &&
          (event as { event?: { type?: unknown } }).event?.type === "run.failed"
      );
      assert.ok(
        failedEvents.length >= 1,
        `expected at least one run.failed event in SSE stream, got: ${JSON.stringify(events)}`
      );

      // Concatenate the error fields from every synthetic run.failed in
      // case the orchestrator emits more than one (e.g. an inactivity
      // timeout firing after the exit). The captured stderr should appear
      // in at least one of them.
      const errors = failedEvents
        .map((event) => event.event?.error ?? "")
        .join("\n");
      assert.match(
        errors,
        /process exited with code 1/,
        `synthetic run.failed must include the generic exit-code banner, got: ${JSON.stringify(errors)}`
      );
      assert.match(
        errors,
        /ISSUE_376_STDERR_MARKER/,
        `synthetic run.failed must include the captured stderr marker, got: ${JSON.stringify(errors)}`
      );
    }
  );
});

test("POST /api/projects/:projectId/sessions does not apply defaultModel when resumeSessionId is set (PR #218 review)", async () => {
  // PR review from chatgpt-codex-connector on #218: the defaultModel
  // fallback was firing for resume / follow-up / queue-replay turns,
  // silently changing the model under an existing session when the user
  // edited their Settings default. Gate the fallback to brand-new
  // sessions: when `resumeSessionId` is set, the Settings default must
  // be ignored even if no `model` is supplied on the wire.
  const sessionId = "sess-resume-without-model";
  await withSessionStartEnv(
    async ({ binDir, homeDir }) => {
      await fs.writeFile(
        path.join(homeDir, "agents.json"),
        JSON.stringify({
          anita: {
            enabled: true,
            path: null,
            defaultModel: "ollama/glm-4.7-flash:latest",
          },
        })
      );
      const script = `#!/usr/bin/env bash
set -e
printf '%s\\n' "$*" > "${homeDir}/spawned-args.txt"
printf '%s\\n' '{"type":"run.started","sessionId":"${sessionId}","timestamp":"2026-01-01T00:00:00.000Z"}'
printf '%s\\n' '{"type":"run.completed","sessionId":"${sessionId}","timestamp":"2026-01-01T00:00:00.000Z"}'
cat >/dev/null || true
exit 0
`;
      await fs.writeFile(path.join(binDir, "anita"), script, { mode: 0o755 });
    },
    async ({ baseUrl, worktreeId, homeDir }) => {
      const res = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          worktreeId,
          message: "Resume an existing session.",
          // No `model` on the wire — the Settings default is the
          // obvious temptation for the orchestrator, but the resume
          // path must ignore it.
          provider: "anita",
          resumeSessionId: sessionId,
        }),
      });
      const body = (await res.json()) as { sessionId?: string; error?: string };
      assert.equal(
        res.status,
        200,
        `expected 200, got ${res.status}: ${JSON.stringify(body)}`
      );
      assert.equal(body.sessionId, sessionId);

      const argv = (await fs.readFile(path.join(homeDir, "spawned-args.txt"), "utf-8")).trim();
      const tokens = argv.split(/\s+/);
      // The orchestrator emits `--model <value>` only as a real
      // flag pair, and only between the leading flags and the
      // `--system-prompt` argument. The preamble legitimately
      // mentions `--model` in worked examples (e.g. `branch
      // self ... --agent claude --model opus-5`), so a plain
      // `tokens.includes("--model")` would trip on those when the
      // bash script joins `$*` with spaces. Restrict the check to
      // the flag section before `--system-prompt`: if a real
      // `--model` flag landed, it sits there.
      const sysPromptIdx = tokens.indexOf("--system-prompt");
      const flagSection =
        sysPromptIdx >= 0 ? tokens.slice(0, sysPromptIdx) : tokens;
      const modelIdx = flagSection.indexOf("--model");
      const flagIsReal =
        modelIdx >= 0 &&
        modelIdx + 1 < flagSection.length &&
        !flagSection[modelIdx + 1].startsWith("--");
      assert.ok(
        !flagIsReal,
        `resume must not apply Settings defaultModel, got argv: ${argv}`
      );
    }
  );
});

/*
 * Issue #353: cross-session parent plumbing. The CLI passes `parentId` on
 * the POST body (or as `--parent self`, which the CLI resolves to the
 * calling session via $CONTROLLER_SESSION_ID before the request). The
 * server must:
 *   1. Persist `parentId` on the new session file when present, and
 *      *omit* the field when absent (so the absence is meaningful on
 *      read — coordinators filter `parentId === <self>` client-side).
 *   2. Leave the existing `parentId` alone on the resume path. A later
 *      `--parent` flag on a queue-replay must not re-parent a session.
 *   3. Stamp `CONTROLLER_SESSION_ID` on the agent's env when the
 *      session id is known at spawn time (i.e. on the resume path).
 *      On the brand-new-session path the id isn't known yet — it's
 *      assigned on the agent's first `run.started` event — so the
 *      env var is omitted and the CLI's `--parent self` surfaces a
 *      clear "env var missing" error if the agent tries to spawn
 *      a child before learning its own id.
 *
 * These tests stand up the real `sessionsRouter` so the headless POST
 * endpoint runs through the same `handleSessionStream` code path the
 * composer's SSE call uses, and inspect the persisted session file +
 * the agent's recorded env to lock the contract in.
 */

test("POST /api/projects/:projectId/sessions persists parentId on the session file when supplied (issue #353)", async () => {
  const sessionId = "sess-issue-353-child";
  const parentId = "sess-issue-353-parent";
  await withSessionStartEnv(
    async ({ binDir, projectPath }) => {
      await installFakeAgent(binDir, sessionId);
      await plantParentSession(projectPath, parentId, "anita");
    },
    async ({ baseUrl, worktreeId, projectPath }) => {
      const res = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          worktreeId,
          message: "Spawn a child session with complete instructions.",
          title: "Focused child title",
          provider: "anita",
          parentId,
        }),
      });
      const body = (await res.json()) as { sessionId?: string; error?: string };
      assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(body)}`);
      assert.equal(body.sessionId, sessionId);

      const { projectStoreDir } = await import("../../lib/paths.js");
      const sessionFile = path.join(
        projectStoreDir(projectPath),
        "sessions",
        `${sessionId}.json`
      );
      const session = JSON.parse(await fs.readFile(sessionFile, "utf-8"));
      // The `parentId` round-trips through the headless POST endpoint
      // → `handleSessionStream` → `persistSessionStart` → `saveSession`
      // and lands on the session file as a literal field. The CLI's
      // `sessions list --parent <id>` filter reads it back from here.
      assert.equal(session.title, "Focused child title");
      assert.equal(
        session.parentId,
        parentId,
        `parentId should be persisted on the session file, got: ${JSON.stringify(session)}`
      );
    }
  );
});

test("child start inherits the parent's Codex provider when no provider is specified", async () => {
  const parentId = "sess-codex-parent";
  const sessionId = "sess-codex-child";
  await withSessionStartEnv(
    async ({ binDir, homeDir, projectPath }) => {
      await plantParentSession(projectPath, parentId, "codex");
      await installFakeCodex(binDir, { argvFile: path.join(homeDir, "codex-argv.txt"), sessionId });
      await saveImageAttachment(projectPath, "inheritance-image");
    },
    async ({ baseUrl, worktreeId, projectPath, homeDir }) => {
      const res = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ worktreeId, message: "Spawn from Codex", title: "Codex child", parentId, attachmentIds: ["inheritance-image"] }),
      });
      const body = (await res.json()) as { sessionId?: string; error?: string };
      assert.equal(res.status, 200, body.error);
      assert.equal(body.sessionId, sessionId);
      const { getSession } = await import("../../lib/sessions.js");
      assert.equal((await getSession(projectPath, sessionId))?.provider, "codex");
      assert.equal((await getSession(projectPath, sessionId))?.parentId, parentId);
      assert.equal((await getSession(projectPath, sessionId))?.title, "Codex child");
      assert.match(await fs.readFile(path.join(homeDir, "codex-argv.txt"), "utf-8"), /^app-server /);
    }
  );
});

test("explicit provider overrides the parent's provider", async () => {
  const parentId = "sess-codex-parent";
  const sessionId = "sess-anita-child";
  await withSessionStartEnv(
    async ({ binDir, projectPath }) => {
      await plantParentSession(projectPath, parentId, "codex");
      await installFakeAgent(binDir, sessionId);
    },
    async ({ baseUrl, worktreeId, projectPath }) => {
      const res = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ worktreeId, message: "Use Anita", parentId, provider: "anita" }),
      });
      const body = (await res.json()) as { sessionId?: string; error?: string };
      assert.equal(res.status, 200, body.error);
      const { getSession } = await import("../../lib/sessions.js");
      assert.equal((await getSession(projectPath, sessionId))?.provider, "anita");
    }
  );
});

test("child start rejects a missing parent instead of falling back to the default provider", async () => {
  await withSessionStartEnv(
    async ({ binDir }) => { await installFakeAgent(binDir, "unused-child"); },
    async ({ baseUrl, worktreeId }) => {
      const res = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ worktreeId, message: "Spawn a child", parentId: "missing-parent" }),
      });
      const body = (await res.json()) as { error?: string };
      assert.equal(res.status, 404);
      assert.match(body.error ?? "", /Parent session not found: missing-parent/);
    }
  );
});

test("child start rejects an unsafe parent id", async () => {
  await withSessionStartEnv(
    async () => {},
    async ({ baseUrl, worktreeId }) => {
      const res = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ worktreeId, message: "Spawn a child", parentId: "../outside" }),
      });
      const body = (await res.json()) as { error?: string };
      assert.equal(res.status, 400);
      assert.equal(body.error, "Invalid parent session id");
    }
  );
});

test("child start rejects a parent with an unknown provider", async () => {
  await withSessionStartEnv(
    async ({ projectPath }) => { await plantParentSession(projectPath, "bad-parent", "unavailable-provider"); },
    async ({ baseUrl, worktreeId }) => {
      const res = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ worktreeId, message: "Spawn a child", parentId: "bad-parent" }),
      });
      const body = (await res.json()) as { error?: string };
      assert.equal(res.status, 400);
      assert.match(body.error ?? "", /has no valid agent provider/);
    }
  );
});

test("child start rejects inheritance from a disabled provider", async () => {
  await withSessionStartEnv(
    async ({ homeDir, projectPath }) => {
      await plantParentSession(projectPath, "disabled-parent", "codex");
      await fs.writeFile(path.join(homeDir, "agents.json"), JSON.stringify({ codex: { enabled: false } }));
    },
    async ({ baseUrl, worktreeId }) => {
      const res = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ worktreeId, message: "Spawn a child", parentId: "disabled-parent" }),
      });
      const body = (await res.json()) as { error?: string };
      assert.equal(res.status, 409);
      assert.match(body.error ?? "", /disabled agent provider: codex/);
    }
  );
});

test("POST /api/projects/:projectId/sessions omits parentId on the session file when not supplied (issue #353)", async () => {
  const sessionId = "sess-issue-353-no-parent";
  await withSessionStartEnv(
    async ({ binDir }) => {
      await installFakeAgent(binDir, sessionId);
    },
    async ({ baseUrl, worktreeId, projectPath }) => {
      const res = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          worktreeId,
          message: "Start a session with no parent.",
          provider: "anita",
        }),
      });
      const body = (await res.json()) as { sessionId?: string; error?: string };
      assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(body)}`);
      assert.equal(body.sessionId, sessionId);

      const { projectStoreDir } = await import("../../lib/paths.js");
      const sessionFile = path.join(
        projectStoreDir(projectPath),
        "sessions",
        `${sessionId}.json`
      );
      const session = JSON.parse(await fs.readFile(sessionFile, "utf-8"));
      assert.equal(session.provider, "anita", "starts without a parent keep the default provider");
      assert.equal(session.title, "Start a session with no parent.");
      // The field must be *absent*, not set to `null` or `""`. The
      // CLI's filter is `row.parentId === parentId` — a stored
      // `parentId: ""` would never match a real id, and a stored
      // `parentId: null` would be a surprise for downstream readers.
      assert.ok(
        !Object.prototype.hasOwnProperty.call(session, "parentId"),
        `parentId should be absent from the session file when not supplied, got: ${JSON.stringify(session)}`
      );
    }
  );
});

test("POST /api/projects/:projectId/sessions preserves an existing parentId on resume (issue #353)", async () => {
  // A queue-replay POST that includes BOTH `resumeSessionId` (the
  // session being replayed) and a different `parentId` (e.g. the
  // agent was re-spawned from a different coordinator) must not
  // re-parent the existing session. The new-session-only path in
  // `persistSessionStart` gates `parentId` writes on `!existing`,
  // so a later `--parent` flag is a no-op for resumed sessions.
  const sessionId = "sess-issue-353-resume";
  const originalParentId = "sess-issue-353-original-parent";
  const attemptedParentId = "sess-issue-353-attempted-reparent";
  await withSessionStartEnv(
    async ({ binDir, projectPath }) => {
      await installFakeAgent(binDir, sessionId);
      // Pre-seed the session file as if it had been created by a
      // previous `start` call with `parentId: originalParentId`.
      // `persistSessionStart` will read this with `getSession` and
      // see `existing`, which gates the `parentId` write.
      const { projectStoreDir } = await import("../../lib/paths.js");
      const storeDir = projectStoreDir(projectPath);
      const sessionsDir = path.join(storeDir, "sessions");
      await fs.mkdir(sessionsDir, { recursive: true });
      const sessionFile = path.join(sessionsDir, `${sessionId}.json`);
      await fs.writeFile(
        sessionFile,
        JSON.stringify({
          id: sessionId,
          title: "Pre-existing session",
          workingDirectory: projectPath,
          worktreeId: "wt-main", // overwritten on resume
          model: "",
          provider: "anita",
          mode: "default",
          messages: [],
          parentId: originalParentId,
          createdAt: "2026-01-01T00:00:00.000Z",
          lastActiveAt: "2026-01-01T00:00:00.000Z",
          status: "active",
        })
      );
    },
    async ({ baseUrl, worktreeId, projectPath }) => {
      const res = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          worktreeId,
          message: "Resume an already-parented session.",
          provider: "anita",
          resumeSessionId: sessionId,
          title: "Attempted replacement title",
          // Different value — must NOT overwrite the existing parentId.
          parentId: attemptedParentId,
        }),
      });
      const body = (await res.json()) as { sessionId?: string; error?: string };
      assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(body)}`);
      assert.equal(body.sessionId, sessionId);

      // Re-read the same session file and assert the original parentId
      // is intact.
      const { projectStoreDir } = await import("../../lib/paths.js");
      const sessionFile = path.join(
        projectStoreDir(projectPath),
        "sessions",
        `${sessionId}.json`
      );
      const session = JSON.parse(await fs.readFile(sessionFile, "utf-8"));
      assert.equal(session.title, "Pre-existing session");
      assert.equal(
        session.parentId,
        originalParentId,
        `existing parentId must be preserved on resume, got: ${JSON.stringify(session)}`
      );
    }
  );
});

test("POST /api/projects/:projectId/sessions does NOT inject CONTROLLER_SESSION_ID on the brand-new-session path (issue #353)", async () => {
  // Brand-new sessions get their id from the agent's first `run.started`
  // event, so the orchestrator doesn't know the id at spawn time. The
  // env var is omitted so a `--parent self` invocation in the child
  // surfaces a clear "env var missing" error and the agent uses
  // `controller sessions list` to learn its own id instead. Stamping
  // an empty string would make the CLI think the env was set to an
  // invalid id and surface a less actionable error.
  const sessionId = "sess-issue-353-no-env-var";
  await withSessionStartEnv(
    async ({ binDir, homeDir, projectPath }) => {
      // Shim dumps the entire env at spawn time. The orchestrator
      // passes `env` to `provider.spawn`; `provider.spawn` hands it
      // to `child_process.spawn`; the bash script inherits it.
      const script = `#!/usr/bin/env bash
set -e
# Record the orchestrator-injected env (issue #353). We dump the
# whole env so the test can assert presence/absence of specific
# keys without re-tokenizing a flattened string.
env > "${homeDir}/spawned-env.txt"
printf '%s\\n' '{"type":"run.started","sessionId":"${sessionId}","timestamp":"2026-01-01T00:00:00.000Z"}'
printf '%s\\n' '{"type":"run.completed","sessionId":"${sessionId}","timestamp":"2026-01-01T00:00:00.000Z"}'
cat >/dev/null || true
exit 0
`;
      await fs.writeFile(path.join(binDir, "anita"), script, { mode: 0o755 });
      await plantParentSession(projectPath, "sess-issue-353-parent", "anita");
    },
    async ({ baseUrl, worktreeId, homeDir }) => {
      const res = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          worktreeId,
          message: "Brand-new session, no resumeSessionId.",
          provider: "anita",
          // Include parentId to prove the brand-new env-var rule
          // applies regardless of whether a parent was supplied.
          parentId: "sess-issue-353-parent",
        }),
      });
      const body = (await res.json()) as { sessionId?: string; error?: string };
      assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(body)}`);

      const envText = await fs.readFile(path.join(homeDir, "spawned-env.txt"), "utf-8");
      // Parse `env`-style `KEY=VALUE` lines. The dump uses no
      // quoting because bash's `env` builtin renders each var on
      // its own line; values with newlines are rare here and we
      // only care about presence/absence of `CONTROLLER_SESSION_ID`.
      const envLines = envText.split("\n");
      const sessionIdLine = envLines.find((line) =>
        line.startsWith("CONTROLLER_SESSION_ID=")
      );
      assert.equal(
        sessionIdLine,
        undefined,
        `CONTROLLER_SESSION_ID must be absent for brand-new sessions, got env line: ${sessionIdLine}\nfull env:\n${envText}`
      );
    }
  );
});

test("POST /api/projects/:projectId/sessions injects CONTROLLER_SESSION_ID on the resume path (issue #353)", async () => {
  // The resume path already knows the session id (it came from the
  // persisted `resumeSessionId`). The orchestrator stamps it on the
  // agent's env so a `--parent self` invocation in the resumed
  // agent resolves to its own id without first looking itself up
  // in `controller sessions list`. Without this, the coordinator
  // pattern from #351 can't reliably spawn children of resumed
  // sessions.
  const sessionId = "sess-issue-353-resume-with-env";
  await withSessionStartEnv(
    async ({ binDir, homeDir }) => {
      const script = `#!/usr/bin/env bash
set -e
env > "${homeDir}/spawned-env.txt"
printf '%s\\n' '{"type":"run.started","sessionId":"${sessionId}","timestamp":"2026-01-01T00:00:00.000Z"}'
printf '%s\\n' '{"type":"run.completed","sessionId":"${sessionId}","timestamp":"2026-01-01T00:00:00.000Z"}'
cat >/dev/null || true
exit 0
`;
      await fs.writeFile(path.join(binDir, "anita"), script, { mode: 0o755 });
    },
    async ({ baseUrl, worktreeId, homeDir }) => {
      const res = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          worktreeId,
          message: "Resume an existing session.",
          provider: "anita",
          resumeSessionId: sessionId,
        }),
      });
      const body = (await res.json()) as { sessionId?: string; error?: string };
      assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(body)}`);

      const envText = await fs.readFile(path.join(homeDir, "spawned-env.txt"), "utf-8");
      const envLines = envText.split("\n");
      const sessionIdLine = envLines.find((line) =>
        line.startsWith("CONTROLLER_SESSION_ID=")
      );
      assert.ok(
        sessionIdLine,
        `CONTROLLER_SESSION_ID must be present on the resume path, got env:\n${envText}`
      );
      assert.equal(
        sessionIdLine,
        `CONTROLLER_SESSION_ID=${sessionId}`,
        `CONTROLLER_SESSION_ID should equal the resumeSessionId, got: ${sessionIdLine}`
      );
    }
  );
});

test("GET /api/projects/:projectId/sessions sets Cache-Control: no-store so the sidebar re-fetches after a new session starts", async () => {
  // Regression test: without `Cache-Control: no-store`, `res.json()`'s
  // auto-ETag makes the browser (or Electron) reply `304 Not Modified`
  // on soft refreshes, and the sidebar keeps rendering the pre-spawn
  // session list. The result: a freshly-started session is invisible
  // under the worktree in the sidebar even though the focus queue
  // (which has its own refetch path) sees it. The endpoint must opt
  // out of caching so the sidebar always re-reads the worktree's
  // current session list.
  const sessionId = "sess-issue-cache-header";
  await withSessionStartEnv(
    async ({ binDir }) => {
      await installFakeAgent(binDir, sessionId);
    },
    async ({ baseUrl, worktreeId }) => {
      const res = await fetch(`${baseUrl}/sessions?worktreeId=${worktreeId}`);
      assert.equal(res.status, 200);
      // `no-store` is the strictest of the no-cache directives — it
      // tells the browser to neither cache the response nor store it
      // anywhere. That's the right call here because the session list
      // changes every time an agent run starts in the worktree.
      assert.equal(
        res.headers.get("cache-control"),
        "no-store",
        `Cache-Control: no-store is required so the sidebar re-fetches after a new session starts, got: ${res.headers.get("cache-control")}`
      );
    }
  );
});

/* Exercise resumed and brand-new Codex turns through the real route and
 * JSON-RPC app-server shim, including attachment payloads. */

interface FakeCodexOptions {
  argvFile: string;
  /** Thread id returned by the app-server shim. */
  sessionId: string;
  /**
   * Optional file the app-server branch writes the most recent
   * `turn/start` params to (JSON-serialized). Lets the test assert the
   * payload — specifically the image-input variant — matches the real
   * codex app-server schema. Set to a string to enable; leave
   * undefined for tests that don't care about the payload.
   */
  turnStartParamsFile?: string;
  threadStartParamsFile?: string;
  turnInterruptParamsFile?: string;
  completionGateFile?: string;
}

/**
 * Stand up a fake `codex` binary on PATH that:
 *   - records its argv so the test can assert the app-server command;
 *   - when invoked as `codex app-server`, speaks just enough
 *     newline-delimited JSON-RPC to satisfy the orchestrator's
 *     `codexAppServerManager.startPlanTurn` flow (`initialize`,
 *     `thread/start`, `thread/resume`, `turn/start` + a `thread/started` event +
 *     `turn/completed` event so the SSE handler exits cleanly);
 *     validates `turn/start` payloads against the same image-variant
 *     rules the real codex app-server enforces (see v2 schema
 *     `ImageUserInput` / `LocalImageUserInput` in
 *     `codex app-server generate-json-schema`) so a regression to
 *     `type: "image"` with a filesystem path surfaces here instead
 *     of as a silent integration failure;
 *   - rejects any other invocation.
 *
 * Writing it in Node keeps the JSON-RPC parsing honest — a bash script
 * would need a hand-rolled line reader and the tests would be harder
 * to read.
 */
async function installFakeCodex(
  binDir: string,
  options: FakeCodexOptions
): Promise<void> {
  const turnStartParamsFile = options.turnStartParamsFile ?? "";
  const threadStartParamsFile = options.threadStartParamsFile ?? "";
  const script = `#!/usr/bin/env node
const fs = require("node:fs");

const argvFile = ${JSON.stringify(options.argvFile)};
const completionGateFile = ${JSON.stringify(options.completionGateFile ?? "")};
const sessionId = ${JSON.stringify(options.sessionId)};
const turnStartParamsFile = ${JSON.stringify(turnStartParamsFile)};
const threadStartParamsFile = ${JSON.stringify(threadStartParamsFile)};
const turnInterruptParamsFile = ${JSON.stringify(options.turnInterruptParamsFile ?? "")};

// Record the spawned argv for the test to assert against. Joined with
// spaces so a single \`fs.readFileSync\` produces a grep-friendly
// string ("app-server").
fs.writeFileSync(argvFile, process.argv.slice(2).join(" ") + "\\n");

const isAppServer = process.argv.includes("app-server");

if (isAppServer) {
  // Speak JSON-RPC over stdio. The orchestrator sends requests as
  // newline-delimited JSON; we reply with the matching id and a
  // minimal \`result\` payload, then emit a \`thread/started\` server
  // notification and a \`turn/completed\` notification so the route's
  // SSE handler reaches its \`run.completed\` path and exits cleanly.
  let buffered = "";
  let nextId = 1;

  function send(msg) {
    process.stdout.write(JSON.stringify(msg) + "\\n");
  }

  function reply(id, result) {
    send({ jsonrpc: "2.0", id, result });
  }

  // Mirrors the v2 codex app-server schema for the two image input
  // variants in \`turn/start\` params (see
  // \`codex app-server generate-json-schema\`). Real codex rejects
  // \`type: "image"\` paired with a filesystem \`path\` (it requires
  // \`url\` instead) and \`type: "localImage"\` paired with \`url\` (it
  // requires \`path\`). The orchestrator was sending the first shape
  // for filesystem attachments, which the real app-server rejects —
  // the bug masked in the original #34 attachments support and
  // surfaced once #390 routed resumed turns through this code path.
  function validateTurnStartParams(params) {
    const input = (params && params.input) || [];
    for (const item of input) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "image") {
        if (typeof item.url !== "string" || !item.url) {
          throw new Error(
            'turn/start input variant "image" requires a non-empty "url" (codex app-server v2 schema)'
          );
        }
        if ("path" in item) {
          throw new Error(
            'turn/start input variant "image" does not accept a "path" field; use type: "localImage" for filesystem paths'
          );
        }
      } else if (item.type === "localImage") {
        if (typeof item.path !== "string" || !item.path) {
          throw new Error(
            'turn/start input variant "localImage" requires a non-empty "path"'
          );
        }
      }
    }
  }

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffered += chunk;
    let nl;
    while ((nl = buffered.indexOf("\\n")) !== -1) {
      const line = buffered.slice(0, nl).trim();
      buffered = buffered.slice(nl + 1);
      if (!line) continue;
      let req;
      try {
        req = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof req.id !== "undefined" && req.method) {
        if (req.method === "initialize") {
          reply(req.id, {});
        } else if (req.method === "thread/start") {
          if (threadStartParamsFile) {
            fs.writeFileSync(threadStartParamsFile, JSON.stringify(req.params));
          }
          reply(req.id, { thread: { id: sessionId } });
        } else if (req.method === "thread/resume") {
          const requested = req.params && req.params.threadId;
          reply(req.id, { thread: { id: requested } });
          // Emit the lifecycle event the parser turns into \`run.started\`.
          send({ jsonrpc: "2.0", method: "thread/started", params: { threadId: requested } });
        } else if (req.method === "turn/interrupt" && turnInterruptParamsFile) {
          fs.writeFileSync(turnInterruptParamsFile, JSON.stringify(req.params));
          reply(req.id, {});
        } else if (req.method === "turn/start") {
          try {
            validateTurnStartParams(req.params);
          } catch (err) {
            // Surface the validation failure as a JSON-RPC error
            // response — same shape the real app-server returns when
            // \`turn/start\` params fail schema validation, so the
            // orchestrator's existing rejection path runs and the
            // test sees the synthetic \`run.failed\` it would see in
            // production.
            send({
              jsonrpc: "2.0",
              id: req.id,
              error: {
                code: -32602,
                message: err && err.message ? err.message : String(err),
              },
            });
            continue;
          }
          if (turnStartParamsFile) {
            fs.writeFileSync(turnStartParamsFile, JSON.stringify(req.params));
          }
          const turnId = "turn-" + nextId++;
          reply(req.id, { turn: { id: turnId } });
          // Emit the lifecycle event the parser turns into \`run.completed\`.
          const threadId = req.params && req.params.threadId;
          const complete = () => {
            if (completionGateFile && !fs.existsSync(completionGateFile)) {
              setTimeout(complete, 10);
              return;
            }
            send({
            jsonrpc: "2.0",
            method: "turn/completed",
            params: {
              threadId,
              turn: { id: turnId, status: "completed" },
            },
            });
          };
          complete();
        } else {
          reply(req.id, {});
        }
      }
    }
  });
  process.stdin.on("end", () => process.exit(0));
} else {
  process.stderr.write("unexpected codex invocation: " + process.argv.join(" "));
  process.exit(1);
}
`;
  // The extensionless script uses `require`. Pin a CommonJS boundary so a
  // temp dir under an ESM package (`"type": "module"`, e.g. TMPDIR inside
  // this repo) does not make Node load it as ESM (issue #566).
  await fs.writeFile(path.join(binDir, "package.json"), JSON.stringify({ type: "commonjs" }));
  await fs.writeFile(path.join(binDir, "codex"), script, { mode: 0o755 });
}

async function saveImageAttachment(
  projectPath: string,
  id: string
): Promise<void> {
  // The route resolves attachment ids via
  // \`server/lib/sessions.ts#saveAttachment\`, which writes the file
  // to \`<controllerHome>/projects/<id>/attachments/<attId>/<name>\`
  // and a sidecar \`metadata.json\` containing the path + \`isImage\`.
  // We only need \`isImage: true\` for this test — the path can be a
  // tiny PNG-equivalent placeholder; the route hands the path to the
  // agent, the agent never opens it.
  const { saveAttachment } = await import("../../lib/sessions.js");
  await saveAttachment(
    projectPath,
    {
      id,
      name: "image.png",
      mimeType: "image/png",
      size: 16,
      path: "", // overwritten by saveAttachment
      isImage: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    Buffer.from("fake-png-bytes-1234")
  );
}

test("issue #390: resumed codex session with attachment goes through the codex app-server path (not codex exec)", async () => {
  // Regression: before #390, the route at
  // \`server/routes/sessions.ts:1407\` only used the app-server path
  // when \`attachments.length === 0\`. As soon as the user attached
  // an image, the route fell back to spawning \`codex exec resume
  // <id> <prompt> --image PATH\`. That \`codex exec\` was rejected by
  // codex with "thread already has an active writer (code -32600)"
  // because the long-lived app-server still held the per-thread writer
  // lock from the prior turn. The fix routes resumed sessions through
  // the app-server path regardless of attachments.
  //
  // This test also pins the schema-correct image input variant: the
  // v2 codex app-server schema (verified via
  // \`codex app-server generate-json-schema\`) accepts
  // \`{ type: "localImage", path }\` for filesystem paths and rejects
  // \`{ type: "image", path }\` (which requires \`url\`). The
  // orchestrator's \`buildCodexInput\` was sending the wrong variant
  // for filesystem attachments — a latent bug from the original
  // attachments support (#34) that this PR's routing change made
  // reachable. The fake codex validates the payload against the same
  // rules; the assertion below reads what the orchestrator actually
  // sent so the regression class is pinned end-to-end.
  const sessionId = "sess-issue-390-resume-with-image";
  const attachmentId = "att-issue-390-image";
  await withSessionStartEnv(
    async ({ binDir, homeDir, projectPath }) => {
      await installFakeCodex(binDir, {
        argvFile: path.join(homeDir, "codex-argv.txt"),
        sessionId,
        turnStartParamsFile: path.join(homeDir, "turn-start-params.json"),
      });
      // Point the codex provider at our fake. The default
      // \`resolveAgentCommand\` walks PATH, but the test's
      // \`process.env.PATH\` change above already covers that — no
      // \`agents.json\` override needed.
      await saveImageAttachment(projectPath, attachmentId);

      // Pre-seed the session file as a previously-running codex
      // session. The route's \`getSession\` lookup at line 1251 must
      // find it so \`resumeSessionId\` stays set after the
      // unstarted/providerThreadId branch (line 1253). Without this
      // file the route would treat the request as brand-new and never
      // take either branch we're trying to pin.
      const { projectStoreDir } = await import("../../lib/paths.js");
      const sessionsDir = path.join(projectStoreDir(projectPath), "sessions");
      await fs.mkdir(sessionsDir, { recursive: true });
      await fs.writeFile(
        path.join(sessionsDir, `${sessionId}.json`),
        JSON.stringify({
          id: sessionId,
          title: "Pre-existing codex session",
          workingDirectory: projectPath,
          worktreeId: "wt-main",
          model: "",
          provider: "codex",
          mode: "default",
          messages: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          lastActiveAt: "2026-01-01T00:00:00.000Z",
          status: "active",
        })
      );
    },
    async ({ baseUrl, worktreeId, homeDir }) => {
      const res = await fetch(`${baseUrl}/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          worktreeId,
          message: "Here's an image to look at.",
          provider: "codex",
          resumeSessionId: sessionId,
          attachmentIds: [attachmentId],
        }),
      });
      // The shim returns 200 + { sessionId, url } once the agent's
      // first run.started-equivalent event lands. Both codex paths
      // surface that event, so a 200 here only confirms the request
      // reached the spawn step — the argv + payload files below are
      // what pin which path was taken and what it sent.
      const body = (await res.json()) as { sessionId?: string; error?: string };
      assert.equal(
        res.status,
        200,
        `expected 200, got ${res.status}: ${JSON.stringify(body)}`
      );

      const argv = (await fs.readFile(path.join(homeDir, "codex-argv.txt"), "utf-8")).trim();
      assert.ok(
        argv.includes("app-server"),
        `resumed codex session with attachment must use the app-server path; got argv: ${argv}`
      );
      assert.ok(
        !argv.includes("exec"),
        `resumed codex session must not fall back to codex exec (writer-lock conflict, issue #390); got argv: ${argv}`
      );

      // Schema-correct image input: filesystem attachments must use
      // \`{ type: "localImage", path }\`, not \`{ type: "image", path }\`
      // (which the real app-server rejects because \`image\` requires
      // \`url\`). The fake's validator also rejects the wrong shape at
      // the JSON-RPC layer, so this assertion is doubly-pinned.
      const paramsContent = await fs.readFile(
        path.join(homeDir, "turn-start-params.json"),
        "utf-8"
      );
      const turnParams = JSON.parse(paramsContent) as {
        input?: Array<Record<string, unknown>>;
      };
      const imageInputs = (turnParams.input ?? []).filter(
        (item) => item.type === "image" || item.type === "localImage"
      );
      assert.equal(
        imageInputs.length,
        1,
        `turn/start should include exactly one image input for the attachment, got: ${JSON.stringify(turnParams.input)}`
      );
      assert.equal(
        imageInputs[0].type,
        "localImage",
        `filesystem attachments must use type "localImage" (codex v2 schema); got: ${JSON.stringify(imageInputs[0])}`
      );
      assert.equal(
        typeof imageInputs[0].path,
        "string",
        `localImage input must carry the attachment's filesystem path; got: ${JSON.stringify(imageInputs[0])}`
      );
      assert.ok(
        (imageInputs[0].path as string).endsWith(
          path.join("attachments", attachmentId, "image.png")
        ),
        `localImage path should live under <home>/projects/<...>/attachments/<id>/image.png; got: ${imageInputs[0].path}`
      );
    }
  );
});

test("brand-new Codex session with image and file attachments uses app-server approval and input", async () => {
  for (const autoApprove of [true, false]) {
    const sessionId = `sess-new-codex-with-attachments-${autoApprove}`;
    const imageId = "att-new-image";
    const fileId = "att-new-file";
    await withSessionStartEnv(
      async ({ binDir, homeDir, projectPath }) => {
        await installFakeCodex(binDir, {
          argvFile: path.join(homeDir, "codex-argv.txt"),
          sessionId,
          turnStartParamsFile: path.join(homeDir, "turn-start-params.json"),
          threadStartParamsFile: path.join(homeDir, "thread-start-params.json"),
        });
        const { setAgentSetting } = await import("../../lib/agent-settings.js");
        await setAgentSetting("codex", { autoApprove });
        await saveImageAttachment(projectPath, imageId);
        const { saveAttachment } = await import("../../lib/sessions.js");
        await saveAttachment(projectPath, {
          id: fileId, name: "notes.txt", mimeType: "text/plain", size: 5,
          path: "", isImage: false, createdAt: "2026-01-01T00:00:00.000Z",
        }, Buffer.from("hello"));
      },
      async ({ baseUrl, worktreeId, homeDir, projectPath }) => {
        const res = await fetch(`${baseUrl}/sessions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            worktreeId, message: "Inspect both attachments", provider: "codex",
            attachmentIds: [imageId, fileId],
          }),
        });
        const body = (await res.json()) as { sessionId?: string; error?: string };
        assert.equal(res.status, 200, JSON.stringify(body));
        assert.equal(body.sessionId, sessionId);
        const argv = await fs.readFile(path.join(homeDir, "codex-argv.txt"), "utf-8");
        assert.match(argv, /^app-server /);
        const params = JSON.parse(await fs.readFile(path.join(homeDir, "turn-start-params.json"), "utf-8")) as {
          input: Array<{ type: string; text?: string; path?: string }>;
          approvalPolicy: string;
          sandboxPolicy: { type: string };
        };
        assert.equal(params.approvalPolicy, autoApprove ? "never" : "untrusted");
        assert.equal(params.sandboxPolicy.type, autoApprove ? "dangerFullAccess" : "readOnly");
        const threadParams = JSON.parse(await fs.readFile(path.join(homeDir, "thread-start-params.json"), "utf-8")) as { approvalPolicy: string; sandbox: string };
        assert.equal(threadParams.approvalPolicy, params.approvalPolicy);
        assert.equal(threadParams.sandbox, autoApprove ? "danger-full-access" : "read-only");
        assert.match(params.input[0].text ?? "", /notes\.txt.*available as a local file/);
        const { projectStoreDir } = await import("../../lib/paths.js");
        assert.deepEqual(params.input.slice(1), [{
          type: "localImage",
          path: path.join(projectStoreDir(projectPath), "attachments", imageId, "image.png"),
        }]);
        const { getSession } = await import("../../lib/sessions.js");
        const persisted = await getSession(projectPath, sessionId);
        assert.equal(persisted?.provider, "codex");
      }
    );
  }
});

test("Codex receives selected skill instructions and image input with no typed text", async () => {
  const imageId = "composer-image";
  await withSessionStartEnv(
    async ({ binDir, homeDir, projectPath }) => {
      await installFakeCodex(binDir, {
        argvFile: path.join(homeDir, "codex-argv.txt"),
        sessionId: "sess-context-only",
        turnStartParamsFile: path.join(homeDir, "turn-start-params.json"),
      });
      await saveImageAttachment(projectPath, imageId);
      for (const name of ["first-check", "second-check"]) {
        const skillDir = path.join(projectPath, ".codex", "skills", name);
        await fs.mkdir(skillDir, { recursive: true });
        await fs.writeFile(
          path.join(skillDir, "SKILL.md"),
          `---\nname: ${name}\ndescription: Test skill\n---\nInstructions for ${name}.\n`,
        );
      }
    },
    async ({ baseUrl, worktreeId, homeDir }) => {
      const query = new URLSearchParams({ worktreeId, provider: "codex", message: "  " });
      const rejected = await fetch(`${baseUrl}/sessions/stream?${query}`);
      assert.equal(rejected.status, 400);
      await rejected.json();

      query.set("skillName", "first-check");
      query.set("attachmentIds", imageId);
      query.set("message", "[/skill: second-check]");
      const result = await fetch(`${baseUrl}/sessions/stream?${query}`);
      assert.equal(result.status, 200);
      await result.text();

      const params = JSON.parse(await fs.readFile(path.join(homeDir, "turn-start-params.json"), "utf8"));
      assert.match(params.input[0].text, /Instructions for first-check\./);
      assert.match(params.input[0].text, /Instructions for second-check\./);
      assert.equal(params.input[1].type, "localImage");
    },
  );
});

test("queued Codex pre-start conflicts retain the original wake and transcript until retry succeeds", async () => {
  const sessionId = "codex-queued-conflict";
  await withSessionStartEnv(async ({ binDir, homeDir }) => {
    await installFakeCodex(binDir, { argvFile: path.join(homeDir, "argv"), sessionId, completionGateFile: path.join(homeDir, "complete") });
  }, async ({ projectId, worktreeId, projectPath, homeDir }) => {
    const { saveSession, getEvents } = await import("../sessions.js");
    const { enqueue, listQueue, deferQueuedMessage } = await import("../session-queue.js");
    const { advanceSessionQueueFromConsumer } = await import("../../routes/sessions.js");
    const { codexAppServerManager, CodexWriterConflictError } = await import("../codex-app-server.js");
    await saveSession(projectPath, {
      id: sessionId, workingDirectory: projectPath, worktreeId, provider: "codex",
      model: "", mode: "default", status: "active", messages: [],
      createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(),
    });
    const wake = await enqueue(sessionId, {
      text: "wake once", visibleText: "wake once", provider: "codex", model: "",
      mode: "default", attachmentIds: [], origin: "wake", runAt: new Date(Date.now() - 1000).toISOString(),
    });
    const later = await enqueue(sessionId, { ...wake, text: "later wake", visibleText: "later wake" });
    const start = codexAppServerManager.startPlanTurn;
    codexAppServerManager.startPlanTurn = async () => { throw new CodexWriterConflictError(`thread ${sessionId} already has an active writer`); };
    try {
      await advanceSessionQueueFromConsumer(projectId, worktreeId, sessionId);
      const retained = await listQueue(sessionId);
      assert.deepEqual(retained.map(m => m.id), [wake.id, later.id]);
      assert.equal(retained[0].createdAt, wake.createdAt);
      assert.ok(retained[0].retryAfter);
      assert.deepEqual(await getEvents(projectPath, sessionId), []);
      // Another tick during backoff cannot consume this wake or bypass it.
      await advanceSessionQueueFromConsumer(projectId, worktreeId, sessionId);
      assert.deepEqual((await listQueue(sessionId)).map(m => m.id), [wake.id, later.id]);
    } finally {
      codexAppServerManager.startPlanTurn = start;
    }
    await deferQueuedMessage(sessionId, wake.id, new Date(Date.now() - 1).toISOString());
    const running = advanceSessionQueueFromConsumer(projectId, worktreeId, sessionId);
    try {
      for (let i = 0; i < 100 && (await listQueue(sessionId)).length !== 1; i++) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      // Acknowledge before completion can release the cross-process lease.
      assert.deepEqual((await listQueue(sessionId)).map(m => m.id), [later.id]);
    } finally {
      await fs.writeFile(path.join(homeDir, "complete"), "done");
    }
    await running;
    // A successful run schedules the next item asynchronously.
    for (let i = 0; i < 100 && (await listQueue(sessionId)).length; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.deepEqual(await listQueue(sessionId), []);
    const events = await getEvents(projectPath, sessionId);
    assert.deepEqual(events.filter(e => e.type === "user_message").map(e => e.data.text), ["wake once", "later wake"]);
    assert.equal(events.filter(e => e.type === "error").length, 0);
  });
});

test("implicit feature session pins its active task before provider startup", () => checkImplicitStartup(true));
test("implicit startup reserves a new task and discards a failed launch before retry", () => checkImplicitStartup(false));

async function checkImplicitStartup(active: boolean) {
  const sessionId = "implicit-task-session";
  await withSessionStartEnv(async ({ binDir, homeDir }) => {
    await fs.writeFile(path.join(binDir, "anita"), `#!/usr/bin/env bash
set -e
printf '%s\\n' "$CONTROLLER_TASK_ID" "$*" > "${homeDir}/launch"
if test -f "${homeDir}/fail"; then exit 1; fi
for i in {1..500}; do
  if test -f "${homeDir}/continue"; then break; fi
  sleep 0.02
done
echo '{"type":"run.started","sessionId":"${sessionId}"}'
echo '{"type":"run.completed","sessionId":"${sessionId}"}'
`, { mode: 0o755 });
  }, async ({ projectId, projectPath, homeDir, baseUrl }) => {
    const { addWorktree } = await import("../worktrees.js");
    const { createTask, readTask } = await import("../tasks.js");
    const { getEvents } = await import("../sessions.js");
    const cwd = path.join(homeDir, "feature");
    await runGit(projectPath, ["worktree", "add", "-b", "feature", cwd]);
    const tree = await addWorktree({ projectId, name: "feature", path: cwd, isMain: false });
    const base = { projectId, worktreeId: tree.id, createdBy: { kind: "user" as const } };
    const owner = active ? await createTask({
      ...base, title: "Active task", description: "Private active brief", primarySessionId: "primary",
      createdAt: "2026-01-01T00:00:00Z",
    }) : null;
    await createTask({
      ...base, title: "Done task", description: "Private done brief",
      createdAt: "2026-01-02T00:00:00Z", doneAt: "2026-01-03T00:00:00Z",
    });
    const message = "Check the latest changes.";
    const launch = path.join(homeDir, "launch");
    let failedId: string | undefined;
    if (!active) {
      const fail = path.join(homeDir, "fail");
      await fs.writeFile(fail, "");
      const failed = await fetch(`${baseUrl}/sessions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ worktreeId: tree.id, provider: "anita", message: "Failed brief" }),
      });
      assert.equal(failed.status, 500, await failed.text());
      failedId = (await fs.readFile(launch, "utf8")).split("\n")[0];
      assert.ok(failedId);
      assert.equal(await readTask(failedId), null);
      await fs.unlink(fail);
      await fs.unlink(launch);
    }
    const started = fetch(`${baseUrl}/sessions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ worktreeId: tree.id, provider: "anita", message }),
    });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !await fs.stat(launch).catch(() => null)) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const newer = await createTask({ ...base, title: "New task", description: "New brief" });
    await fs.writeFile(path.join(homeDir, "continue"), "");
    const response = await started;
    assert.equal(response.status, 200, await response.text());
    const args = await fs.readFile(launch, "utf8");
    const id = args.split("\n")[0];
    assert.ok(id);
    assert.notEqual(id, failedId);
    const attached = await readTask(id);
    assert.ok(attached);
    assert.equal(attached.title, owner?.title ?? message);
    assert.equal(attached.description, owner?.description ?? message);
    assert.ok(args.includes(`"${attached.title}" (id ${id})`));
    assert.ok(args.includes(`<task_description>\n${attached.description}\n</task_description>`));
    assert.doesNotMatch(args, /Private done brief|New brief|Failed brief/);
    if (owner) assert.equal(id, owner.id);
    assert.equal(attached.primarySessionId, owner?.primarySessionId ?? sessionId);
    assert.deepEqual(attached.sessionIds, [...(owner?.sessionIds ?? []), sessionId]);
    assert.deepEqual((await readTask(newer.id))?.sessionIds, []);
    const events = await getEvents(cwd, sessionId);
    assert.deepEqual(events.filter(e => e.type === "user_message").map(e => e.data.text), [message]);
  });
}

test("task creation, coordinator follow-up and queued revision use the live brief only in provider context", async () => {
  const sessionId = "task-context-session";
  await withSessionStartEnv(async ({ binDir, homeDir }) => {
    await installFakeCodex(binDir, {
      sessionId, argvFile: path.join(homeDir, "argv"), turnStartParamsFile: path.join(homeDir, "turn"),
    });
  }, async ({ projectId, projectPath, homeDir, baseUrl }) => {
    const { ensureCoordinator } = await import("../coordinators.js");
    const { addWorktree } = await import("../worktrees.js");
    const { createTaskWithSession } = await import("../task-create.js");
    const { updateTaskFields, createTask } = await import("../tasks.js");
    const { getEvents } = await import("../sessions.js");
    const { getSessionRuntime } = await import("../session-runtime.js");
    const { dispatchTaskVerification, reportVerification } = await import("../task-verification.js");
    const { advanceSessionQueueFromConsumer } = await import("../../routes/sessions.js");
    const coordinator = await ensureCoordinator(projectId);
    const cwd = path.join(homeDir, "feature");
    await runGit(projectPath, ["worktree", "add", "-b", "feature", cwd]);
    const tree = await addWorktree({ projectId, name: "feature", path: cwd, isMain: false });
    const { task } = await createTaskWithSession({
      projectId, worktreeId: tree.id, provider: "codex", callerSessionId: coordinator.sessionId,
      title: "Validate input", description: "Check the original input rules.",
    }, () => {});
    assert.equal(task.primarySessionId, sessionId);
    assert.equal(task.createdBy.kind, "coordinator");

    async function checkTurn(count: number, title: string, description: string) {
      const deadline = Date.now() + 5000;
      for (;;) {
        const events = (await getEvents(cwd, sessionId)).filter(e => e.type === "user_message");
        if (events.length === count && !getSessionRuntime(sessionId).active) {
          const prompt = JSON.parse(await fs.readFile(path.join(homeDir, "turn"), "utf8")).input[0].text;
          assert.ok(prompt.includes(`"${title}" (id ${task.id})`));
          assert.equal(prompt.split(description).length, 2);
          assert.doesNotMatch(prompt, /Unrelated brief/);
          if (count > 1) assert.doesNotMatch(prompt, /original input rules/);
          if (count === 3) assert.doesNotMatch(prompt, /revised input rules/);
          const visible = String(events.at(-1)!.data.text);
          assert.ok(visible.includes(task.id));
          assert.ok(prompt.endsWith(visible));
          assert.doesNotMatch(visible, /task_description|input rules|Controller environment|previous evidence/);
          return visible;
        }
        assert.ok(Date.now() < deadline, `timed out waiting for turn ${count}`);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    await checkTurn(1, task.title, task.description);
    await createTask({ projectId, worktreeId: tree.id, title: "Other", description: "Unrelated brief", createdBy: { kind: "user" } });
    const edited = await updateTaskFields(task.id, { title: "Validate forms", description: "Check revised input rules." });
    const response = await fetch(new URL(`/api/sessions/${sessionId}/send-from`, baseUrl), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ fromSessionId: coordinator.sessionId, message: `Task ${task.id}: Include empty fields.` }),
    });
    assert.equal(response.status, 201, await response.text());
    assert.match(await checkTurn(2, edited.title, edited.description), /\[\/from: Coordinator\].*Include empty fields/);

    const ready = await reportVerification(task.id, "ready", "previous evidence", sessionId);
    const { verifierId, attempt } = ready.verification!;
    await reportVerification(task.id, "revise", "Cover whitespace.", verifierId, attempt);
    await dispatchTaskVerification(task.id, async () => {});
    const latest = await updateTaskFields(task.id, { description: "Check final input rules." });
    await advanceSessionQueueFromConsumer(projectId, tree.id, sessionId);
    assert.match(await checkTurn(3, latest.title, latest.description), /Cover whitespace/);
  });
});

test("legacy task transcripts receive the edited brief on resume and retain agent CLI attribution", async () => {
  const sessionId = "task-guidance-session";
  const cli = path.resolve("cli/controller");
  await withSessionStartEnv(
    async ({ binDir, homeDir }) => {
      await fs.writeFile(path.join(binDir, "anita"), `#!/usr/bin/env bash
set -e
printf '%s\\n' "$*" > "${homeDir}/task-args.txt"
printf '%s\\n' '{"type":"run.started","sessionId":"${sessionId}"}'
CONTROLLER_SERVER_URL="$(cat "${homeDir}/comment-test-url.txt")" node ${JSON.stringify(cli)} tasks comment self "Comment from the active turn"
printf '%s\\n' '{"type":"run.completed","sessionId":"${sessionId}"}'
exit 0
`, { mode: 0o755 });
    },
    async ({ baseUrl, projectId, worktreeId, homeDir, projectPath }) => {
      const { createTask, readTaskComments, updateTaskFields } = await import("../tasks.js");
      const serverUrl = new URL(baseUrl).origin;
      await fs.writeFile(path.join(homeDir, "comment-test-url.txt"), serverUrl);
      await fs.writeFile(path.join(homeDir, "controller-runtime.json"), JSON.stringify({ serverUrl }));
      const task = await createTask({
        id: "guidance-task", projectId, worktreeId,
        title: "Review a two-requirement change",
        description: "1. Implement validation.\n2. Verify invalid input and link evidence.",
        createdBy: { kind: "user" },
      });
      for (const resumed of [false, true]) {
        if (resumed) {
          const { getSessionRuntime } = await import("../session-runtime.js");
          const deadline = Date.now() + 5000;
          while (getSessionRuntime(sessionId).active && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          assert.equal(getSessionRuntime(sessionId).active, false, "fixture run must finish before resume");
          await updateTaskFields(task.id, { description: "Check the revised validation rules." });
        }
        const response = await fetch(`${baseUrl}/sessions`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ worktreeId, provider: "anita",
            message: resumed ? "Continue verification." : `# ${task.title}\n\n${task.description}`,
            ...(resumed ? { resumeSessionId: sessionId } : { taskId: task.id }),
          }),
        });
        assert.equal(response.status, 200, await response.text());
        const count = resumed ? 2 : 1;
        const deadline = Date.now() + 5000;
        let comments = await readTaskComments(task.id);
        while (comments.length < count && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          comments = await readTaskComments(task.id);
        }
        assert.equal(comments.length, count);
        assert.equal(comments.at(-1)?.sessionId, sessionId);
        const argv = await fs.readFile(path.join(homeDir, "task-args.txt"), "utf-8");
        assert.match(argv, /--system-prompt/);
        assert.match(argv, /belongs to the task "Review a two-requirement change"/);
        if (resumed) {
          assert.match(argv, /Check the revised validation rules/);
          assert.doesNotMatch(argv, /Verify invalid input/);
          const { getEvents } = await import("../sessions.js");
          const history = (await getEvents(projectPath, sessionId)).filter(e => e.type === "user_message");
          assert.deepEqual(history.map(e => e.data.text), [`# ${task.title}\n\n${task.description}`, "Continue verification."]);
        }
        assert.match(argv, /each acceptance criterion/);
        assert.match(argv, /Continue all available in-scope work/);
        assert.match(argv, /Only the user marks tasks Done/);
        assert.match(argv, /embed the printed Markdown image/);
      }
    },
  );
});

test("a first Codex turn passes a launch token bound to its persisted task session", async () => {
  const sessionId = "codex-task-comment";
  await withSessionStartEnv(
    async ({ binDir, homeDir }) => {
      await installFakeCodex(binDir, {
        argvFile: path.join(homeDir, "argv"),
        sessionId,
        threadStartParamsFile: path.join(homeDir, "thread-start"),
        completionGateFile: path.join(homeDir, "complete"),
      });
    },
    async ({ baseUrl, projectId, worktreeId, homeDir }) => {
      const { createTask } = await import("../tasks.js");
      const task = await createTask({
        projectId, worktreeId, title: "Verify first-turn attribution", description: "Post a comment",
        createdBy: { kind: "user" },
      });
      const response = await fetch(`${baseUrl}/sessions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ worktreeId, provider: "codex", message: "Comment on the task", taskId: task.id }),
      });
      try {
        assert.equal(response.status, 200, await response.text());
        const thread = JSON.parse(await fs.readFile(path.join(homeDir, "thread-start"), "utf8"));
        const env = thread.config["shell_environment_policy.set"];
        assert.equal(env.CONTROLLER_SESSION_ID, undefined);
        assert.ok(env.CONTROLLER_TASK_COMMENT_LAUNCH_TOKEN);
        const url = new URL(`/api/tasks/${task.id}/comments`, baseUrl);
        const post = await fetch(url, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ body: "First Codex turn", launchToken: env.CONTROLLER_TASK_COMMENT_LAUNCH_TOKEN }),
        });
        assert.equal(post.status, 201);
        assert.equal((await post.json()).sessionId, sessionId);
      } finally {
        await fs.writeFile(path.join(homeDir, "complete"), "");
      }
    },
  );
});

test("Codex steering uses the provider thread behind a Controller session ID", async () => {
  const sessionId = "controller-session";
  const providerThreadId = "codex-thread";
  const message = "Change the active turn";
  await withSessionStartEnv(
    async ({ binDir, homeDir }) => {
      await installFakeCodex(binDir, {
        argvFile: path.join(homeDir, "argv"),
        sessionId: providerThreadId,
        completionGateFile: path.join(homeDir, "complete"),
      });
    },
    async ({ baseUrl, projectPath, worktreeId, homeDir }) => {
      const { saveSession, getEvents } = await import("../sessions.js");
      const { enqueue, listQueue } = await import("../session-queue.js");
      const { codexAppServerManager } = await import("../codex-app-server.js");
      const timestamp = new Date().toISOString();
      await saveSession(projectPath, {
        id: sessionId, providerThreadId, workingDirectory: projectPath, worktreeId,
        provider: "codex", model: "test-model", mode: "default", status: "active",
        messages: [], createdAt: timestamp, lastActiveAt: timestamp,
      });
      const queued = await enqueue(sessionId, {
        text: message, visibleText: message, provider: "codex", model: "test-model",
        mode: "default", attachmentIds: [], origin: "user",
      });

      const turn = await codexAppServerManager.startPlanTurn({
        message: "Initial message", cwd: projectPath, env: {}, resumeSessionId: providerThreadId,
      }, () => {});

      try {
        const steer = async (queuedMessageId?: string) => {
          const response = await fetch(`${baseUrl}/sessions/${sessionId}/steer?worktreeId=${worktreeId}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ message, queuedMessageId }),
          });
          assert.equal(response.status, 200);
          return response.json();
        };
        const typed = await steer();
        const promoted = await steer(queued.id);
        assert.equal(typed.disposition, "steered");
        assert.equal(promoted.disposition, "steered");
        assert.notEqual(typed.eventId, promoted.eventId);
        assert.deepEqual(await listQueue(sessionId), []);
        assert.deepEqual(
          (await getEvents(projectPath, sessionId)).map(({ id, data }) => ({ id, data })),
          [typed, promoted].map(({ eventId }) => ({
            id: eventId,
            data: { text: message, source: "codex_steer" },
          })),
        );
      } finally {
        await fs.writeFile(path.join(homeDir, "complete"), "done");
        await turn.done;
      }
    },
  );
});

for (const providerThreadId of ["codex-thread", undefined]) {
  const scenario = providerThreadId ? "a distinct provider thread ID" : "the Controller session ID";
  test(`Codex Stop interrupts the active turn with ${scenario}`, async () => {
    const sessionId = "controller-session";
    const threadId = providerThreadId ?? sessionId;

    await withSessionStartEnv(
      async ({ binDir, homeDir }) => {
        await installFakeCodex(binDir, {
          argvFile: path.join(homeDir, "argv"),
          sessionId: threadId,
          completionGateFile: path.join(homeDir, "complete"),
          turnInterruptParamsFile: path.join(homeDir, "interrupt.json"),
        });
      },
      async ({ baseUrl, projectPath, worktreeId, homeDir }) => {
        const { saveSession } = await import("../sessions.js");
        const { codexAppServerManager } = await import("../codex-app-server.js");
        const timestamp = new Date().toISOString();
        await saveSession(projectPath, {
          id: sessionId, providerThreadId, workingDirectory: projectPath, worktreeId,
          provider: "codex", model: "test-model", mode: "default", status: "active",
          messages: [], createdAt: timestamp, lastActiveAt: timestamp,
        });
        const turn = await codexAppServerManager.startPlanTurn({
          message: "Initial message", cwd: projectPath, env: {}, resumeSessionId: threadId,
        }, () => {});

        try {
          const response = await fetch(`${baseUrl}/sessions/${sessionId}/stop?worktreeId=${worktreeId}`, {
            method: "POST",
          });
          assert.equal(response.status, 200);
          assert.deepEqual(await response.json(), { ok: true });
          const interrupt = JSON.parse(await fs.readFile(path.join(homeDir, "interrupt.json"), "utf8"));
          assert.deepEqual(interrupt, { threadId, turnId: "turn-1" });
        } finally {
          await fs.writeFile(path.join(homeDir, "complete"), "done");
          await turn.done;
        }
      },
    );
  });
}

test("Voice distinguishes a direct POST resume from a headless worker start on the same task", async () => {
  const sessionId = "voice-headless-resume";
  await withSessionStartEnv(async ({ binDir }) => {
    await fs.writeFile(path.join(binDir, "anita"), `#!/bin/sh
echo '{"type":"run.started","sessionId":"${sessionId}"}'
echo '{"type":"assistant.text.delta","text":"Two options."}'
echo '{"type":"run.completed","sessionId":"${sessionId}"}'
`, { mode: 0o755 });
  }, async ({ baseUrl, projectId, worktreeId, homeDir }) => {
    const { createTask } = await import("../tasks.js");
    const task = await createTask({
      projectId, worktreeId, title: "Compare options", description: "",
      createdBy: { kind: "coordinator", sessionId: "coordinator" },
    });
    const updates = async (): Promise<VoiceTaskState[]> => {
      const response = await fetch(new URL("/api/voice/updates", baseUrl));
      assert.equal(response.status, 200);
      return response.json();
    };
    for (const resume of [false, true]) {
      const response = await fetch(`${baseUrl}/sessions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          worktreeId, provider: "anita", message: "What are the options?",
          ...(resume ? { resumeSessionId: sessionId } : { taskId: task.id }),
        }),
      });
      assert.equal(response.status, 200, await response.text());
      assert.ok(await waitForRunLeasesReleased(homeDir));
      const rows = await updates();
      assert.deepEqual(rows.map(({ id, event }) => [id, event?.sessionId, event?.detail]),
        resume ? [[task.id, sessionId, "Two options."]] : []);
    }
  });
});

test("Voice follows only the dispatched coordinator turns through a busy Codex queue", async (t) => {
  const sessionId = "voice-busy-coordinator";
  await withSessionStartEnv(async ({ binDir, homeDir }) => {
    await installFakeCodex(binDir, { argvFile: path.join(homeDir, "argv"), sessionId });
  }, async ({ projectId, projectPath, worktreeId }) => {
    const { saveSession } = await import("../sessions.js");
    const { setProjectCoordinator } = await import("../projects.js");
    const { markSessionActive, markSessionInactive } = await import("../session-runtime.js");
    const { enqueue, listQueue } = await import("../session-queue.js");
    const { prepareVoiceAction, confirmVoiceAction } = await import("../voice-actions.js");
    const { readCoordinatorReply, stopWatchingCoordinator } = await import("../voice-replies.js");
    const { advanceSessionQueueFromConsumer } = await import("../../routes/sessions.js");
    const { codexAppServerManager } = await import("../codex-app-server.js");
    const timestamp = new Date().toISOString();
    await saveSession(projectPath, {
      id: sessionId, workingDirectory: projectPath, worktreeId, provider: "codex",
      model: "", mode: "default", status: "active", messages: [], createdAt: timestamp, lastActiveAt: timestamp,
    });
    await setProjectCoordinator(projectId, sessionId);
    markSessionActive(sessionId);
    const dispatch = async (action: string, message: string) => {
      const prepared = await prepareVoiceAction({ action, project: "demo", message });
      assert.ok(prepared.confirmation);
      const result = await confirmVoiceAction(prepared.confirmation.id);
      assert.ok(result.coordinator?.token);
      const token = result.coordinator.token;
      t.after(() => stopWatchingCoordinator(token));
      return token;
    };
    await enqueue(sessionId, {
      text: "unrelated", visibleText: "unrelated", provider: "codex", model: "",
      mode: "default", attachmentIds: [], origin: "send",
    });
    const first = await dispatch("message_coordinator", "Check login");
    const second = await dispatch("consult_coordinator", "How would offline drafts fit our editor?");
    const third = await dispatch("message_coordinator", "Check login");
    const queue = await listQueue(sessionId);
    assert.equal(queue[1].text, "Check login");
    assert.match(queue[2].text, /read-only.*Do not implement.*offline drafts/s);
    assert.notEqual(first, third);
    let index = 0;
    t.mock.method(codexAppServerManager, "startPlanTurn", async (options, emit) => {
      assert.ok(options.message.includes(queue[index].text));
      const answer = ["wrong turn", "login fixed yesterday", "use local storage", "partial"][index++];
      emit({ type: "run.started", sessionId, timestamp, model: "", workingDirectory: projectPath });
      emit({ type: "assistant.text", text: "working" });
      emit({ type: "assistant.text", text: answer });
      emit(index === 4 ? { type: "run.failed", sessionId, timestamp, error: "failed" }
        : { type: "run.completed", sessionId, timestamp, status: "completed", stopReason: "completed" });
      return { sessionId, done: Promise.resolve() };
    });
    markSessionInactive(sessionId);
    await advanceSessionQueueFromConsumer(projectId, worktreeId, sessionId);
    for (let i = 0; i < 200 && readCoordinatorReply(third).status === "pending"; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.deepEqual(readCoordinatorReply(first), { status: "answered", text: "login fixed yesterday", clipped: false });
    assert.deepEqual(readCoordinatorReply(second), { status: "answered", text: "use local storage", clipped: false });
    assert.equal(readCoordinatorReply(third).status, "error");
    assert.equal(index, 4);
  });
});

test("Voice captures a streamed coordinator answer on an idle session", async (t) => {
  const sessionId = "voice-idle-coordinator";
  await withSessionStartEnv(async ({ binDir }) => {
    await fs.writeFile(path.join(binDir, "anita"), `#!/usr/bin/env bash
echo '{"type":"run.started","sessionId":"${sessionId}"}'
echo '{"type":"assistant.text.delta","text":"Two "}'
echo '{"type":"assistant.text.delta","text":"options."}'
echo '{"type":"run.completed","sessionId":"${sessionId}"}'
`, { mode: 0o755 });
  }, async ({ projectPath, projectId }) => {
    await plantParentSession(projectPath, sessionId, "anita");
    const { setProjectCoordinator } = await import("../projects.js");
    const { prepareVoiceAction, confirmVoiceAction } = await import("../voice-actions.js");
    const { readCoordinatorReply, stopWatchingCoordinator } = await import("../voice-replies.js");
    await setProjectCoordinator(projectId, sessionId);
    const preview = await prepareVoiceAction({ action: "message_coordinator", project: "demo", message: "What are our options?" });
    const result = await confirmVoiceAction(preview.confirmation!.id);
    const token = result.coordinator!.token;
    t.after(() => stopWatchingCoordinator(token));
    for (let i = 0; i < 200 && readCoordinatorReply(token).status === "pending"; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.deepEqual(readCoordinatorReply(token), { status: "answered", text: "Two options.", clipped: false });
  });
});

test("provider errors have one live and durable receipt, including final lines and repeated terminal signals", async () => {
  const cases = [
    { provider: "anita", text: "Ollama Cloud: out of credits", newline: true },
    { provider: "anita", text: "401: invalid API key", newline: false },
    { provider: "anita", text: "model minimax-m3.1-flash unavailable", newline: true },
    { provider: "claude", text: "Usage limit reached", newline: false },
  ];
  for (const { provider, text, newline } of cases) {
    const sessionId = "provider-failure";
    const start = provider === "anita" ? { type: "run.started", sessionId }
      : { type: "system", subtype: "init", session_id: sessionId };
    const failure = provider === "anita" ? { type: "run.failed", sessionId, error: { message: text } }
      : { type: "result", is_error: true, result: text, session_id: sessionId };
    await withSessionStartEnv(async ({ binDir }) => {
      await fs.writeFile(path.join(binDir, provider), `#!/bin/sh
printf '%s\\n' '${JSON.stringify(start)}'
printf '%s' '${JSON.stringify(failure)}'
${newline ? `printf '\\n%s\\n' '${JSON.stringify(failure)}'` : ""}
exit 1
`, { mode: 0o755 });
    }, async ({ baseUrl, worktreeId }) => {
      const params = new URLSearchParams({ worktreeId, provider, message: "Run checks" });
      const response = await fetch(`${baseUrl}/sessions/stream?${params}`);
      const live = await readLiveFailures(response);
      assert.deepEqual(live.map(item => item.error), [text]);
      const reload = await fetch(`${baseUrl}/sessions/${sessionId}/events?worktreeId=${worktreeId}`);
      const events: { id: string; type: string; data: { error?: string } }[] = await reload.json();
      assert.deepEqual(events.filter(e => e.type === "run.failed").map(e => [e.id, e.data.error]),
        [[live[0].eventId, text]]);
    });
  }
});

test("failed Anita revision survives recovery without replay and retries only the selected failure", async () => {
  const sessionId = "implementation";
  await withSessionStartEnv(async ({ binDir, homeDir }) => {
    await fs.writeFile(path.join(binDir, "anita"), `#!/bin/sh
echo '{"type":"run.started","sessionId":"${sessionId}"}'
if [ -f "${homeDir}/fixed" ]; then
  echo '{"type":"run.completed","sessionId":"${sessionId}"}'
else
  echo '{"type":"run.failed","sessionId":"${sessionId}","error":"Ollama Cloud: out of credits"}'
fi
`, { mode: 0o755 });
  }, async ({ projectId, projectPath, worktreeId, baseUrl, homeDir }) => {
    const { createTask } = await import("../tasks.js");
    const { createUnstartedSession, getEvents } = await import("../sessions.js");
    const { listQueue, deferQueuedMessage, firstReadyQueuedMessage } = await import("../session-queue.js");
    const { dispatchTaskVerification, reportVerification } = await import("../task-verification.js");
    const { advanceSessionQueueFromConsumer } = await import("../../routes/sessions.js");
    const { runQueueRecovery } = await import("../queue-recovery.js");
    const { getSessionRuntime } = await import("../session-runtime.js");
    await createUnstartedSession({ id: worktreeId, path: projectPath }, "Implementation",
      { provider: "anita", model: "ollama-cloud/minimax-m3.1-flash" }, sessionId);
    const task = await createTask({ projectId, worktreeId, primarySessionId: sessionId, title: "Test verification",
      description: "Check failure handling", createdBy: { kind: "coordinator", sessionId: "coordinator" } });
    const { attempt, verifierId } = (await reportVerification(task.id, "ready", "evidence", sessionId)).verification!;
    await reportVerification(task.id, "revise", "Check the queue", verifierId, attempt);
    await dispatchTaskVerification(task.id, async () => {});
    const id = `${attempt}-revise`;
    await deferQueuedMessage(sessionId, id, new Date(0).toISOString());
    const url = new URL(`/api/tasks/${task.id}`, baseUrl);
    const view = async () => (await fetch(url)).json();
    assert.equal((await view()).status, "running");
    await advanceSessionQueueFromConsumer(projectId, worktreeId, sessionId);
    async function waitForTurn(count: number) {
      for (let i = 0; i < 250; i++) {
        const events = await getEvents(projectPath, sessionId);
        if (!getSessionRuntime(sessionId).active && events.filter(e => e.type === "user_message").length === count) return events;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.fail("Turn did not settle");
    }
    const events = await waitForTurn(1);
    assert.equal(events.filter(e => e.type === "run.failed").length, 1);
    const failed = await view();
    assert.equal(failed.status, "needs_attention");
    assert.equal(failed.verificationFailure.text, "Ollama Cloud: out of credits");
    const held = await listQueue(sessionId);
    assert.equal(held[0].id, id);
    assert.equal(firstReadyQueuedMessage(held, Number.MAX_SAFE_INTEGER), null);
    let recoveries = 0;
    await runQueueRecovery({ advanceSessionQueue: async () => { recoveries++; } });
    assert.equal(recoveries, 0);
    await advanceSessionQueueFromConsumer(projectId, worktreeId, sessionId);
    assert.deepEqual(await listQueue(sessionId), held);
    await fs.writeFile(path.join(homeDir, "fixed"), "");
    const retry = () => fetch(`${url}/verification/retry`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ failureId: failed.verificationFailure.id }),
    });
    assert.equal((await retry()).status, 200);
    assert.equal((await retry()).status, 400);
    await waitForTurn(2);
    assert.equal((await view()).status, "running");
    assert.ok((await listQueue(sessionId))[0].retryAfter);
  });
});

test("Codex failure plus rejected completion produces only one error per turn", async (t) => {
  const sessionId = "codex-failure";
  await withSessionStartEnv(async ({ binDir, homeDir }) => {
    await installFakeCodex(binDir, { argvFile: path.join(homeDir, "argv"), sessionId });
  }, async ({ baseUrl, projectPath, worktreeId }) => {
    const { codexAppServerManager } = await import("../codex-app-server.js");
    const { getEvents } = await import("../sessions.js");
    const timestamp = new Date().toISOString();
    t.mock.method(codexAppServerManager, "startPlanTurn", async (_options, emit) => {
      emit({ type: "run.started", sessionId, timestamp, model: "", workingDirectory: projectPath });
      emit({ type: "run.failed", sessionId, timestamp, error: "Model unavailable" });
      throw new Error("Rejected completion");
    });
    for (const resumeSessionId of ["", sessionId]) {
      const params = new URLSearchParams({ worktreeId, provider: "codex", message: "Run", resumeSessionId });
      const stream = await (await fetch(`${baseUrl}/sessions/stream?${params}`)).text();
      assert.equal(stream.match(/Model unavailable/g)?.length, 1);
      assert.doesNotMatch(stream, /Rejected completion/);
    }
    const errors = (await getEvents(projectPath, sessionId)).filter(e => ["error", "run.failed"].includes(e.type));
    assert.deepEqual(errors.map(e => e.data.error), ["Model unavailable", "Model unavailable"]);
    assert.notEqual(errors[0].id, errors[1].id);
  });
});

test("verification preflight failure preserves unrelated work and clears when superseded", async () => {
  await withSessionStartEnv(async () => {}, async ({ projectId, projectPath, worktreeId }) => {
    const { createTask } = await import("../tasks.js");
    const { createUnstartedSession, getEvents } = await import("../sessions.js");
    const { listQueue, enqueue, firstReadyQueuedMessage } = await import("../session-queue.js");
    const { dispatchTaskVerification, reportVerification } = await import("../task-verification.js");
    const { advanceSessionQueueFromConsumer } = await import("../../routes/sessions.js");
    const { buildTaskViews } = await import("../task-views.js");
    const sessionId = "preflight";
    await createUnstartedSession({ id: worktreeId, path: projectPath }, "Implementation",
      { provider: "missing-agent", model: "" }, sessionId);
    const task = await createTask({ projectId, worktreeId, primarySessionId: sessionId, title: "Preflight",
      description: "Check unavailable provider", createdBy: { kind: "coordinator", sessionId: "coordinator" } });
    const ready = () => reportVerification(task.id, "ready", "evidence", sessionId);
    const { attempt, verifierId } = (await ready()).verification!;
    const revision = await reportVerification(task.id, "revise", "Revise", verifierId, attempt);
    await dispatchTaskVerification(task.id, async () => {});
    await advanceSessionQueueFromConsumer(projectId, worktreeId, sessionId);
    const [view] = await buildTaskViews([revision], [revision]);
    assert.equal(view.status, "needs_attention");
    assert.match(view.verificationFailure?.text ?? "", /Unknown agent provider: missing-agent/);
    assert.equal((await getEvents(projectPath, sessionId)).length, 1);
    const other = await enqueue(sessionId, {
      origin: "user", text: "Next", visibleText: "Next", provider: "anita", model: "", mode: "default", attachmentIds: [],
    });
    assert.equal(firstReadyQueuedMessage(await listQueue(sessionId))?.id, other.id);
    const fresh = await ready();
    assert.deepEqual(await listQueue(sessionId), [other]);
    assert.equal((await buildTaskViews([fresh], [fresh]))[0].status, "running");
  });
});

test("Codex startup rejection keeps new and existing unstarted sessions available for retry", async (t) => {
  const sessionId = "unstarted-verifier";
  await withSessionStartEnv(async ({ binDir, homeDir }) => {
    await installFakeCodex(binDir, { argvFile: path.join(homeDir, "argv"), sessionId });
  }, async ({ baseUrl, projectPath, worktreeId }) => {
    const { codexAppServerManager } = await import("../codex-app-server.js");
    const { createUnstartedSession, getSession, getEvents } = await import("../sessions.js");
    await createUnstartedSession({ id: worktreeId, path: projectPath }, "Verifier", { provider: "codex", model: "" }, sessionId);
    t.mock.method(codexAppServerManager, "startPlanTurn", async () => {
      throw new Error("Authentication required");
    });
    const params = new URLSearchParams({ worktreeId, provider: "codex", message: "Review", resumeSessionId: sessionId });
    for (const fresh of [false, true]) {
      if (fresh) params.delete("resumeSessionId");
      const failures = await readLiveFailures(await fetch(`${baseUrl}/sessions/stream?${params}`));
      assert.equal(failures.length, 1);
      const failure = failures[0];
      assert.equal(failure.error, "Authentication required");
      if (fresh) assert.notEqual(failure.sessionId, sessionId);
      else assert.equal(failure.sessionId, sessionId);
      assert.equal((await getSession(projectPath, failure.sessionId))?.unstarted, true);
      const events = await getEvents(projectPath, failure.sessionId);
      assert.deepEqual(events.map(event => event.type), ["user_message", "run.failed"]);
      assert.equal(events[1].id, failure.eventId);
    }
  });
});

test("first attached failure before run.started survives reload and retries on a fresh provider thread", async () => {
  await withSessionStartEnv(async ({ binDir, homeDir }) => {
    await fs.writeFile(path.join(binDir, "anita"), `#!/bin/sh
if [ ! -f "${homeDir}/retry" ]; then
  printf '%s' '{"type":"run.failed","sessionId":"","error":"Ollama Cloud: out of credits"}'
  exit 1
fi
printf '%s\\n' "$@" > "${homeDir}/args"
echo '{"type":"run.started","sessionId":"real-thread"}'
echo '{"type":"run.completed","sessionId":"real-thread"}'
`, { mode: 0o755 });
  }, async ({ baseUrl, projectPath, worktreeId, homeDir }) => {
    const { getSession } = await import("../sessions.js");
    const params = new URLSearchParams({ worktreeId, provider: "anita", message: "Check the release" });
    const run = () => fetch(`${baseUrl}/sessions/stream?${params}`);
    const failures = await readLiveFailures(await run());
    assert.equal(failures.length, 1);
    const { sessionId, eventId, error } = failures[0];
    assert.equal(error, "Ollama Cloud: out of credits");
    assert.equal((await getSession(projectPath, sessionId))?.unstarted, true);
    const reload = await fetch(`${baseUrl}/sessions/${sessionId}/events?worktreeId=${worktreeId}&limit=50`);
    const events: { id: string; type: string; data: { error?: string; text?: string } }[] = await reload.json();
    assert.deepEqual(events.map(event => event.type), ["user_message", "run.failed"]);
    assert.equal(events[0].data.text, "Check the release");
    assert.equal(events[1].id, eventId);
    assert.equal(events[1].data.error, error);

    await fs.writeFile(path.join(homeDir, "retry"), "");
    params.set("resumeSessionId", sessionId);
    params.set("message", "Retry");
    await readSse(await run());
    assert.doesNotMatch(await fs.readFile(path.join(homeDir, "args"), "utf8"), /^--resume$/m);
    const session = await getSession(projectPath, sessionId);
    assert.equal(session?.providerThreadId, "real-thread");
    assert.ok(!session?.unstarted);
  });
});

for (const outcome of ["steered", "turn-ended", "append failure", "lost reply"] as const) {
  test(`Codex async answer reaches the provider thread once (${outcome})`, async (t) => {
    const sessionId = "controller-session";
    await withSessionStartEnv(
      ({ projectPath }) => plantParentSession(projectPath, sessionId, "codex"),
      async ({ baseUrl, projectPath, worktreeId }) => {
        const { getSession, saveSession, appendEvent, getEvents } = await import("../sessions.js");
        const { markSessionActive, clearSessionRuntime } = await import("../session-runtime.js");
        const { listQueue, pauseQueue, getQueuePause } = await import("../session-queue.js");
        const { codexAppServerManager } = await import("../codex-app-server.js");
        const session = await getSession(projectPath, sessionId);
        assert.ok(session);
        await saveSession(projectPath, { ...session, providerThreadId: "thread-1" });
        await appendEvent(projectPath, sessionId, {
          id: "event-1", sessionId, timestamp: new Date().toISOString(), type: "user_input_requested",
          data: {
            delivery: "async", itemId: "call_1",
            questions: [{ id: "call_1:0", header: "Question", question: "Choose?" }],
          },
        });
        // Hold the runtime active during the terminal race so the queue
        // remains inspectable until the dispatch loop would take over.
        markSessionActive(sessionId);
        t.after(() => clearSessionRuntime(sessionId));
        await pauseQueue(sessionId, "user_input");
        const steer = t.mock.method(codexAppServerManager, "steerSession", async () => {
          if (outcome === "lost reply") throw new Error("Connection closed");
          return outcome === "turn-ended" ? "turn-ended" : "steered";
        });
        const answer = (id: string, choice = "Option B") => fetch(
          `${baseUrl}/sessions/${sessionId}/user-input?worktreeId=${worktreeId}`,
          {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ answers: { [id]: choice } }),
          }
        );
        assert.equal((await answer("stale:0")).status, 400);
        if (outcome === "append failure" || outcome === "lost reply") {
          if (outcome === "append failure") {
            t.mock.method(fs, "appendFile", async () => {
              throw new Error("Injected transcript failure");
            }, { times: 1 });
          }
          const first = await answer("call_1:0");
          assert.equal(first.status, 400);
          assert.match(await first.text(), outcome === "append failure" ? /Injected transcript failure/ : /Connection closed/);
          // If retried, a second steer would now fall back to a queued turn.
          steer.mock.mockImplementation(async () => "turn-ended");
          assert.equal((await answer("call_1:0", "Option A")).status, 400);
          if (outcome === "lost reply") {
            const retry = await answer("call_1:0");
            assert.equal(retry.status, 400);
            assert.match(await retry.text(), /uncertain/);
            assert.equal(steer.mock.callCount(), 1);
            assert.deepEqual(await listQueue(sessionId), []);
            assert.equal(await getQueuePause(sessionId), "user_input");
            return;
          }
        }
        const responses = await Promise.all([answer("call_1:0"), answer("call_1:0")]);
        assert.deepEqual(responses.map((r) => r.status).sort(), [200, 400]);
        const text = "Choose?\nAnswer: Option B";
        assert.deepEqual(steer.mock.calls.map((call) => call.arguments), [["thread-1", text]]);
        const queue = await listQueue(sessionId);
        assert.deepEqual(queue.map((item) => item.text), outcome === "turn-ended" ? [text] : []);
        assert.equal(await getQueuePause(sessionId), null);
        const events = await getEvents(projectPath, sessionId);
        assert.equal(events.filter((event) => event.type === "user_input_response").length, 1);
      }
    );
  });
}

test("streamed user and assistant timestamps match reloaded history", async () => {
  const sessionId = "message-times";
  await withSessionStartEnv(async ({ binDir }) => {
    await fs.writeFile(path.join(binDir, "anita"), `#!/bin/sh
echo '{"type":"run.started","sessionId":"${sessionId}"}'
echo '{"type":"assistant.text.delta","text":"Ready."}'
echo '{"type":"run.completed","sessionId":"${sessionId}"}'
`, { mode: 0o755 });
  }, async ({ baseUrl, worktreeId }) => {
    const params = new URLSearchParams({ worktreeId, provider: "anita", message: "Status?" });
    const live = await readSse(await fetch(`${baseUrl}/sessions/stream?${params}`)) as {
      event?: { type: string }; messageTimestamp?: string;
    }[];
    const response = await fetch(`${baseUrl}/sessions/${sessionId}/events?worktreeId=${worktreeId}`);
    const history: { type: string; timestamp: string }[] = await response.json();
    for (const [streamType, savedType] of [["run.started", "user_message"], ["assistant.text", "assistant_response"]]) {
      const timestamp = live.find(item => item.event?.type === streamType)?.messageTimestamp;
      assert.ok(timestamp && Number.isFinite(Date.parse(timestamp)), streamType);
      assert.equal(timestamp, history.find(item => item.type === savedType)?.timestamp);
    }
  });
});
