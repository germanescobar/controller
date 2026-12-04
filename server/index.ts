import express from "express";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { projectsRouter } from "./routes/projects.js";
import {
  sessionsRouter,
  wakeBySessionIdRouter,
  queueBySessionIdRouter,
  goalBySessionIdRouter,
  monitorBySessionIdRouter,
  sendBySessionIdRouter,
  childrenBySessionIdRouter,
  collisionsRouter,
} from "./routes/sessions.js";
import { worktreesRouter } from "./routes/worktrees.js";
import { tasksRouter } from "./routes/tasks.js";
import { ensureTasksBackfilled } from "./lib/task-backfill.js";
import { eventsRouter } from "./routes/events.js";
import { modelsRouter } from "./routes/models.js";
import { apiKeysRouter } from "./routes/api-keys.js";
import { agentsRouter } from "./routes/agents.js";
import { skillsRouter } from "./routes/skills.js";
import { getAvailableAgentProviders } from "./lib/agents.js";
import { listSessionRuntimes } from "./lib/session-runtime.js";
import {
  installSessionRuntimeShutdownHandlers,
} from "./lib/process-shutdown.js";
import { getCachedPersistedAttentionSnapshot } from "./lib/session-attention.js";
import { getProject } from "./lib/projects.js";
import {
  isWorktreeUnavailable,
  resolveWorktree,
  worktreeNotFoundMessage,
  worktreeNotFoundPayload,
} from "./lib/worktrees.js";
import { ptyManager } from "./lib/pty-manager.js";
import { buildScriptEnv } from "./lib/project-scripts.js";
import { restoreLoginShellPath } from "./lib/shell-env.js";
import { previewBrowserBridge } from "./lib/preview-browser.js";
import { browserRouter } from "./routes/browser.js";
import { terminalRouter } from "./routes/terminal.js";
import { integrationsRouter } from "./routes/integrations.js";
import { shortcutsRouter } from "./routes/shortcuts.js";
import { unifiedSkillsRouter } from "./routes/unified-skills.js";
import { memoryRouter } from "./routes/memory.js";
import { schedulesRouter } from "./routes/schedules.js";
import { getProjects } from "./lib/projects.js";
import { getSession } from "./lib/sessions.js";
import {
  fireAndForget,
  registerConsumer,
  startScheduler,
  stopScheduler,
} from "./lib/scheduler.js";
import { makeSchedulesConsumer } from "./lib/schedules.js";
import { makeRouteAdvanceDeps, makeWakesConsumer } from "./lib/wakes.js";
import { makeQueueRecoveryConsumer } from "./lib/queue-recovery.js";
import {
  listGoalSessions,
  makeGoalEvaluatorConsumer,
  type GoalEvaluatorDeps,
} from "./lib/goal-evaluator.js";
import { startScheduledRun } from "./lib/task-schedule.js";
import { installManagedSkills } from "./lib/managed-skills.js";
import { recoverStagedSkillBackups } from "./lib/unified-skills.js";
import { ensureMemoryDirs } from "./lib/memory.js";
import {
  installControllerCli,
  controllerCliInstalledPath,
  setBoundServerPort,
  writeControllerRuntimeFile,
} from "./lib/controller-cli.js";
import { installDefaultBrowserOpener } from "./lib/oauth-dynamic.js";
import { controllerHomeId, orchestratorHome } from "./lib/paths.js";
import { tryAcquireSharedLoopOwner } from "./lib/shared-loop-owner.js";
import { isTrustedLocalRequest, localApiGuard } from "./lib/local-request-guard.js";

function parsePort(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535
    ? parsed
    : fallback;
}

// Dev default for the API port. The packaged Controller app binds 3100;
// offset by 2 here so `npm run dev` next to a packaged Controller never
// collides on first try. Vite (client) uses the matching DEV_CLIENT_BASE_PORT
// in vite.config.ts.
const DEV_API_BASE_PORT = 3102;

const app = express();

installSessionRuntimeShutdownHandlers();
app.use(express.json({ limit: "50mb" }));
const devClientPort = process.env.CONTROLLER_DEV_INSTANCE === "1"
  ? parsePort(process.env.VITE_DEV_SERVER_PORT, 4502)
  : undefined;
app.use("/api", localApiGuard(() => {
  const address = server.address();
  return address && typeof address === "object" ? address.port : parsePort(process.env.PORT, 3100);
}, devClientPort));

app.use("/api/projects", projectsRouter);
app.use("/api/projects", worktreesRouter);
app.use("/api/projects", sessionsRouter);
app.use("/api/projects", eventsRouter);
app.use("/api/projects", schedulesRouter);
app.use("/api/sessions", wakeBySessionIdRouter);
app.use("/api/sessions", queueBySessionIdRouter);
app.use("/api/sessions", goalBySessionIdRouter);
app.use("/api/sessions", monitorBySessionIdRouter);
app.use("/api/sessions", sendBySessionIdRouter);
app.use("/api/sessions", childrenBySessionIdRouter);
app.use("/api/sessions", collisionsRouter);
app.use("/api/models", modelsRouter);
app.use("/api/api-keys", apiKeysRouter);
app.use("/api/agents", agentsRouter);
app.use("/api/agents", skillsRouter);
app.use("/api/browser", browserRouter);
app.use("/api/terminal", terminalRouter);
app.use("/api/integrations", integrationsRouter);
app.use("/api/shortcuts", shortcutsRouter);
app.use("/api", unifiedSkillsRouter);
app.use("/api", memoryRouter);
app.use("/api", tasksRouter);

// Available agent providers (installed AND enabled). Kept for the session
// picker and the Electron health check; richer status lives at /api/agents.
app.get("/api/agent-providers", async (_req, res) => {
  const providers = (await getAvailableAgentProviders()).map((p) => ({ id: p.id, name: p.name }));
  res.json(providers);
});

// Lets dev launchers verify that a live Controller owns the same state home.
app.get("/api/instance", (_req, res) => {
  res.json({ homeId: controllerHomeId() });
});

// Bulk session runtime snapshot — replaces the per-session /runtime polling
// the sidebar and SessionView were doing. One request returns the active
// state for every session currently known to the runtime map, plus the latest
// persisted attention snapshot. A cold scan refreshes that snapshot in the
// background so a large transcript archive cannot stall this endpoint.
app.get("/api/runtimes", (_req, res) => {
  const attention = getCachedPersistedAttentionSnapshot();
  res.json({
    sessions: listSessionRuntimes(attention.sessionIds),
    persistedAttentionReady: attention.ready,
  });
});

const shouldServeClient =
  process.env.SERVE_CLIENT_DIST === "1" || process.env.NODE_ENV === "production";
const clientDistDir =
  process.env.CLIENT_DIST_DIR ?? path.resolve(process.cwd(), "dist/client");
const clientIndexPath = path.join(clientDistDir, "index.html");

if (shouldServeClient && fs.existsSync(clientIndexPath)) {
  app.use(express.static(clientDistDir));
  app.get(/^(?!\/api\/|\/ws\/).*/, (_req, res) => {
    res.sendFile(clientIndexPath);
  });
}

const server = http.createServer(app);

// Route WebSocket upgrades explicitly. Multiple `WebSocketServer({ server, path })`
// instances attach independent upgrade listeners to the same HTTP server; a
// non-matching listener can still write a 400 after the matching one accepts,
// corrupting the stream with an invalid frame.
const terminalWss = new WebSocketServer({ noServer: true });

// WebSocket server that lets the renderer register the preview pane it owns so
// the browser bridge can forward agent commands to the visible `<webview>`.
const previewBrowserWss = new WebSocketServer({ noServer: true });
previewBrowserWss.on("connection", (ws: WebSocket) => {
  previewBrowserBridge.handleConnection(ws);
});

server.on("upgrade", (req, socket, head) => {
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : parsePort(process.env.PORT, 3100);
  const trusted = req.socket.remoteAddress !== undefined && req.headers.origin !== undefined &&
    isTrustedLocalRequest(req.headers, port, devClientPort, req.socket.remoteAddress, req.socket.localAddress);
  if (!trusted) {
    socket.destroy();
    return;
  }
  const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  if (pathname === "/ws/terminal") {
    terminalWss.handleUpgrade(req, socket, head, (ws) => {
      terminalWss.emit("connection", ws, req);
    });
    return;
  }
  if (pathname === "/ws/preview-browser") {
    previewBrowserWss.handleUpgrade(req, socket, head, (ws) => {
      previewBrowserWss.emit("connection", ws, req);
    });
    return;
  }
  socket.destroy();
});

const DEFAULT_TERMINAL_ID = "default";

function normalizeTerminalId(value: unknown): string {
  if (typeof value !== "string") return DEFAULT_TERMINAL_ID;
  const trimmed = value.trim();
  if (!trimmed) return DEFAULT_TERMINAL_ID;
  return /^[a-zA-Z0-9._-]+$/.test(trimmed) ? trimmed : DEFAULT_TERMINAL_ID;
}

terminalWss.on("connection", (ws: WebSocket) => {
  let ptyKey: string | null = null;
  let canResize = true;
  let unsubscribe: (() => void) | null = null;

  ws.on("message", async (raw: Buffer) => {
    let msg: { type: string; [key: string]: unknown };
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === "attach") {
      unsubscribe?.();
      unsubscribe = null;

      const projectId = msg.projectId as string;
      const worktreeIdParam = msg.worktreeId as string | undefined;
      const terminalId = normalizeTerminalId(msg.terminalId);
      const replayBuffer = msg.replayBuffer !== false;
      canResize = msg.canResize !== false;
      if (!projectId) return;

      const project = await getProject(projectId);
      if (!project) {
        ws.send(JSON.stringify({ type: "error", message: "Project not found" }));
        return;
      }

      const worktree = await resolveWorktree(projectId, worktreeIdParam);
      if (!worktree) {
        // Issue #367: the terminal-attach handler is reachable with a
        // project id in `worktreeId` too, so flatten the same enriched
        // 404 body the HTTP routes return into this transport's
        // single-string error field.
        const payload = await worktreeNotFoundPayload(
          projectId,
          worktreeIdParam
        );
        ws.send(
          JSON.stringify({
            type: "error",
            message: worktreeNotFoundMessage(payload),
          })
        );
        return;
      }
      if (isWorktreeUnavailable(worktree)) {
        ws.send(JSON.stringify({
          type: "error",
          message: `Cannot open a terminal in a ${worktree.presence} worktree`,
        }));
        return;
      }

      ptyKey = `${projectId}:${worktree.id}:${terminalId}`;
      const result = ptyManager.getOrCreate(
        ptyKey,
        worktree.path,
        buildScriptEnv({ project, worktree })
      );

      if (result.error) {
        ws.send(JSON.stringify({ type: "error", message: `Failed to spawn terminal: ${result.error}` }));
        return;
      }

      // Send buffered output so the terminal restores its state
      if (replayBuffer && result.buffer) {
        ws.send(JSON.stringify({ type: "replay", data: result.buffer }));
      }

      // Forward new PTY output to this WebSocket client
      unsubscribe = ptyManager.onData(ptyKey, (data: string) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "output", data }));
        }
      });

      ws.send(JSON.stringify({ type: "attached" }));
    } else if (msg.type === "input" && ptyKey) {
      ptyManager.write(ptyKey, msg.data as string);
    } else if (msg.type === "resize" && ptyKey) {
      ptyManager.resize(ptyKey, msg.cols as number, msg.rows as number, canResize);
    } else if (msg.type === "close" && ptyKey) {
      unsubscribe?.();
      unsubscribe = null;
      ptyManager.kill(ptyKey);
      ws.send(JSON.stringify({ type: "closed" }));
      ptyKey = null;
      ws.close(1000);
    }
  });

  ws.on("close", () => {
    unsubscribe?.();
    unsubscribe = null;
    if (ptyKey) {
      ptyManager.detachIfIdle(ptyKey);
    }
  });
});

const PORT = parsePort(process.env.PORT, DEV_API_BASE_PORT);

// In a packaged Electron build launched from Finder/Dock the inherited PATH is
// minimal, so agent CLIs (and the node their shebangs need) fail to spawn.
// Restore the login-shell PATH before accepting requests. Skipped in dev,
// where the terminal PATH is already inherited.
async function start(): Promise<void> {
  if (process.env.NODE_ENV === "production") {
    await restoreLoginShellPath();
  }
  // Wire the OAuth (dynamic / MCP) browser opener to Electron's
  // shell.openExternal when we're running inside the packaged app. The
  // server is `import()`-ed from the Electron main process in production,
  // so `import("electron")` here resolves to the real module (issue #280).
  await installDefaultBrowserOpener();
  await recoverStagedSkillBackups().catch((error: unknown) => {
    console.error("Failed to recover interrupted skill imports:", error);
  });
  // Ensure the Controller-owned memory directory exists (issue #350).
  // The global scope gets an empty directory on first start so the
  // agent's preamble can show `(empty)` placeholders; project scopes
  // are created lazily on first write so an onboarded project with no
  // memory yet doesn't ship an empty `projects/<id>/` directory.
  await ensureMemoryDirs().catch((error: unknown) => {
    console.error("Failed to ensure memory directories:", error);
  });
  // Install the CLI to a stable absolute path and publish the server URL, so
  // agents can reach it without depending on PATH or inherited env vars.
  try {
    await installControllerCli();
    console.log(`controller CLI ready at ${controllerCliInstalledPath()}`);
  } catch (error) {
    console.error("Failed to install controller CLI:", error);
  }
  server.listen(PORT, () => {
    // Publish the *actual* bound port to the runtime file. The pre-listen
    // `installControllerCli()` call above used `PORT` as a best-effort hint,
    // but the file is the contract out-of-Controller processes (e.g. a
    // Codex session spawned outside the app) use to discover the URL, so
    // it must reflect the port that's actually accepting connections.
    // Without this overwrite a port collision that walks to the next free
    // port would leave the file pointing at the unreachable original.
    const address = server.address();
    const boundPort =
      address && typeof address === "object" && typeof address.port === "number"
        ? address.port
        : PORT;
    // Stash the bound port in the module-scoped cache so every subsequent
    // reader — `controllerAgentEnv()` stamping `CONTROLLER_SERVER_URL` for
    // each spawned session, future callers of `serverUrl()` — agrees with
    // the runtime file and the actual listener. Without this, agents
    // spawned after a port drift would target the dead port from the stale
    // `process.env.PORT`, since the CLI prioritizes the env var over the
    // file (PR #402 follow-up to the issue-1740 P1 review thread).
    setBoundServerPort(boundPort);
    writeControllerRuntimeFile(boundPort).catch((error: unknown) => {
      console.error("Failed to write controller runtime file:", error);
    });
    console.log(`Server running on http://localhost:${boundPort}`);
    // One-time radar → tasks backfill (design §10). Task routes await the
    // same promise, so requests during the walk see the finished result.
    void ensureTasksBackfilled();
  });

  // The launcher only offers a liveness hint. Claim ownership here, after
  // startup, so simultaneous servers cannot both start shared work.
  let claiming = false;
  let owner = false;
  const tryStartSharedWork = async (): Promise<void> => {
    if (claiming || owner) return;
    claiming = true;
    try {
      const legacyUrl = process.env.CONTROLLER_SHARED_STATE_LEGACY_OWNER_URL;
      if (legacyUrl && await isLegacyOwnerAlive(legacyUrl)) return;
      const release = await tryAcquireSharedLoopOwner(orchestratorHome(), (error) => {
        console.error("Shared-loop ownership lost:", error);
        stopScheduler();
        process.exit(1);
      });
      if (!release) return;
      owner = true;
      clearInterval(retryOwnership);
      await installManagedSkills().catch((error: unknown) => {
        console.error("Failed to install managed skills:", error);
      });
      await startSharedWork();
      console.log("This server owns shared schedules, wakes, and goals.");
    } catch (error) {
      console.error("Failed to start shared work:", error);
      process.exit(1);
    } finally {
      claiming = false;
    }
  };
  const retryOwnership = setInterval(() => { void tryStartSharedWork(); }, 5_000);
  retryOwnership.unref?.();
  await tryStartSharedWork();
}

async function isLegacyOwnerAlive(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url.replace(/\/$/, "")}/api/agent-providers`, {
      signal: AbortSignal.timeout(1_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function startSharedWork(): Promise<void> {

  // Start the shared wakeup loop (issue #243) and register the schedules
  // consumer. The consumer scans every project for due schedules each tick
  // and starts a new session in-process for each, race-protected by the
  // per-project lock in `schedules.ts`.
  registerConsumer(
    makeSchedulesConsumer(
      {
        listProjects: async () =>
          (await getProjects()).map((p) => ({ id: p.id, path: p.path })),
        startSession: (params) => startScheduledRun(params),
      },
      fireAndForget
    )
  );

  // Register the wakes consumer (issue #339). Each tick it scans the
  // session queue directory for wakes whose `runAt` is now due and
  // delegates to the same `scheduleSessionQueueAdvance` chain the run
  // completion handler uses. `makeRouteAdvanceDeps` returns once the
  // routes module is loaded; registering before that resolves would
  // deadlock on a circular import.
  const wakeDeps = await makeRouteAdvanceDeps();
  registerConsumer(makeWakesConsumer(wakeDeps, fireAndForget));
  registerConsumer(makeQueueRecoveryConsumer(wakeDeps, fireAndForget));

  // Register the goal evaluator consumer (issue #339). Each tick it
  // enumerates sessions with an active goal and runs the cheap judge
  // loop on each. The `locateSession` dep walks every project's
  // worktrees via the shared `locateSessionById` helper so the
  // evaluator doesn't have to know the project layout ahead of time.
  //
  // Issue #339 review fixes:
  //   - `isSessionActive` skips judgment while a turn is mid-flight
  //     so a 5-turn goal can't be exhausted by ticks of one long run.
  //   - `readSession` lets the evaluator see the live session's
  //     `provider`/`model` (for continuation enqueue) and detect the
  //     archived case (so an archived session doesn't keep paying).
  //   - `advanceSessionQueue` fires the queue pipeline after the
  //     evaluator enqueues a continuation, so the goal loop doesn't
  //     stall after its first judgment.
  const { getSessionRuntime } = await import("./lib/session-runtime.js");
  const { locateSessionById } = await import("./lib/session-locator.js");
  const goalDeps: GoalEvaluatorDeps = {
    locateSession: async (sessionId) => {
      const located = await locateSessionById(sessionId);
      if (!located) return null;
      return {
        projectId: located.projectId,
        worktreeId: located.worktreeId,
        worktreePath: located.worktreePath,
      };
    },
    isSessionActive: (sessionId) => getSessionRuntime(sessionId).active,
    readSession: async (worktreePath, sessionId) =>
      getSession(worktreePath, sessionId),
    advanceSessionQueue: async (projectId, worktreeId, sessionId) => {
      const { advanceSessionQueueFromConsumer } = await import(
        "./routes/sessions.js"
      );
      await advanceSessionQueueFromConsumer(projectId, worktreeId, sessionId);
    },
  };
  registerConsumer(
    makeGoalEvaluatorConsumer(goalDeps, fireAndForget, listGoalSessions)
  );

  startScheduler();
}

void start();
