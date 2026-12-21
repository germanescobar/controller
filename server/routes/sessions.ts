import { coordinatorMessageRemoved, coordinatorTurn } from "../lib/voice-replies.js";
import { verificationIsCurrent, publishTaskNotification } from "../lib/task-verification.js";
import { Router, type Request, type Response, type NextFunction } from "express";
import { randomUUID } from "node:crypto";
import { exec } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getProject, getProjects } from "../lib/projects.js";
import {
  getProjectWorktrees,
  isWorktreeUnavailable,
  resolveWorktree,
  worktreeNotFoundPayload,
  type Worktree,
} from "../lib/worktrees.js";
import { isSafeId, projectStoreDir } from "../lib/paths.js";
import { rejectUnsafeIdParam } from "./safe-id-param.js";
import {
  sharedDedupeUserMessageEvents as dedupeUserMessageEvents,
  sharedParseSkillMarker as parseSkillMarker,
} from "../../shared/events-dedupe.js";
import { TAIL_DEDUPE_OVERLAP } from "../../shared/events-pagination.js";

const execAsync = promisify(exec);
import {
  getSessions,
  getSessionSummaries,
  getProjectSessionSummaries,
  getSession,
  getEvents,
  getEventsTail,
  archiveSession,
  updateSessionTitle,
  saveSession,
  appendEvent,
  saveAttachment,
  getAttachment,
  getAttachments,
  type AgentEvent,
  type AttachmentMetadata,
  type SessionSummary,
  type SessionState,
} from "../lib/sessions.js";
import { getApiKeyEnvVars } from "../lib/api-keys.js";
import { childProcessEnv } from "../lib/shell-env.js";
import { controllerAgentEnv } from "../lib/controller-cli.js";
import { escapeFollowUpMarkerLabel } from "../../shared/follow-up-markers.js";
import {
  buildControllerPreamble,
  framePreambleForPrompt,
  type PreambleRole,
} from "../lib/agent-preamble.js";
import {
  getAgentProvider,
  resolveAgentCommand,
  sendAnitaApprovalDecision,
  sendClaudeApprovalDecision,
  signalAgentProcess,
  type AgentStreamEvent,
  type ClaudeApprovalDecision,
  type ClaudeApprovalRequest,
  type ClaudePermissionSuggestion,
} from "../lib/agents.js";
import { getAgentSetting } from "../lib/agent-settings.js";
import { codexAppServerManager, CodexWriterConflictError } from "../lib/codex-app-server.js";
import { canonicalProviderId, DEFAULT_PROVIDER_ID } from "../lib/provider-id.js";
import {
  buildSkillHistoryMessage,
  buildSkillPrefix,
  extractSkillInvocation,
  getSkillProvider,
} from "../lib/skills.js";
import {
  resolveMentions,
  parseMentionsQuery,
  parseSelectionsQuery,
  type ResolvedSelection,
} from "../lib/mentions.js";
import { encodeSelectionsWire } from "../../shared/diff-selection.js";
import {
  claimSessionRunStart,
  consumePendingApproval,
  getSessionRuntime,
  markSessionActive,
  markSessionInactive,
  recordSessionAttentionEvent,
  createTurnRecorder,
  releaseSessionRunLease,
  releaseSessionRunStart,
  setSessionAwaitingUserInput,
  stopSessionRuntime,
  waitForSessionRunStart,
} from "../lib/session-runtime.js";
import {
  emitSessionAdded,
  emitSessionRemoved,
  emitSessionUpdated,
  emitProjectEvent,
} from "../lib/events.js";
import {
  enqueue as enqueueMessage,
  pauseQueue,
  clearQueuePause,
  getQueuePause,
  listQueue,
  removeFromQueue,
  dequeueFirst,
  beginQueuedDispatch,
  firstReadyQueuedMessage,
  nextQueuedMessage,
  deferQueuedMessage,
  setVerificationFailure,
  resolveQueuedMessage,
  clearQueue,
  withSessionQueueTransaction,
  type QueuedMessage,
  type QueuedMessageInput,
} from "../lib/session-queue.js";
import { deliverCodexAnswer } from "../lib/codex-answer.js";
import { acceptCodexSteer } from "../lib/codex-steer.js";
import { locateSessionById } from "../lib/session-locator.js";
import { findTaskBySessionId, registerTaskCommentLaunch, reserveWorktreeTask } from "../lib/tasks.js";
import {
  implicitTaskInput,
  recordTaskSessionTurn,
  validateRequestedTask,
  type TaskSessionTurn,
} from "../lib/task-sessions.js";
import type { Task } from "../../shared/tasks.js";
import {
  CollisionError,
  findSessionCollisions,
  listAllCollisions,
  pickOwner,
  quarantineCollision,
} from "../lib/session-collision.js";

// Strip ANSI escape codes (color, cursor, etc.)
const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, "");
}

function isBenignProviderStderrLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (trimmed.includes("Reading additional input from stdin")) return true;
  if (trimmed.includes("Reading prompt from stdin")) return true;
  if (/^OpenAI Codex v/i.test(trimmed)) return true;
  if (/^-{4,}$/.test(trimmed)) return true;
  if (/^(workdir|model|provider|approval|sandbox|reasoning effort|reasoning summaries|session id):/i.test(trimmed)) {
    return true;
  }
  if (/^hook: /i.test(trimmed)) return true;
  if (/^tokens used$/i.test(trimmed)) return true;
  if (/^\d{4}-\d{2}-\d{2}T.*\b(WARN|ERROR)\b.*failed to record rollout items/i.test(trimmed)) {
    return true;
  }
  if (/^\d{4}-\d{2}-\d{2}T.*\bWARN\b.*Failed to terminate MCP process group/i.test(trimmed)) {
    return true;
  }
  return false;
}

// Kill a spawned agent that produces no output between tool calls for this
// long — catches hangs such as an upstream request that never streams.
// Tool calls can be silent for their entire duration. Override per-deploy
// (this constant) or per-session via the `agentInactivityTimeoutMs` query/body
// field on `POST /sessions` (issue #386). The per-session override is
// persisted on the session file and re-applied on resume so the user does not
// have to re-pass it on follow-up turns.
const MAX_AGENT_INACTIVITY_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_AGENT_INACTIVITY_TIMEOUT_MS = (() => {
  const parsed = Number(process.env.AGENT_INACTIVITY_TIMEOUT_MS);
  return Number.isSafeInteger(parsed) &&
    parsed > 0 &&
    parsed <= MAX_AGENT_INACTIVITY_TIMEOUT_MS
    ? parsed
    : 10 * 60 * 1000;
})();
// Comment-line ping so idle proxies don't drop a quiet SSE connection.
const SSE_HEARTBEAT_INTERVAL_MS = 15 * 1000;
// How often the SSE handler emits an in-memory `run.idle` event while the
// child is alive and no terminal event has fired (issue #386). Drives the
// UI's "still running" indicator so users see progress during long
// synchronous tool calls instead of a frozen transcript. Not persisted;
// purely a liveness signal. Cadence is shorter than the default inactivity
// window (10 min) but long enough that the SSE stays quiet under normal
// traffic. Read from the `RUN_IDLE_PING_INTERVAL_MS` env var on each call
// so test suites can shrink the cadence without restarting the process;
// production deployments leave the var unset (defaults to 30s).
const DEFAULT_RUN_IDLE_PING_INTERVAL_MS = 30 * 1000;

function resolveRunIdlePingIntervalMs(): number {
  const parsed = Number(process.env.RUN_IDLE_PING_INTERVAL_MS);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_RUN_IDLE_PING_INTERVAL_MS;
}

/**
 * Resolve the per-session inactivity timeout (issue #386). The query-param
 * value (when a positive integer) wins; otherwise we honor an override
 * previously persisted on the session file; otherwise we fall back to the
 * global `AGENT_INACTIVITY_TIMEOUT_MS` env var, then the 10-minute default.
 *
 * `explicitlySupplied` is `true` only when the caller passed a positive
 * `agentInactivityTimeoutMs` on this turn — even if the value happens to
 * equal the current global default. Persistence uses that flag to decide
 * whether to write the field through to the session file. Without it we
 * would silently drop a user opt-in that matched the default, then
 * re-resolve from the global env on resume; after a deployment that
 * changes `AGENT_INACTIVITY_TIMEOUT_MS` the user's explicit choice
 * would be lost. (Codex review on PR #388.)
 */
function resolveAgentInactivityTimeoutMs(args: {
  queryValue: string | string[] | undefined;
  persistedValue: number | undefined;
}): { ms: number; explicitlySupplied: boolean } {
  const fromQuery = parsePositiveInt(args.queryValue);
  if (fromQuery !== undefined) {
    return { ms: fromQuery, explicitlySupplied: true };
  }
  if (
    args.persistedValue !== undefined &&
    Number.isSafeInteger(args.persistedValue) &&
    args.persistedValue > 0 &&
    args.persistedValue <= MAX_AGENT_INACTIVITY_TIMEOUT_MS
  ) {
    return { ms: args.persistedValue, explicitlySupplied: true };
  }
  return { ms: DEFAULT_AGENT_INACTIVITY_TIMEOUT_MS, explicitlySupplied: false };
}

function parsePositiveInt(
  raw: string | string[] | undefined
): number | undefined {
  if (raw === undefined) return undefined;
  const text = Array.isArray(raw) ? raw[0] : raw;
  if (typeof text !== "string") return undefined;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) &&
    parsed > 0 &&
    parsed <= MAX_AGENT_INACTIVITY_TIMEOUT_MS
    ? parsed
    : undefined;
}

const MAX_ATTACHMENT_COUNT = 5;
const MAX_ATTACHMENT_SIZE = 15 * 1024 * 1024;
const MAX_ATTACHMENT_TOTAL_SIZE = 35 * 1024 * 1024;
const SUPPORTED_ATTACHMENT_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/heic",
  "image/heif",
  "image/gif",
  "image/webp",
  "application/pdf",
  "application/json",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/zip",
]);

interface AttachmentUpload {
  name?: string;
  mimeType?: string;
  size?: number;
  data?: string;
}

function sanitizeFileName(name: string): string {
  const base = path.basename(name).replace(/[^a-zA-Z0-9._-]+/g, "-");
  return base.replace(/^-+|-+$/g, "") || "attachment";
}

function attachmentPublicMetadata(
  projectId: string,
  worktreeId: string,
  attachment: AttachmentMetadata
) {
  return {
    id: attachment.id,
    name: attachment.name,
    mimeType: attachment.mimeType,
    size: attachment.size,
    path: attachment.path,
    isImage: attachment.isImage,
    createdAt: attachment.createdAt,
    url: `/api/projects/${projectId}/attachments/${attachment.id}?worktreeId=${encodeURIComponent(worktreeId)}&v=${encodeURIComponent(attachment.createdAt)}`,
  };
}

interface SkillResolution {
  /** What we hand to the provider (`<skill block>` + `<user text>`). */
  agentMessage: string;
  /** What we persist to history so the user sees `[/skill: name] <text>` on reload. */
  historyText: string;
}

/**
 * Resolve an optional skill activation for the current turn. Returns the
 * augmented message + history text, or an error string the caller turns
 * into a 400. `skillName === undefined` means "no skill active" and the
 * caller passes the original `message` through unchanged.
 *
 * The orchestrator is the only source of truth for `/<skill-name>`
 * invocations across providers (see issue #98): the agent sees the skill
 * body prepended to the user text, and the session history records the
 * activation with a `[/skill: name] …` marker so the conversation reads
 * naturally on reload.
 */
async function resolveSkillActivation(
  skillName: string | undefined,
  providerId: string,
  cwd: string,
  userText: string
): Promise<SkillResolution | { error: string }> {
  if (!skillName) {
    return { agentMessage: userText, historyText: userText };
  }
  const provider = getSkillProvider(providerId);
  if (!provider) {
    return { error: `Unknown agent provider for skill: ${providerId}` };
  }
  const skillNames = [skillName];
  let message = userText;
  for (let marker = parseSkillMarker(message); marker; marker = parseSkillMarker(message)) {
    skillNames.push(marker.skillName);
    message = marker.rest;
  }

  const bodies = [];
  for (const name of skillNames) {
    const body = await provider.readBody(name, cwd);
    if (!body) {
      return {
        error: `Skill "${name}" was not found for ${provider.name}. ` +
          `The agent's slash-command paths are disabled; the orchestrator is the only source of truth.`,
      };
    }
    bodies.push(body);
  }

  // Accept a redundant slash invocation from older callers.
  const invocation = extractSkillInvocation(message);
  if (invocation?.skillName === bodies[0].metadata.name.toLowerCase()) {
    message = invocation.rest;
  }
  return {
    agentMessage: bodies.map(({ metadata, body }) =>
      buildSkillPrefix(metadata.name, body, path.dirname(metadata.path))
    ).join("") + message,
    historyText: bodies.reduceRight(
      (text, { metadata }) => buildSkillHistoryMessage(metadata.name, text),
      message,
    ),
  };
}

interface RunDiffSummary {
  diff: string;
  filesChanged: number;
  added: number;
  deleted: number;
}

async function createWorktreeSnapshot(worktreePath: string): Promise<string | null> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "coding-agent-index-"));
  const indexPath = path.join(tempDir, "index");
  const execOpts = {
    cwd: worktreePath,
    maxBuffer: 10 * 1024 * 1024,
    env: childProcessEnv({
      GIT_TERMINAL_PROMPT: "0",
      GIT_INDEX_FILE: indexPath,
    }),
  };

  try {
    try {
      await execAsync("git rev-parse --is-inside-work-tree", execOpts);
    } catch {
      return null;
    }

    try {
      await execAsync("git read-tree HEAD", execOpts);
    } catch {
      await execAsync("git read-tree --empty", execOpts);
    }

    await execAsync(
      "git ls-files -z --cached --others --modified --deleted --exclude-standard ':!.coding-agent' ':!.coding-agent/**' | git update-index --add --remove -z --stdin",
      execOpts
    );
    const { stdout } = await execAsync("git write-tree", execOpts);
    return stdout.trim() || null;
  } catch {
    return null;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function getRunDiff(
  worktreePath: string,
  beforeTree: string | null
): Promise<RunDiffSummary | null> {
  if (!beforeTree) return null;
  const afterTree = await createWorktreeSnapshot(worktreePath);
  if (!afterTree || afterTree === beforeTree) return null;

  try {
    const { stdout: diff } = await execAsync(
      `git diff --find-renames ${beforeTree} ${afterTree} -- . ":(exclude).coding-agent"`,
      {
        cwd: worktreePath,
        maxBuffer: 10 * 1024 * 1024,
        env: childProcessEnv({ GIT_TERMINAL_PROMPT: "0" }),
      }
    );
    if (!diff.trim()) return null;
    return summarizeRunDiff(diff);
  } catch {
    return null;
  }
}

function summarizeRunDiff(diff: string): RunDiffSummary {
  const files = diff
    .split(/(?=^diff --git )/m)
    .filter((section) => section.trim().startsWith("diff --git "));
  let added = 0;
  let deleted = 0;

  for (const line of diff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) deleted += 1;
  }

  return {
    diff,
    filesChanged: files.length,
    added,
    deleted,
  };
}

async function persistRunDiffEvent(
  worktreePath: string,
  sessionId: string,
  beforeTree: string | null
): Promise<void> {
  try {
    const summary = await getRunDiff(worktreePath, beforeTree);
    if (!summary || summary.filesChanged === 0) return;

    await appendEvent(worktreePath, sessionId, {
      id: randomUUID(),
      sessionId,
      timestamp: new Date().toISOString(),
      type: "run_diff",
      data: { ...summary },
    });
  } catch {
    // Diff cards are a convenience; never fail run completion because of them.
  }
}

export const sessionsRouter = Router();
// Reject new explicit requests at the HTTP boundary. Internal replay paths
// bypass this middleware so legacy queued turns and schedules can still run.
async function rejectPlanRequest(req: Request, res: Response, next: NextFunction) {
  if (req.body?.mode !== "plan" && req.query.mode !== "plan") return next();
  const sessionId = req.path.match(/\/sessions\/([^/]+)/)?.[1] ?? req.path.match(/^\/([^/]+)\/wake$/)?.[1];
  const inheritedId = sessionId ?? req.body?.parentId ?? req.query.parentId;
  const located = typeof inheritedId === "string" && isSafeId(inheritedId)
    ? await locateSessionById(inheritedId) : undefined;
  const provider = req.body?.provider || req.query.provider || located?.session.provider || DEFAULT_PROVIDER_ID;
  if (provider === "codex" || provider === "claude") {
    res.status(400).json({ error: "Plan mode is no longer supported for Codex or Claude; use default mode." });
    return;
  }
  next();
}
sessionsRouter.use(rejectPlanRequest);

rejectUnsafeIdParam(sessionsRouter, "sessionId", "session");
rejectUnsafeIdParam(sessionsRouter, "attachmentId", "attachment");

sessionsRouter.post("/:projectId/attachments", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const worktree = await resolveWorktree(
    req.params.projectId,
    req.query.worktreeId as string | undefined
  );
  if (!worktree) {
    res.status(404).json(
      await worktreeNotFoundPayload(
        req.params.projectId,
        req.query.worktreeId as string | undefined
      )
    );
    return;
  }

  const uploads = req.body.attachments as AttachmentUpload[] | undefined;
  if (!Array.isArray(uploads) || uploads.length === 0) {
    res.status(400).json({ error: "At least one attachment is required" });
    return;
  }
  if (uploads.length > MAX_ATTACHMENT_COUNT) {
    res.status(400).json({ error: `Attach up to ${MAX_ATTACHMENT_COUNT} files` });
    return;
  }

  let totalSize = 0;
  const saved: AttachmentMetadata[] = [];
  try {
    for (const upload of uploads) {
      const name = sanitizeFileName(upload.name ?? "");
      const mimeType = upload.mimeType || "application/octet-stream";
      if (!SUPPORTED_ATTACHMENT_TYPES.has(mimeType)) {
        res.status(400).json({ error: `${name} is not a supported file type` });
        return;
      }
      if (!upload.data || typeof upload.data !== "string") {
        res.status(400).json({ error: `${name} could not be read` });
        return;
      }
      const data = Buffer.from(upload.data, "base64");
      const size = data.byteLength;
      if (size <= 0) {
        res.status(400).json({ error: `${name} is empty` });
        return;
      }
      if (size > MAX_ATTACHMENT_SIZE) {
        res.status(400).json({ error: `${name} is larger than 15 MB` });
        return;
      }
      totalSize += size;
      if (totalSize > MAX_ATTACHMENT_TOTAL_SIZE) {
        res.status(400).json({ error: "Attachments are larger than 35 MB total" });
        return;
      }
      if (typeof upload.size === "number" && upload.size !== size) {
        res.status(400).json({ error: `${name} changed while uploading` });
        return;
      }

      const attachment = await saveAttachment(
        worktree.path,
        {
          id: randomUUID(),
          name,
          mimeType,
          size,
          path: "",
          isImage: mimeType.startsWith("image/"),
          createdAt: new Date().toISOString(),
        },
        data
      );
      saved.push(attachment);
    }

    res.json({
      attachments: saved.map((attachment) =>
        attachmentPublicMetadata(req.params.projectId, worktree.id, attachment)
      ),
    });
  } catch (error) {
    res.status(400).json({
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

sessionsRouter.get("/:projectId/attachments/:attachmentId", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }
  const worktree = await resolveWorktree(
    req.params.projectId,
    req.query.worktreeId as string | undefined
  );
  let attachment = worktree
    ? await getAttachment(worktree.path, req.params.attachmentId)
    : null;
  if (!attachment) {
    const worktrees = await getProjectWorktrees(req.params.projectId);
    for (const candidate of worktrees) {
      attachment = await getAttachment(candidate.path, req.params.attachmentId);
      if (attachment) break;
    }
  }
  if (!attachment || !attachment.isImage) {
    res.status(404).json({ error: "Attachment not found" });
    return;
  }
  try {
    const data = await fs.readFile(attachment.path);
    res.set("Cache-Control", "no-store");
    res.type(attachment.mimeType);
    res.send(data);
  } catch {
    res.status(404).json({ error: "Attachment file not found" });
  }
});

// Git diff for a worktree
sessionsRouter.get("/:projectId/git/diff", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }
  const worktree = await resolveWorktree(
    req.params.projectId,
    req.query.worktreeId as string | undefined
  );
  if (!worktree) {
    res.status(404).json(
      await worktreeNotFoundPayload(
        req.params.projectId,
        req.query.worktreeId as string | undefined
      )
    );
    return;
  }

  const execOpts = {
    cwd: worktree.path,
    maxBuffer: 10 * 1024 * 1024,
    env: childProcessEnv({ GIT_TERMINAL_PROMPT: "0" }),
  };

  let diff = "";

  // Tracked file changes (staged + unstaged vs HEAD)
  try {
    const { stdout } = await execAsync("git diff HEAD", execOpts);
    diff += stdout;
  } catch {
    // HEAD may not exist (empty repo) — fall back to staged only
    try {
      const { stdout } = await execAsync("git diff --cached", execOpts);
      diff += stdout;
    } catch { /* ignore */ }
  }

  // Untracked new files — produce a pseudo "new file" diff for each
  try {
    const { stdout: listOut } = await execAsync(
      "git ls-files --others --exclude-standard",
      execOpts
    );
    const untracked = listOut.split("\n").filter(Boolean).sort().slice(0, 50);
    const { readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const chunks = await Promise.all(
      untracked.map(async (file) => {
        try {
          const content = await readFile(join(worktree.path, file), "utf-8");
          const lines = content.split("\n");
          if (lines[lines.length - 1] === "") lines.pop();
          return (
            `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n` +
            lines.map((l) => `+${l}`).join("\n") +
            "\n"
          );
        } catch {
          // skip binary / unreadable
          return "";
        }
      })
    );
    diff += chunks.join("");
  } catch { /* ignore */ }

  res.json({ diff });
});

// Branch diff — committed changes on the current branch vs its merge-base with main/master
sessionsRouter.get("/:projectId/git/branch-diff", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }
  const worktree = await resolveWorktree(
    req.params.projectId,
    req.query.worktreeId as string | undefined
  );
  if (!worktree) {
    res.status(404).json(
      await worktreeNotFoundPayload(
        req.params.projectId,
        req.query.worktreeId as string | undefined
      )
    );
    return;
  }

  const execOpts = {
    cwd: worktree.path,
    maxBuffer: 10 * 1024 * 1024,
    env: childProcessEnv({ GIT_TERMINAL_PROMPT: "0" }),
  };

  let diff = "";
  const baseCandidates = ["origin/main", "origin/master", "main", "master"];
  for (const base of baseCandidates) {
    try {
      const { stdout: mergeBase } = await execAsync(`git merge-base HEAD ${base}`, execOpts);
      const sha = mergeBase.trim();
      if (sha) {
        const { stdout } = await execAsync(`git diff ${sha}..HEAD`, execOpts);
        diff = stdout;
        break;
      }
    } catch {
      // try next candidate
    }
  }

  res.json({ diff });
});

/*
 * Pull-request metadata for the worktree's current branch (issue #387).
 *
 * Sibling to `git/diff` and `git/branch-diff`. Shells out to
 * `gh pr view --json …` (three parallel calls) inside the worktree's
 * cwd, with `GIT_TERMINAL_PROMPT=0` so a stale credential prompt
 * cannot hang the request. Returns `{ pr: PullRequest | null }` —
 * `pr: null` is the normal response when the branch has no PR; the
 * optional `error` field carries install / auth categories so the
 * client can log them.
 *
 * Caching: in-memory, keyed by `${worktreePath}::${branch}`, with
 * a 30s TTL and a fast-path invalidation whenever `git rev-parse
 * HEAD` returns a different SHA than the cached entry. The 30s TTL
 * exists as a backstop; the head-SHA match is the primary
 * invalidation so a new commit always re-fetches immediately.
 */
sessionsRouter.get("/:projectId/git/pr", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }
  const worktree = await resolveWorktree(
    req.params.projectId,
    req.query.worktreeId as string | undefined
  );
  if (!worktree) {
    res.status(404).json(
      await worktreeNotFoundPayload(
        req.params.projectId,
        req.query.worktreeId as string | undefined
      )
    );
    return;
  }

  try {
    const { fetchPullRequestForWorktree } = await import("../lib/pr-data.js");
    const payload = await fetchPullRequestForWorktree(worktree.path);
    res.json(payload);
  } catch (err) {
    // Never 5xx the panel over a benign gh failure — the v1 panel is
    // simply not rendered when `pr == null`.
    console.error("git/pr failed", err);
    res.json({ pr: null });
  }
});

// Stream a new session via SSE — must be before /:sessionId routes
sessionsRouter.get("/:projectId/sessions/stream", handleSessionStream);

/*
 * Start a new session headlessly (issue #190).
 *
 * The CLI / automation surface for kicking off a new agent run without
 * owning an SSE connection. Mirrors `GET /sessions/stream` — same body
 * validation, same provider dispatch, same persistence pipeline — but
 * responds with `{ sessionId, url }` once the first `run.started` event
 * lands, so the caller can hand the sessionId back to a human to follow
 * along in the UI.
 *
 * `url` is a `controller://project/<id>/worktree/<id>/session/<id>`
 * reference. The orchestrator's React app doesn't expose a public URL
 * scheme yet, so the URI is informational; the in-app sidebar picks the
 * session up automatically because the persistence layer already wrote
 * the session file by the time we return.
 */
sessionsRouter.post("/:projectId/sessions", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const body = (req.body ?? {}) as {
    worktreeId?: string;
    message?: string;
    title?: string;
    provider?: string;
    model?: string;
    mode?: "default" | "plan";
    skillName?: string;
    attachmentIds?: string[];
    mentions?: { path?: unknown; type?: unknown }[];
    // Line-range selection chips (issue #416). Same shape as the
    // client-side `SelectionMention`: path, list of contiguous
    // ranges, and the client-captured preview snippet. The headless
    // endpoint forwards the array through to the SSE handler so the
    // `resolveMentions` resolver can inline the snippet under a
    // `### Selection: path:start-end` header.
    selections?: {
      path?: unknown;
      ranges?: unknown;
      preview?: unknown;
    }[];
    reasoningEffort?: string;
    serviceTier?: "fast" | "flex";
    resumeSessionId?: string;
    // Optional parent session id (issue #353). When the CLI runs
    // `controller sessions start --parent <id>` (or `--parent self`,
    // which the CLI resolves to the calling session via the
    // `CONTROLLER_SESSION_ID` env var the orchestrator injects), the
    // resolved id is sent here. The new session's `SessionState.parentId`
    // is set to it before the run starts; subsequent
    // `controller sessions list --parent <id>` calls filter on it, and
    // the coordinator pattern from #351 reads it. Set once; never
    // mutated afterwards.
    parentId?: string;
    // Optional task to attach the new session to (`sessions start --task`).
    taskId?: string;
    // Optional per-session agent-inactivity timeout in ms (issue
    // #386). When the session is expected to run a long synchronous
    // run with long quiet periods between tool calls, the client can
    // extend the watchdog window above the 10-minute default here.
    // Persisted on the session file and re-applied on
    // resume so the user does not need to re-pass it on follow-up
    // turns. Negative or zero values are rejected by the SSE
    // handler; non-integers are ignored and the default applies.
    agentInactivityTimeoutMs?: number;
  };
  const worktreeId = body.worktreeId;
  const message = body.message ?? "";
  if (typeof worktreeId !== "string" || !worktreeId) {
    res.status(400).json({ error: "worktreeId is required" });
    return;
  }
  if (body.title !== undefined && (typeof body.title !== "string" || !body.title.trim())) {
    res.status(400).json({ error: "title must be a non-empty string" });
    return;
  }
  const mode: "default" | "plan" = body.mode === "plan" ? "plan" : "default";
  const attachmentIds = Array.isArray(body.attachmentIds)
    ? body.attachmentIds.filter((id): id is string => typeof id === "string")
    : [];
  const skillName = typeof body.skillName === "string" ? body.skillName.trim() || undefined : undefined;
  if (typeof message !== "string" || (!message.trim() && !skillName && attachmentIds.length === 0)) {
    res.status(400).json({ error: "message is required" });
    return;
  }

  // Reuse the SSE handler's validation + persistence path. The shim
  // response intercepts `writeHead(200, ...)` to hold the real response
  // open, captures the first `run.started` event to learn the agent's
  // sessionId, then flushes a JSON 200 with `{ sessionId, url }`. Any
  // preflight failure (handler returns 4xx before `writeHead`) is
  // forwarded as a JSON error. Subsequent stream events are discarded
  // — the persistence layer already wrote them to disk, and the UI
  // subscribes to the existing `GET /sessions/:sessionId/events`
  // endpoint to render the transcript live.
  const shim = makeSessionStartShim(project.id, worktreeId, res);
  try {
    await handleSessionStream(
      makeHeadlessSessionStartRequest(req, project.id, worktreeId, {
        message,
        title: body.title?.trim(),
        provider: body.provider,
        model: body.model,
        mode,
        skillName,
        attachmentIds,
        mentions: Array.isArray(body.mentions)
          ? body.mentions.filter(
              (entry): entry is { path: string; type: "file" | "directory" } =>
                Boolean(entry) &&
                typeof (entry as { path?: unknown }).path === "string" &&
                ((entry as { type?: unknown }).type === "file" ||
                  (entry as { type?: unknown }).type === "directory"),
            )
          : undefined,
        // Line-range selection chips (issue #416). Each row is
        // validated to its real shape: `path` is a string, `ranges`
        // is a list of `{ start: number; end: number }`, `preview`
        // is a string. Bad rows are dropped silently — the
        // orchestrator is the source of truth and a malformed
        // entry should not fail the whole enqueue.
        selections: Array.isArray(body.selections)
          ? body.selections.filter(
              (entry): entry is ResolvedSelection =>
                Boolean(entry) &&
                typeof (entry as { path?: unknown }).path === "string" &&
                Array.isArray((entry as { ranges?: unknown }).ranges) &&
                ((entry as { ranges: unknown[] }).ranges).every(
                  (range) =>
                    Boolean(range) &&
                    typeof (range as { start?: unknown }).start ===
                      "number" &&
                    typeof (range as { end?: unknown }).end === "number",
                ) &&
                typeof (entry as { preview?: unknown }).preview === "string",
            )
          : undefined,
        reasoningEffort: body.reasoningEffort,
        serviceTier: body.serviceTier,
        resumeSessionId: body.resumeSessionId,
        parentId: body.parentId,
        taskId: body.taskId,
        // Forward the per-session inactivity timeout (issue #386);
        // `makeHeadlessSessionStartRequest` validates positive
        // numbers and drops anything else before forwarding to the
        // SSE handler.
        agentInactivityTimeoutMs: body.agentInactivityTimeoutMs,
      }),
      shim.res
    );
  } catch (error) {
    shim.fail(error instanceof Error ? error.message : String(error));
  }
});

/*
 * `POST /api/projects/:projectId/sessions/branch` (issue #382).
 *
 * Branches an existing session into a brand-new empty-composer session
 * **without spawning an agent**. The new session:
 *
 *   - lives on the same project + worktree as the source (cross-worktree
 *     branches are intentionally out of scope — the user can always pick
 *     a different worktree when they start the first real turn);
 *   - has its events file prepended with the source's transcript so the
 *     chat view shows the prior conversation immediately, followed by a
 *     `branch_marker` event the chat view renders as a "Branched from
 *     <source>" divider;
 *   - stands on its own in the sidebar: no `parentId`, because that
 *     field marks a coordinator-spawned child (issues #351 / #353) and
 *     a fork of a conversation is not work delegated by it. Lineage is
 *     recorded by the `branch_marker` event instead;
 *   - is marked `unstarted: true` so the composer's provider / model /
 *     mode pickers stay unlocked — the whole point of a branch is "I
 *     want to try this with a different agent or model", so we do not
 *     copy the source's defaults into the new session's file;
 *   - uses a Controller-chosen UUID for the session id, **not** a
 *     provider-thread id. The first real turn the user types goes
 *     through the regular `POST /sessions` flow; `handleSessionStream`
 *     sees `unstarted: true`, drops `resumeSessionId` so the provider
 *     starts a fresh thread, and reads the branched session's own
 *     events file to prepend the copied transcript to the first-turn
 *     prompt so the agent still has the prior conversation in context. The
 *     provider's own thread id is captured on the session file as
 *     `providerThreadId` at `run.started`, and every *subsequent* turn
 *     resumes that id while the events file, URL and sidebar keep
 *     keying off the Controller UUID.
 *
 * This replaces the previous agent-spawning branch route (#364 / #380 /
 * #381), which started a real provider turn at branch time purely so the
 * new session id had provider backing. The visible side effect was an
 * empty agent reply the moment you clicked the icon — "it sent a
 * message". The `providerThreadId` indirection removes the need for that
 * trade-off entirely. The route is web-only by design; there is no CLI
 * verb (the `controller sessions branch` subcommand was removed along
 * with the old route).
 *
 * Wire shape (JSON body):
 *   {
 *     "sourceSessionId": "<sid>",   // required
 *     "upToEventId":     "<evid>",  // optional; cut point, inclusive
 *     "worktreeId":      "<wtid>",  // optional; defaults to source's worktree
 *     "title":           "<text>"   // optional; defaults to "Branch of <sourceTitle>"
 *   }
 *
 * `upToEventId` is what makes "branch from *this* response" work: the
 * copied transcript stops after that event instead of running to the
 * end of the source. Omit it to branch the whole conversation.
 *
 * Returns `{ sessionId, url }` synchronously.
 */
sessionsRouter.post("/:projectId/sessions/branch", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }
  const body = (req.body ?? {}) as {
    sourceSessionId?: string;
    upToEventId?: string;
    worktreeId?: string;
    title?: string;
    linkAsChild?: boolean;
  };
  const sourceSessionId = body.sourceSessionId;
  if (typeof sourceSessionId !== "string" || !sourceSessionId) {
    res.status(400).json({ error: "sourceSessionId is required" });
    return;
  }
  // `worktreeId` is optional — when absent, the branch inherits the
  // source's worktree. Cross-project branches aren't supported; the
  // source must live in the same project the route is mounted on.
  const located = await locateSessionById(sourceSessionId);
  if (!located) {
    res.status(404).json({ error: "Source session not found" });
    return;
  }
  if (located.projectId !== req.params.projectId) {
    res.status(400).json({
      error: "Source session must live in the same project as the branch",
    });
    return;
  }
  const { session: sourceSession, worktreePath } = located;
  // Resolve the worktree the branch should live on. Reject an explicit
  // override that doesn't resolve to a known worktree on this project
  // so we don't silently branch onto the main worktree and surprise
  // the user.
  // `located.worktreeId` reads the field off the source's session
  // file and falls back to `""` when it's absent (legacy sessions
  // written before worktrees existed). Resolve those to the project's
  // main worktree rather than persisting an empty id the sidebar
  // can't place.
  const worktrees = await getProjectWorktrees(req.params.projectId);
  let targetWorktreeId = located.worktreeId;
  if (!targetWorktreeId) {
    targetWorktreeId = (worktrees.find((w) => w.isMain) ?? worktrees[0])?.id ?? "";
  }
  if (typeof body.worktreeId === "string" && body.worktreeId.trim()) {
    if (!worktrees.some((w) => w.id === body.worktreeId)) {
      res
        .status(404)
        .json(
          await worktreeNotFoundPayload(req.params.projectId, body.worktreeId)
        );
      return;
    }
    targetWorktreeId = body.worktreeId;
  }
  const targetWorktree = worktrees.find((w) => w.id === targetWorktreeId);
  if (!targetWorktree || isWorktreeUnavailable(targetWorktree)) {
    res.status(409).json({ error: "Cannot branch into a missing or removed worktree" });
    return;
  }
  const targetWorktreePath = targetWorktree.path;
  // Read the source's events. The events file is the session's
  // transcript, full stop: the chat view renders from it, and
  // `handleSessionStream` reads the branched session's own copy to
  // build the first-turn prompt. Nothing is mirrored onto the session
  // file's `messages` — that field is provider-owned (Anita writes the
  // session file itself on some paths) and Controller only ever passes
  // it through, so duplicating the transcript there would create a
  // second copy to keep in sync for no reader's benefit.
  const allSourceEvents = await getEvents(worktreePath, sourceSessionId);
  // `upToEventId` cuts the transcript after the named event
  // (inclusive), so branching from the third of ten responses yields a
  // session containing three. An id we can't find is a client bug
  // worth surfacing rather than silently branching the whole thing.
  let sourceEvents = allSourceEvents;
  if (typeof body.upToEventId === "string" && body.upToEventId.trim()) {
    const cutIndex = allSourceEvents.findIndex(
      (event) => event.id === body.upToEventId
    );
    if (cutIndex === -1) {
      res.status(404).json({
        error: `Event ${body.upToEventId} not found in session ${sourceSessionId}`,
      });
      return;
    }
    sourceEvents = allSourceEvents.slice(0, cutIndex + 1);
  }
  const newSessionId = randomUUID();
  const now = new Date().toISOString();
  // The branch marker is a chat-view breadcrumb saying where this
  // conversation came from. It gets its own event type rather than
  // riding on a `user_message`: the user never typed it, so rendering
  // it as a chat bubble from them is a lie, and `messagesFromEvents`
  // would then feed it to the agent as a turn it has to interpret.
  // `branch_marker` renders as a divider with a link and is invisible
  // to the prompt builder. The client resolves the source's *current*
  // title from `sourceSessionId`, so none is baked in here — a later
  // rename of the source is reflected automatically.
  const branchMarkerEvent = {
    id: randomUUID(),
    sessionId: newSessionId,
    timestamp: now,
    type: "branch_marker" as const,
    data: {
      sourceSessionId,
      sourceUri: `controller://project/${project.id}/worktree/${located.worktreeId}/session/${sourceSessionId}`,
    },
  };
  // 1. Write the new session's events file: the source's events
  // verbatim, then the branch marker as the last line. The copied
  // events keep their original `sessionId` field — the chat view
  // renders from the file it was asked for, so the inner id is inert
  // (this matches what the old `seedBranchFromSource` did).
  const eventsDir = path.join(projectStoreDir(targetWorktreePath), "events");
  await fs.mkdir(eventsDir, { recursive: true });
  const newEventsPath = path.join(eventsDir, `${newSessionId}.jsonl`);
  const sourceLines = sourceEvents
    .map((event) => JSON.stringify(event))
    .join("\n");
  const markerLine = JSON.stringify(branchMarkerEvent);
  await fs.writeFile(
    newEventsPath,
    sourceLines ? `${sourceLines}\n${markerLine}\n` : `${markerLine}\n`
  );
  // 2. Write the new session file. Provider / model / mode /
  // reasoningEffort / serviceTier are deliberately left unset so the
  // composer's picker gate keeps them unlocked — picking a different
  // agent is the entire point of branching. `unstarted` keeps that
  // gate open and is what `handleSessionStream` keys off to run the
  // first turn on a fresh provider thread; `persistSessionStart`
  // clears it on that turn (its `saveSession` rewrites the whole file
  // without the flag).
  //
  // Ordinary branches remain independent. A continuation from a removed
  // worktree explicitly links to its source so the relationship survives
  // after the source workspace is gone.
  const derivedTitle =
    body.title && body.title.trim()
      ? body.title.trim()
      : sourceSession.title && sourceSession.title.trim()
        ? `Branch of ${sourceSession.title.trim()}`
        : "Branched session";
  await saveSession(targetWorktreePath, {
    id: newSessionId,
    title: derivedTitle,
    workingDirectory: targetWorktreePath,
    worktreeId: targetWorktreeId,
    ...(body.linkAsChild === true ? { parentId: sourceSessionId } : {}),
    model: "",
    // Empty, like every other Controller-started session. The
    // transcript lives in the events file alone.
    messages: [],
    createdAt: now,
    lastActiveAt: now,
    status: "active",
    unstarted: true,
  });
  // Tell other windows' sidebars about the new session so they can
  // insert it into the tree without polling.
  emitSessionAdded(req.params.projectId, targetWorktreeId, newSessionId);
  res.status(200).json({
    sessionId: newSessionId,
    url: `controller://project/${project.id}/worktree/${targetWorktreeId}/session/${newSessionId}`,
  });
});

/*
 * Build a minimal Express request shim that `handleSessionStream` accepts.
 * The SSE handler reads everything from `req.query`; we put the JSON body
 * through the same shape so the validation + provider dispatch paths run
 * unchanged. We intentionally drop `req.on("close", ...)` so the real HTTP
 * client closing the response is decoupled from the agent process — the
 * run continues even if the CLI exits immediately after printing the URL.
 */
export function makeHeadlessSessionStartRequest(
  req: Request<{ projectId: string }> | undefined,
  projectId: string,
  worktreeId: string,
  body: {
    message: string;
    title?: string;
    /**
     * Override the text the persistence layer records as the
     * user_message event. Defaults to `body.message` when omitted;
     * the branch route sets this to the pure `[/branch: …] <text>`
     * marker so the chat transcript stays audit-friendly even when
     * the agent's prompt is augmented with the inlined source
     * transcript (PR review P1 from chatgpt-codex-connector on
     * #365). On the wire this is forwarded as the `historyText`
     * query param; `handleSessionStream` reads it back via
     * `req.query.historyText`.
     */
    historyText?: string;
    provider?: string;
    model?: string;
    mode: "default" | "plan";
    skillName?: string;
    attachmentIds: string[];
    mentions?: { path: string; type: "file" | "directory" }[];
    // Line-range selection chips (issue #416). Forwarded as a query
    // string in the same `path:start-end|previewBase64,…` shape the
    // SSE client uses; `parseSelectionsQuery` is the single parser
    // for both endpoints. Bad rows are dropped silently — a
    // malformed selection should not fail the whole enqueue.
    selections?: ResolvedSelection[];
    reasoningEffort?: string;
    serviceTier?: "fast" | "flex";
    resumeSessionId?: string;
    // Optional parent session id (issue #353). Forwarded as a query
    // string so the SSE handler can stash it on the new session's
    // SessionState before persisting. Only honored on the
    // create-new-session path; queue-replay passes `resumeSessionId`
    // and never sets `parentId`.
    parentId?: string;
    // Task the new session joins (`sessions start --task`, `tasks create`).
    // Only honored on the create-new-session path.
    taskId?: string;
    // Per-session agent-inactivity timeout in ms (issue #386).
    // Forwarded as a query string so the SSE handler can resolve it
    // before arming the watchdog. Persisted on the session file
    // thereafter.
    agentInactivityTimeoutMs?: number;
  }
): Request<{ projectId: string }> {
  const query: Record<string, string> = {
    worktreeId,
    message: body.message,
    provider: body.provider || "",
    mode: body.mode,
  };
  if (body.historyText) query.historyText = body.historyText;
  if (body.title) query.title = body.title;
  if (body.model) query.model = body.model;
  if (body.skillName) query.skillName = body.skillName;
  if (body.attachmentIds.length) query.attachmentIds = body.attachmentIds.join(",");
  if (body.mentions?.length) {
    // Same wire format the SSE client uses (issue #312). Keeping the
    // shim's encoding aligned means the headless POST endpoint and the
    // composer's picker converge on a single parser.
    query.mentions = body.mentions
      .map((mention) => `${mention.path}|${mention.type}`)
      .join(",");
  }
  if (body.selections?.length) {
    // Same wire format the SSE client uses (issue #416):
    // `encodeSelectionsWire` emits `encodeURIComponent(token)|previewBase64`
    // entries joined by commas, so multi-range tokens survive the
    // decoder's comma split. `parseSelectionsQuery` is the single
    // parser for both endpoints.
    query.selections = encodeSelectionsWire(body.selections, (text) =>
      Buffer.from(text, "utf-8").toString("base64"),
    );
  }
  if (body.reasoningEffort) query.reasoningEffort = body.reasoningEffort;
  if (body.serviceTier) query.serviceTier = body.serviceTier;
  // Optional so the headless POST endpoint can drive the resume / queue-
  // replay branch through `handleSessionStream` for tests. Production
  // callers should leave this undefined for the POST endpoint — it is
  // a new-session-only API.
  if (body.resumeSessionId) query.resumeSessionId = body.resumeSessionId;
  if (body.parentId) query.parentId = body.parentId;
  if (body.taskId) query.taskId = body.taskId;
  // Per-session inactivity timeout (issue #386). Always forward when
  // the caller supplied a positive number — even when it matches the
  // default — so the SSE handler sees the user's intent explicitly
  // and the resolved-value vs. fallback distinction is unmistakable
  // in logs.
  if (
    typeof body.agentInactivityTimeoutMs === "number" &&
    Number.isFinite(body.agentInactivityTimeoutMs) &&
    body.agentInactivityTimeoutMs > 0
  ) {
    query.agentInactivityTimeoutMs = String(body.agentInactivityTimeoutMs);
  }
  return {
    params: { projectId },
    query,
    on: () => undefined,
  } as unknown as Request<{ projectId: string }>;
}

/*
 * Response shim for the headless session-start endpoint. Mirrors
 * `makeHeadlessStreamResponse` (used by `advanceSessionQueue`) but with
 * one critical difference: instead of swallowing every event, it holds
 * the real `res` open until the agent's first `run.started` event
 * lands, then flushes a JSON 200 with `{ sessionId, url }` and
 * discards everything after.
 *
 * The `res` returned to the SSE handler is a mock that
 *   - forwards preflight errors (`status().json()` before `writeHead`)
 *     to the real client so the CLI sees a clean 4xx with a message,
 *   - intercepts `writeHead(200, ...)` to start holding the response,
 *   - intercepts `write(...)` to scan SSE events for `run.started`,
 *   - returns no-ops for everything else.
 */
export function makeSessionStartShim(
  projectId: string,
  worktreeId: string,
  realRes: Response
): {
  res: Response;
  fail: (message: string) => void;
} {
  let headersSent = false;
  let finished = false;
  let buffer = "";
  let sessionId: string | null = null;
  // True after the first `run.started` lands. We keep the real `res` open
  // and discard subsequent stream events, but no longer scan the buffer
  // for terminal events — `handleSessionStream` will call `end()` once
  // the run completes, which closes the response with whatever was last
  // written (the JSON 200 with `{ sessionId, url }`).
  let startedEmitted = false;
  let lastError: string | null = null;

  function sessionUrl(id: string): string {
    return `controller://project/${projectId}/worktree/${worktreeId}/session/${id}`;
  }

  function sendPreflightError(status: number, body: { error: string }) {
    if (finished) return;
    finished = true;
    realRes.status(status).json(body);
  }

  function flushSessionStart(id: string) {
    if (finished) return;
    finished = true;
    realRes.status(200).json({ sessionId: id, url: sessionUrl(id) });
  }

  function scanBufferForStarted() {
    if (startedEmitted) return;
    let idx = buffer.indexOf("\n\n");
    while (idx !== -1) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const dataLine = block.split("\n").find((line) => line.startsWith("data: "));
      if (dataLine) {
        try {
          const event = JSON.parse(dataLine.slice(6));
          if (event && event.type === "anita_event" && event.event) {
            if (event.event.type === "run.started") {
              const id = typeof event.event.sessionId === "string" ? event.event.sessionId : "";
              if (id) {
                startedEmitted = true;
                sessionId = id;
                flushSessionStart(id);
                return;
              }
            } else if (
              event.event.type === "run.failed" ||
              event.event.type === "run.cancelled"
            ) {
              const errText =
                typeof event.event.error === "string"
                  ? event.event.error
                  : `Agent ${event.event.type.replace("run.", "")}`;
              lastError = errText;
              startedEmitted = true;
              return;
            }
          } else if (event && event.type === "error" && typeof event.text === "string") {
            lastError = event.text;
            startedEmitted = true;
            return;
          } else if (event && event.type === "stderr" && typeof event.text === "string" && event.text.trim()) {
            // Capture raw stderr forwarded by the handler so a silent
            // startup crash (e.g. anita rejecting `--model ""`) shows up
            // in the preflight error message instead of the generic
            // "Agent exited before reporting a sessionId" fallback
            // (issue #213). We deliberately do NOT set `startedEmitted`
            // here — stderr is informational, and the agent may still
            // recover and emit a real `run.started`. If it never does,
            // the most recent stderr line is what the user sees in the
            // preflight error.
            lastError = event.text;
          }
        } catch {
          // Ignore unparseable lines — the persistence layer handles them.
        }
      }
      idx = buffer.indexOf("\n\n");
    }
  }

  const res = {
    status: (code: number) => {
      if (code >= 400) {
        // Capture preflight error; the handler will call `.json(...)` next.
        return {
          json: (body: unknown) => {
            const message =
              body && typeof body === "object" && "error" in body && typeof (body as { error: unknown }).error === "string"
                ? (body as { error: string }).error
                : `Request failed (HTTP ${code})`;
            sendPreflightError(code, { error: message });
            return res;
          },
        };
      }
      // 2xx preflight writes are unusual (handler should call writeHead
      // for the SSE path) but we still no-op them.
      return {
        json: () => res,
        send: () => res,
      };
    },
    json: (body: unknown) => {
      // `res.json(...)` without a prior `res.status(...)` is unusual but
      // defensive: forward as a 500 with the body text if present.
      if (finished) return res;
      const message =
        body && typeof body === "object" && "error" in body && typeof (body as { error: unknown }).error === "string"
          ? (body as { error: string }).error
          : "Unexpected error";
      sendPreflightError(500, { error: message });
      return res;
    },
    writeHead: (_code: number, _headers?: Record<string, unknown>) => {
      headersSent = true;
      // Hold the real response open — do not write the SSE headers.
      // `flushSessionStart` will send a JSON 200 once `run.started`
      // lands, and `end()` will finalize the response.
      return res;
    },
    write: (chunk: string | Buffer) => {
      if (!headersSent || finished) return true;
      buffer += typeof chunk === "string" ? chunk : chunk.toString();
      scanBufferForStarted();
      return true;
    },
    end: () => {
      // If the SSE stream closed without `run.started` (e.g. the agent
      // crashed before reporting it), surface the last error we saw
      // (or a generic "no sessionId" fallback) so the CLI knows nothing
      // got started.
      if (!finished) {
        const message = lastError ?? "Agent exited before reporting a sessionId";
        sendPreflightError(500, { error: message });
      }
      if (!realRes.writableEnded) {
        realRes.end();
      }
      return res;
    },
    on: () => res,
  } as unknown as Response;

  return {
    res,
    fail: (message: string) => {
      if (finished) return;
      sendPreflightError(500, { error: message });
    },
  };
}

/* Finish metadata writes before releasing the run or acknowledging completion.
 * An immediate retry must see the current unstarted flag and provider thread. */
async function touchSession(cwd: string, sessionId: string) {
  try {
    const session = await getSession(cwd, sessionId);
    if (session) await saveSession(cwd, { ...session, lastActiveAt: new Date().toISOString() });
  } catch (error) {
    console.error(`[session] failed to touch session (session=${sessionId}):`, error);
  }
}

/* A provider can report the same failure on stdout, process exit, and
 * promise rejection. Share one receipt between live and replayed output. */
function createTurnFailureRecorder(
  req: Request,
  cwd: string,
  send: (event: AgentStreamEvent) => void,
  persistSessionStart: (id: string, options: { unstarted: true }) => Promise<void>,
) {
  const verification = verificationTurns.get(req);
  let failed = false;
  return {
    get failed() { return failed; },
    async record(sessionId: string, text: string) {
      if (failed) return;
      failed = true;
      // An attached composer needs an addressable transcript even when
      // the provider never allocated a thread. Headless starts still
      // reject the launch without claiming a session or its reserved task.
      if (!sessionId && req.method === "GET") {
        sessionId = randomUUID();
        try {
          await persistSessionStart(sessionId, { unstarted: true });
        } catch (error) {
          console.error(`[session] Could not initialize failed session ${sessionId}:`, error);
        }
      }
      const id = randomUUID();
      const timestamp = new Date().toISOString();
      const event: AgentStreamEvent = { type: "run.failed", sessionId, error: text, timestamp, eventId: id };
      if (!sessionId) return send(event);
      recordSessionAttentionEvent(sessionId, event);
      // Hold before close so recovery cannot replay a terminal failure if
      // the process dies before verification finalization.
      if (verification) {
        try {
          await setVerificationFailure(sessionId, verification.message.id, { id, text });
        } catch (error) {
          console.error(`[task verification] Could not hold ${verification.message.id}:`, error);
        }
      }
      try {
        await appendEvent(cwd, sessionId, {
          id, sessionId, timestamp, type: "run.failed", data: { error: text, verificationId: verification?.message.id },
        });
        await acknowledgeDispatch(req);
      } catch (error) {
        console.error(`[session] Could not save failure for ${sessionId}:`, error);
      }
      send(event);
    },
  };
}

/*
 * Runs one agent turn and streams it to the client over SSE. Also invoked
 * headlessly (with discarding req/res shims) by `advanceSessionQueue` to run
 * the next enqueued message after a turn completes — that path streams to no
 * one but still persists events and advances the queue (see issue #113).
 */
export async function handleSessionStream(
  req: Request<{ projectId: string }>,
  res: Response
) {
  const sessionId = req.query.resumeSessionId;
  const claimed = typeof sessionId === "string" && sessionId.length > 0;
  if (claimed && !await claimSessionRunStart(sessionId)) {
    res.status(409).json({ error: "A run is already active for this session" });
    return;
  }
  try {
    await startSessionStream(req, res);
  } finally {
    if (claimed) {
      releaseSessionRunStart(sessionId);
      if (!getSessionRuntime(sessionId).active) await releaseRunLeaseAndDrain(sessionId);
    }
  }
}

async function startSessionStream(
  req: Request<{ projectId: string }>,
  res: Response
) {
  const launch: { release?: () => void } = {};
  try {
    await launchSessionStream(req, res, launch);
  } finally {
    // Codex awaits the turn here. CLI providers transfer cleanup to their
    // child handlers because the stream returns before run.started.
    launch.release?.();
  }
}

async function launchSessionStream(
  req: Request<{ projectId: string }>,
  res: Response,
  launch: { release?: () => void },
) {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const worktree = await resolveWorktree(
    req.params.projectId,
    req.query.worktreeId as string | undefined
  );
  if (!worktree) {
    res.status(404).json(
      await worktreeNotFoundPayload(
        req.params.projectId,
        req.query.worktreeId as string | undefined
      )
    );
    return;
  }
  if (isWorktreeUnavailable(worktree)) {
    res.status(409).json({ error: `Cannot run a session in a ${worktree.presence} worktree` });
    return;
  }

  // Check single-store sessions too: waiting for a collision would allow
  // the first cross-worktree resume to create a second record.
  const resumeId = req.query.resumeSessionId as string | undefined;
  if (typeof resumeId === "string" && resumeId.length > 0) {
    const candidates = await findSessionCollisions(resumeId);
    if (candidates.length > 0) {
      const owner = pickOwner(candidates);
      const resumeWorktreeId = worktree.id;
      if (owner.projectId !== project.id || owner.worktreeId !== resumeWorktreeId) {
        res.status(409).json({
          error:
            "Cannot resume this session in a different worktree: it already lives in another worktree's store. " +
            "Resume from the owner worktree, or start a new linked session for cross-worktree continuation.",
          code: "session-collision",
          sessionId: resumeId,
          ownerWorktreeId: owner.worktreeId,
          ownerWorktreeName: owner.worktreeName,
          ownerWorktreePath: owner.worktreePath,
          duplicates: candidates
            .filter((c) => c.worktreeId !== owner.worktreeId)
            .map((c) => ({
              worktreeId: c.worktreeId,
              worktreeName: c.worktreeName,
              worktreePath: c.worktreePath,
              lastActiveAt: c.session.lastActiveAt,
            })),
        });
        return;
      }
    }
  }

  const verification = verificationTurns.get(req);
  const reply = queuedTurns.get(req)?.reply;
  const notification = verification?.message.verification?.notify ? verification : undefined;
  const message = typeof req.query.message === "string" ? req.query.message : "";
  // `historyText` overrides the text the persistence layer records
  // as the user_message event. The branch route sets this to the
  // pure `[/branch: …] <text>` marker so the chat transcript stays
  // audit-friendly even when the agent's prompt is augmented with
  // the inlined source transcript (PR review P1 from
  // chatgpt-codex-connector on #365). When absent, the persistence
  // layer records the same text the agent saw as its prompt — the
  // default for `start` / `wake` / resume paths.
  const historyTextOverride =
    (req.query.historyText as string | undefined) || undefined;
  // `resumeSessionId` arrives from the client as the **Controller**
  // session id (what the URL and the events file are keyed by). For
  // every session that was started by an agent these are the same
  // string, because the provider's thread id *is* the session id. For
  // a branched session (issue #382) they differ, so we keep the two
  // apart from here on:
  //
  //   - `controllerSessionId` — the events-file key / URL id. Never
  //     changes for the life of the session.
  //   - `resumeSessionId`     — what we hand the provider as
  //     `--resume`. `undefined` means "start a fresh thread".
  const controllerSessionId = req.query.resumeSessionId as string | undefined;
  let resumeSessionId = controllerSessionId;
  // Branched-session first turn. The session file carries
  // `unstarted: true` and its id is a Controller-chosen UUID with no
  // provider thread behind it. Drop the resume so the provider starts
  // fresh, and read the session's own events file — the transcript the
  // branch route copied into it — to build the first-turn prompt so
  // the agent has the prior conversation in context. Reading the
  // events rather than a mirrored `messages` array means there is
  // exactly one transcript, so a cut branch (`upToEventId`) can't hand
  // the agent turns the user cut off.
  let branchedTranscript = "";
  let branchedFirstTurn = false;
  if (controllerSessionId) {
    const existingSession = await getSession(worktree.path, controllerSessionId);
    if (existingSession?.unstarted) {
      branchedFirstTurn = true;
      branchedTranscript = existingSession.coordinatorHandoff || renderSourceTranscriptForAgent(
        messagesFromEvents(await getEvents(worktree.path, controllerSessionId))
      );
      resumeSessionId = undefined;
    } else if (existingSession?.providerThreadId) {
      // Second and later turns on a branched session: resume the
      // provider's own thread, not the Controller UUID.
      resumeSessionId = existingSession.providerThreadId;
    }
  }
  const reasoningEffort = req.query.reasoningEffort as
    | "none"
    | "minimal"
    | "low"
    | "medium"
    | "high"
    | "xhigh"
    | undefined;
  const serviceTier = req.query.serviceTier === "fast" ? "fast" : undefined;
  // Parent linkage is set only when creating a session. Resolve it before
  // selecting the provider so headless starts and direct SSE starts agree.
  const parentId = (req.query.parentId as string | undefined)?.trim() || undefined;
  const requestedTitle = (req.query.title as string | undefined)?.trim() || undefined;
  let parentProviderId: string | undefined;
  if (parentId && !controllerSessionId) {
    if (!isSafeId(parentId)) {
      res.status(400).json({ error: "Invalid parent session id" });
      return;
    }
    const parent = await locateSessionById(parentId);
    if (!parent) {
      res.status(404).json({ error: `Parent session not found: ${parentId}` });
      return;
    }
    if (!req.query.provider) {
      parentProviderId = canonicalProviderId(parent.session.provider || DEFAULT_PROVIDER_ID);
      if (!getAgentProvider(parentProviderId)) {
        res.status(400).json({
          error: `Parent session ${parentId} has no valid agent provider`,
        });
        return;
      }
      if (!(await getAgentSetting(parentProviderId)).enabled) {
        res.status(409).json({
          error: `Parent session ${parentId} uses a disabled agent provider: ${parentProviderId}`,
        });
        return;
      }
    }
  }
  const providerId = canonicalProviderId(
    (req.query.provider as string) || parentProviderId || DEFAULT_PROVIDER_ID
  );
  // Task-board role (design §7). A brand-new session may join a task
  // (`sessions start --task`, `tasks create`); a resumed one keeps the task
  // it already belongs to. The coordinator is recognized by its id.
  let requestedTaskId = controllerSessionId
    ? undefined
    : (req.query.taskId as string | undefined)?.trim() || undefined;
  let sessionTask: Task | null = null;
  if (requestedTaskId) {
    const validated = await validateRequestedTask(requestedTaskId, project.id, worktree.id);
    if ("error" in validated) {
      res.status(validated.status).json({ error: validated.error });
      return;
    }
    sessionTask = validated.task;
  } else if (controllerSessionId) {
    sessionTask = await findTaskBySessionId(controllerSessionId);
  }
  // Resolve the requested model. A client-supplied `--model` always wins.
  // For brand-new sessions only, fall back to the user's saved default for
  // the resolved provider (Settings → Agents → Default model). Without
  // this fallback the provider's `spawn` would receive `undefined` and
  // emit `--model ""`, which the anita CLI rejects with a misleading
  // "Invalid model format" error before any `run.started` event lands
  // (issue #213).
  //
  // Resume / follow-up / queue-replay turns deliberately skip the
  // Settings default: those flows carry their own model intent (the
  // session's stored model is preserved by the persistence layer via
  // `model ?? existing?.model ?? ""`), and silently swapping in a
  // different provider default when the user later changes Settings
  // would change the model under an already-running session without
  // any UI signal. PR review from chatgpt-codex-connector on #218.
  // Per-agent settings drive both the default model (new sessions only) and
  // whether the agent auto-approves its actions this turn. Auto-approve is
  // read fresh on every turn so toggling it in Settings takes effect on the
  // next turn without a restart.
  const agentSetting = await getAgentSetting(providerId);
  const autoApprove = agentSetting.autoApprove;
  const queryModel = typeof req.query.model === "string" ? req.query.model.trim() : "";
  let model: string | undefined = queryModel || undefined;
  if (!model && !resumeSessionId) {
    const fallback = agentSetting.defaultModel;
    if (fallback && fallback.trim()) {
      model = fallback.trim();
    }
  }
  const mode = providerId === "codex" || providerId === "claude"
    ? "default"
    : (req.query.mode as "default" | "plan" | undefined) || "default";
  const attachmentIds = (req.query.attachmentIds as string | undefined)
    ?.split(",")
    .map((id) => id.trim())
    .filter(Boolean) ?? [];
  // `mentions` is the file/directory picker payload from the client
  // (issue #312). The format is `path|type,path|type,…`; the type
  // defaults to `file` when missing so a hand-crafted URL still parses.
  // `parseMentionsQuery` drops bad rows silently — the orchestrator is
  // the source of truth, and a malformed entry shouldn't fail the
  // whole turn.
  const mentionRequests = parseMentionsQuery(req.query.mentions as string | undefined);
  // `selections` is the line-range selection chip stack (issue #416).
  // The format is `path:start-end|previewBase64,…`. The preview is
  // base64-encoded so commas and newlines inside the snippet don't
  // break the comma split. `parseSelectionsQuery` drops malformed
  // rows silently for the same reason as `parseMentionsQuery`.
  const selectionRequests = parseSelectionsQuery(
    req.query.selections as string | undefined
  );
  const skillName = (req.query.skillName as string | undefined)?.trim() || undefined;
  const provider = getAgentProvider(providerId);
  if (!provider) {
    res.status(400).json({ error: `Unknown agent provider: ${providerId}` });
    return;
  }

  if (!message.trim() && !skillName && attachmentIds.length === 0) {
    res.status(400).json({ error: "message query param is required" });
    return;
  }
  if (attachmentIds.length > 0 && providerId !== "anita" && providerId !== "codex" && providerId !== "claude") {
    res.status(400).json({ error: `${provider.name} does not support attachments` });
    return;
  }

  const attachments = await getAttachments(worktree.path, attachmentIds);
  if (attachments.length !== attachmentIds.length) {
    res.status(400).json({ error: "One or more attachments could not be found" });
    return;
  }

  // Resolve the `@`-mentions (issue #312) before composing the prompt so
  // the mention block lands in both the agent message and the persisted
  // history — that round-trip is what makes session replays
  // deterministic. The prefix carries the inlined preview; the context
  // block is the deterministic listing the bubble re-renders on reload.
  // `selectionRequests` (issue #416) is the optional list of
  // line-range selection chips seeded from a rendered diff. The
  // resolver inlines each chip's client-captured snippet under a
  // `### Selection: path:start-end` header so the agent can refer
  // back to a specific span by name.
  const mentionResolution = await resolveMentions(
    worktree.path,
    mentionRequests,
    selectionRequests,
  );
  const skillResolution = await resolveSkillActivation(
    skillName,
    providerId,
    worktree.path,
    message
  );
  if ("error" in skillResolution) {
    res.status(400).json({ error: skillResolution.error });
    return;
  }
  // The persisted history carries the deterministic mention block (no
  // inline preview) so reload is cheap and the transcript is
  // byte-identical across runs of the same prompt. The skill markers
  // already ride on the history text; the mention block is a separate
  // prefix. The branch route overrides this with the pure
  // `[/branch: …] <text>` marker so the chat transcript stays
  // audit-friendly even when the agent's prompt is augmented with
  // the inlined source transcript (PR review P1 from
  // chatgpt-codex-connector on #365).
  const historyText = historyTextOverride
    ? historyTextOverride
    : mentionResolution.contextBlock
      ? `${mentionResolution.contextBlock}\n\n${skillResolution.historyText}`
      : skillResolution.historyText;

  // Pin the same owner for the prompt, CLI environment and first persist.
  if (!sessionTask && !worktree.isMain) {
    const existing = controllerSessionId ? await getSession(worktree.path, controllerSessionId) : null;
    const owner = await reserveWorktreeTask(project.id, worktree.id, () => implicitTaskInput({
      projectId: project.id,
      worktree,
      parentSessionId: existing?.parentId ?? parentId,
      title: existing ? existing.title : requestedTitle ?? deriveAutoTitle(historyText),
      firstMessage: historyText,
    }));
    launch.release = owner.release;
    sessionTask = owner.task;
    requestedTaskId = owner.task.id;
  }
  const preambleRole: PreambleRole | undefined = sessionTask
    ? { kind: "task", task: sessionTask }
    : controllerSessionId && project.coordinatorSessionId === controllerSessionId
      ? { kind: "coordinator" }
      : undefined;

  // Always tell the agent it's running inside Controller. Browser tooling is
  // covered by the managed `browser` skill installed on startup.
  //
  // Delivery channel depends on the provider:
  //   - Anita: pass the preamble via `--system-prompt` (real system message, never
  //     echoed in the chat transcript). The skill prefix stays in the user
  //     message because it is per-turn and request-scoped.
  //   - Codex / Claude: prepend to the user message — the only reliable channel
  //     today (Codex ignores collaboration-mode developer instructions in default
  //     mode; Claude's plan mode flows through the stream-json control channel).
  //     The skill prefix, if any, stays after the preamble.
  //
  // The preamble threads the active project so the memory block can
  // surface the project-scoped pinned snippet and notes (issue #350).
  const controllerPreamble = await buildControllerPreamble({
    projectId: req.params.projectId,
    worktree: {
      id: worktree.id,
      name: worktree.name,
      path: worktree.path,
      isMain: worktree.isMain,
      portOffset: worktree.portOffset ?? 0,
    },
    role: preambleRole,
  });
  const usesSystemPrompt = providerId === "anita";
  const baseAgentMessage = mentionResolution.prefix
    ? `${mentionResolution.prefix}${skillResolution.agentMessage}`
    : skillResolution.agentMessage;
  // On a branched session's first turn (issue #382) the provider
  // starts a fresh thread, so there is no `--resume` to carry the
  // prior conversation. Prepend the branched transcript so the agent
  // has it in context. The chat-view transcript is independent — it
  // lives in the events file the branch route already seeded.
  const agentMessageWithBranch = branchedTranscript
    ? `${branchedTranscript}\n\n${baseAgentMessage}`
    : baseAgentMessage;
  const agentMessage = usesSystemPrompt
    ? agentMessageWithBranch
    : framePreambleForPrompt(controllerPreamble) + agentMessageWithBranch;
  const runStartTree = await createWorktreeSnapshot(worktree.path);

  // Every Codex turn uses the same app-server process, including the first
  // turn with attachments. This preserves its approval policy and avoids
  // competing writers when an existing thread is resumed.
  if (providerId === "codex") {
    await streamCodexPlanSession(req, res, {
      worktreePath: worktree.path,
      worktreeId: worktree.id,
      projectId: req.params.projectId,
      runStartTree,
      message: agentMessage,
      historyText,
      resumeSessionId,
      model,
      reasoningEffort,
      serviceTier,
      mode,
      providerId,
      attachments,
      autoApprove,
      parentId,
      requestedTitle,
      requestedTaskId,
      taskId: sessionTask?.id,
      worktree,
      // Branched-session plumbing (issue #382). The Codex path has
      // its own `persistSessionStart`, so it needs the same two
      // facts the SSE path derives above: which Controller id the
      // events file is keyed by, and whether this is the branched
      // session's first turn (so it captures `providerThreadId`).
      controllerSessionId,
      branchedFirstTurn,
      isCoordinator: project.coordinatorSessionId === controllerSessionId && !!controllerSessionId,
      // Per-session agent-inactivity timeout (issue #386). Resolved
      // by the caller so the Codex path reuses the same logic — the
      // persisted field is the only thing that survives across
      // resumes, so we forward the resolved `{ ms,
      // explicitlySupplied }` pair here and the Codex
      // `persistSessionStart` writes it through. `explicitlySupplied`
      // is what distinguishes "user opted in for this session" from
      // "fallback to the global default" — without it, a user opt-in
      // that happens to equal the current default would be silently
      // dropped (codex review on PR #388). Uses `worktree.path`
      // rather than the locally-shadowed `worktreePath` constant
      // because the Codex branch fires before the SSE-handler-
      // internal `const worktreePath` is declared further down.
      agentInactivityTimeoutMs: resolveAgentInactivityTimeoutMs({
        queryValue: req.query.agentInactivityTimeoutMs as
          | string
          | string[]
          | undefined,
        persistedValue:
          controllerSessionId && !branchedFirstTurn
            ? (
                await getSession(worktree.path, controllerSessionId)
              )?.agentInactivityTimeoutMs
            : undefined,
      }),
    });
    return;
  }

  if (!provider.spawn) {
    res.status(400).json({ error: `${providerId} does not support CLI sessions` });
    return;
  }

  // Resolve the CLI to an absolute path before streaming so a missing agent
  // fails with a clean 400 instead of a mid-stream ENOENT.
  let resolvedCommand: string;
  try {
    resolvedCommand = await resolveAgentCommand(providerId);
  } catch (error) {
    res.status(400).json({
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const apiKeyEnv = await getApiKeyEnvVars();

  const commentLaunch = controllerSessionId ? undefined : registerTaskCommentLaunch(requestedTaskId);
  let child: ReturnType<typeof provider.spawn>;
  try {
    await beginDispatch(req);
    child = provider.spawn({
      message: agentMessage,
      cwd: worktree.path,
      // Inject `CONTROLLER_SESSION_ID` for resumed sessions so the agent
      // can use `--parent self` when spawning child sessions. Brand-new
      // sessions get their id from the agent's first `run.started` event
      // (issue #353), so the env var is omitted there — the CLI surfaces
      // a clear error if the agent tries `--parent self` before knowing
      // its own id.
      env: {
        ...apiKeyEnv,
        // `CONTROLLER_SESSION_ID` is the *Controller* id — that's what
        // `--parent self` / `wake self` resolve against, not the
        // provider's thread id (they diverge on branched sessions).
        ...controllerAgentEnv({
          sessionId: controllerSessionId,
          taskId: sessionTask?.id,
          portOffset: worktree.portOffset ?? 0,
        }),
        ...(commentLaunch ? { CONTROLLER_TASK_COMMENT_LAUNCH_TOKEN: commentLaunch.token } : {}),
      },
      command: resolvedCommand,
      attachments,
      resumeSessionId,
      model,
      reasoningEffort,
      serviceTier,
      mode,
      autoApprove,
      systemPrompt: usesSystemPrompt ? controllerPreamble : undefined,
    });
  } catch (error) {
    commentLaunch?.close();
    throw error;
  }
  if (controllerSessionId) {
    markSessionActive(controllerSessionId, {
      submissionId: activeSubmissionId(req),
      provider: providerId,
      child,
      metadata: {
        projectId: req.params.projectId, worktreeId: worktree.id,
        isCoordinator: project.coordinatorSessionId === controllerSessionId,
      },
    });
  }
  const parseProviderEvent =
    provider.createParser?.(autoApprove) ?? provider.parseEvent.bind(provider);

  let stdoutBuffer = "";
  let eventProcessing = Promise.resolve();
  // Events are always keyed by the Controller session id, never the
  // provider's thread id — for a branched session (issue #382) those
  // differ, and the chat view reads the file the URL names. Empty for
  // a brand-new session, where the id only exists once the provider
  // reports it at `run.started`.
  let streamSessionId = controllerSessionId ?? "";
  const recordTurn = createTurnRecorder(providerId, { projectId: req.params.projectId, worktreeId: worktree.id });
  let userMessageWritten = false;
  let pausedForClaudeUserInput = false;
  let runTerminated = false;
  const failures = createTurnFailureRecorder(req, worktree.path, sendAgentEvent, persistSessionStart);
  // True when the most recent terminal event we streamed was
  // `run.cancelled` (i.e. Anita exited cleanly with code 130 after a
  // cooperative abort). When the child then closes with a non-zero
  // status, we must NOT synthesize a `run.failed` on top of it — the
  // synthetic banner is the exact bug this flag exists to prevent
  // (see issue #94).
  let runCancelled = false;
  // True while a plan-mode Claude approval prompt is awaiting the user's
  // decision. The process is intentionally idle then, so the inactivity
  // watchdog must stand down until the user answers and Claude resumes.
  let awaitingApproval = false;

  // Close stdin for CLIs that otherwise wait on an open pipe. We pass the
  // prompt as an argv argument, so these providers don't need stdin; leaving
  // it open has been observed to make Anita hang silently mid-run.
  //
  // Two exceptions keep their pipe open for the whole turn:
  // - Claude routes the prompt and live approval decisions over the
  //   stream-json control channel whenever auto-approve is
  //   off (manual approval for every action).
  // - Anita reads manual-approval decisions over its stdin line protocol
  //   (`approval.response` JSON lines) when auto-approve is off, so the
  //   /tool-approval responder can answer the running process. With
  //   auto-approve on it never reads stdin and resolves every gate itself, so
  //   we still close the pipe. Anita detaches its own stdin reader at
  //   end-of-run, so an open pipe no longer hangs it.
  const claudeUsesControlChannel =
    providerId === "claude" && !autoApprove;
  const anitaUsesApprovalChannel = providerId === "anita" && !autoApprove;
  if (
    (providerId === "anita" && !anitaUsesApprovalChannel) ||
    providerId === "codex" ||
    (providerId === "claude" && !claudeUsesControlChannel)
  ) {
    child.stdin?.end();
  }

  const worktreePath = worktree.path;
  // Non-null alias for the closures below, where TypeScript drops the
  // narrowing from the not-found check above.
  const boundWorktree: Worktree = worktree;
  const worktreeId = worktree.id;

  /**
   * Forward an agent event to the client, stamped with the **Controller**
   * session id (issue #382). On a branched session the provider picks its
   * own thread id and reports it on `run.started`; the web client calls
   * `attachToSession(event.sessionId)` off that event, so forwarding the
   * raw provider id would silently swap the user onto a session id that
   * has no events file and no URL. The provider's id is captured
   * separately as `providerThreadId` before this rewrite happens.
   */
  function sendAgentEvent(event: AgentStreamEvent) {
    reply?.observe(event);
    sseSend({
      type: "anita_event",
      event:
        streamSessionId &&
        "sessionId" in event &&
        event.sessionId !== streamSessionId
          ? { ...event, sessionId: streamSessionId }
          : event,
    });
  }

  /** Write the user message + create/update session file once we know the sessionId. */
  async function persistSessionStart(
    sessionId: string,
    options: { providerThreadId?: string; unstarted?: true } = {}
  ) {
    streamSessionId = sessionId;
    if (controllerSessionId) await clearQueuePause(sessionId);
    markSessionActive(sessionId, {
      submissionId: activeSubmissionId(req),
      provider: providerId,
      child,
      metadata: {
        projectId: req.params.projectId, worktreeId,
        isCoordinator: project?.coordinatorSessionId === sessionId,
      },
    });
    // Always write a user_message event so attachments persist for reloaded
    // sessions. Some providers (e.g. Anita) also write their own user_message
    // event with empty attachments; the GET /events endpoint collapses
    // consecutive duplicates with the same text.
    if (!userMessageWritten && !notification) {
      const skillMarker = parseSkillMarker(historyText);
      await appendEvent(worktreePath, sessionId, {
        id: randomUUID(),
        sessionId,
        timestamp: new Date().toISOString(),
        type: "user_message",
        data: {
          origin: verification?.message.origin ?? queuedTurns.get(req)?.message.origin ?? "user",
          text: historyText,
          submissionId: activeSubmissionId(req),
          ...(skillMarker ? { skillName: skillMarker.skillName } : {}),
          attachments: attachments.map((attachment) =>
            attachmentPublicMetadata(req.params.projectId, worktreeId, attachment)
          ),
        },
      });
      userMessageWritten = true;
    }
    // Merge with existing session file (preserve title/createdAt from earlier messages).
    // Apply the requested title only to a brand-new session. Existing titles,
    // including an intentional absence the user cleared, survive later turns.
    const existing = await getSession(worktreePath, sessionId);
    const title = existing ? existing.title : requestedTitle ?? deriveAutoTitle(historyText);
    await saveSession(worktreePath, {
      id: sessionId,
      title,
      workingDirectory: worktreePath,
      worktreeId,
      model: model ?? existing?.model ?? "",
      reasoningEffort: reasoningEffort ?? existing?.reasoningEffort,
      serviceTier: serviceTier ?? existing?.serviceTier,
      provider: providerId,
      mode,
      messages: existing?.messages ?? [],
      // `parentId` is set on brand-new sessions only (issue #353). The
      // resumed-session path deliberately preserves the existing
      // `parentId` so a child can't be re-parented by a later
      // `--parent` flag on a queue-replay. A later `parentId` on the
      // request is **ignored** when `existing` is set — the existing
      // file is the source of truth. The `existing?.parentId`
      // fallback is the bit that prevents `saveSession`'s full-file
      // overwrite from silently dropping the field on resume.
      ...(existing
        ? existing.parentId
          ? { parentId: existing.parentId }
          : {}
        : parentId
        ? { parentId }
        : {}),
      createdAt: existing?.createdAt ?? new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
      unstarted: options.unstarted,
      status: "active",
      // Branched-session provider-thread-id (issue #382). On a
      // branched session's first turn `sessionId` is the Controller
      // UUID and the provider picked its own thread id at
      // `run.started` — capture it so later turns `--resume` the
      // right thread. The `existing?.providerThreadId` fallback is
      // what stops `saveSession`'s full-file overwrite from dropping
      // the field on every subsequent turn. Absent for sessions that
      // were never branched, where the session id IS the thread id.
      ...(options.providerThreadId ?? existing?.providerThreadId
        ? {
            providerThreadId:
              options.providerThreadId ?? existing?.providerThreadId,
          }
        : {}),
      // Per-session inactivity-timeout override (issue #386). Persisted
      // here so a follow-up turn on the same session does not
      // require the client to re-supply it. On resume we preserve
      // the existing override because changing the inactivity
      // window mid-session from a different turn would be
      // surprising — the same logic that protects `parentId` and
      // `providerThreadId` above. On a brand-new session we
      // persist whenever the user opted in — even at a value equal
      // to the current global default — so a future deployment
      // that changes `AGENT_INACTIVITY_TIMEOUT_MS` does not
      // silently rebind the session. (Codex review on PR #388.)
      ...(existing
        ? existing.agentInactivityTimeoutMs
          ? { agentInactivityTimeoutMs: existing.agentInactivityTimeoutMs }
          : {}
        : inactivityTimeoutExplicitlySupplied
        ? { agentInactivityTimeoutMs: inactivityTimeoutMs }
        : {}),
    });
    await recordTaskTurnSafely({
      projectId: req.params.projectId,
      worktree: boundWorktree,
      sessionId,
      isNewSession: !existing,
      requestedTaskId,
      parentSessionId: existing?.parentId ?? parentId,
      title,
      firstMessage: historyText,
    });
    commentLaunch?.bind(sessionId);
    // Notify other clients (sidebar in another window) about the new
    // session so they can add it to the tree without polling. Only
    // emitted for brand-new sessions — resumed sessions don't need a
    // sidebar insert (issue #210).
    if (!existing) {
      emitSessionAdded(req.params.projectId, worktreeId, sessionId);
    } else if (existing.provider !== providerId && project?.coordinatorSessionId === sessionId) {
      emitProjectEvent({ type: "coordinator_activity", projectId: req.params.projectId });
    }
  }

  /**
   * Convert a normalized agent event to a persisted AgentEvent and append it.
   * Always invoked through the `eventProcessing` chain and awaited so the
   * `.coding-agent/events/` JSONL records events in stream order: each append
   * completes before the next is issued. Issuing these as concurrent
   * fire-and-forget writes let the OS reorder them, so a reloaded transcript
   * could render an assistant response ahead of the user turn that prompted it.
   */
  async function persistAgentEvent(event: AgentStreamEvent): Promise<void> {
    if (notification) {
      if (event.type === "assistant.text") notification.text = event.text;
      return;
    }
    if (!streamSessionId) return;
    if (
      event.type === "thread.status" ||
      event.type === "plan.delta" ||
      event.type === "run.idle"
    ) return;
    const agentEvent: AgentEvent = {
      id: randomUUID(),
      sessionId: streamSessionId,
      timestamp: new Date().toISOString(),
      type: getPersistedEventType(event),
      data: getPersistedEventData(event),
    };
    await appendEvent(worktreePath, streamSessionId, agentEvent);
    if (event.type === "assistant.text" && project && project.coordinatorSessionId === streamSessionId) {
      emitProjectEvent({ type: "coordinator_activity", projectId: project.id });
    }
  }

  // Track whether the SSE client is still connected so we avoid writing
  // to a closed response while letting the child process finish its work.
  let clientConnected = true;

  function sseSend(obj: Record<string, unknown>) {
    if (clientConnected) {
      res.write(`data: ${JSON.stringify(obj)}\n\n`);
    }
  }

  sseSend({ type: "started" });

  // Heartbeat keeps the SSE connection alive through idle proxies; the watchdog
  // reaps a child that has gone silent (alive but stalled) so the run fails
  // visibly instead of hanging forever. Issue #386: the inactivity window is
  // resolved per-stream so a client can extend it on sessions expected to run
  // long synchronous tool calls (e.g. `gh pr checks --watch` waiting on CI).
  // The Codex review on PR #388 also pushed us to track
  // `inactivityTimeoutExplicitlySupplied` separately so a user opt-in at
  // exactly the current global default survives a future env-var change.
  const providerName = provider.name;
  const {
    ms: inactivityTimeoutMs,
    explicitlySupplied: inactivityTimeoutExplicitlySupplied,
  } = resolveAgentInactivityTimeoutMs({
    queryValue: req.query.agentInactivityTimeoutMs as
      | string
      | string[]
      | undefined,
    persistedValue:
      controllerSessionId && !branchedFirstTurn
        ? (
            await getSession(worktreePath, controllerSessionId)
          )?.agentInactivityTimeoutMs
        : undefined,
  });
  let heartbeat: NodeJS.Timeout | undefined;
  let watchdog: NodeJS.Timeout | undefined;
  let watchdogFired = false;
  const activeToolCalls = new Set<string>();
  // In-memory liveness ping (issue #386). Sends a lightweight `run.idle`
  // event every RUN_IDLE_PING_INTERVAL_MS while the child is alive and no
  // terminal event has fired, so the UI can render a visible "still
  // running" indicator during long synchronous tool calls. Stopped on
  // terminal events / stream close.
  let idlePing: NodeJS.Timeout | undefined;

  function clearStreamTimers() {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    if (watchdog) {
      clearTimeout(watchdog);
      watchdog = undefined;
    }
    if (idlePing) {
      clearInterval(idlePing);
      idlePing = undefined;
    }
  }

  function resetWatchdog() {
    if (watchdogFired) return;
    if (watchdog) clearTimeout(watchdog);
    // Approvals and foreground tool calls can wait silently by design.
    if (awaitingApproval || activeToolCalls.size > 0) {
      watchdog = undefined;
      return;
    }
    watchdog = setTimeout(onInactivityTimeout, inactivityTimeoutMs);
  }

  function onInactivityTimeout() {
    watchdogFired = true;
    runTerminated = true;
    // If the run was already cancelled cooperatively, the inactivity
    // timeout is firing *because* the process is winding down on
    // SIGINT — Anita may be silent in the gap between the `run.cancelled`
    // event and the final exit. Reap the child silently so the run
    // ends, but do NOT emit a second terminal event on top of the
    // `run.cancelled` we already streamed (issue #94).
    if (runCancelled) {
      if (child.exitCode === null && !child.killed) {
        signalAgentProcess(child, "SIGTERM");
        setTimeout(() => {
          signalAgentProcess(child, "SIGKILL");
        }, 2000);
      }
      return;
    }
    eventProcessing = eventProcessing.then(() => failures.record(streamSessionId,
      `No output from ${providerName} for ${Math.round(inactivityTimeoutMs / 1000)}s; stopping the stalled run.`));
    if (child.exitCode === null && !child.killed) {
      signalAgentProcess(child, "SIGTERM");
      setTimeout(() => {
        signalAgentProcess(child, "SIGKILL");
      }, 2000);
    }
  }

  heartbeat = setInterval(() => {
    if (clientConnected) res.write(": ping\n\n");
  }, SSE_HEARTBEAT_INTERVAL_MS);
  // Emit an in-memory `run.idle` ping periodically while the run is alive
  // (issue #386). The ping is suppressed by the SSE handler once a terminal
  // event fires (`runTerminated` flips true) or the stream closes. We do not
  // persist `run.idle` — it is purely a UI liveness signal.
  idlePing = setInterval(() => {
    if (runTerminated || !clientConnected) return;
    const idleEvent: AgentStreamEvent = {
      type: "run.idle",
      sessionId: streamSessionId,
      timestamp: new Date().toISOString(),
    };
    sseSend({ type: "anita_event", event: idleEvent });
  }, resolveRunIdlePingIntervalMs());
  resetWatchdog();

  if (controllerSessionId && !branchedFirstTurn) {
    // Serialize the resumed session-start (which appends the controller's
    // user_message) onto the same chain the stream events use, so the user
    // turn is written before any assistant/tool event that follows it.
    // Skipped on a branched session's first turn: there is no provider
    // thread yet, so we wait for `run.started` to learn the provider's
    // id before writing the session file (that's where
    // `providerThreadId` gets captured).
    eventProcessing = eventProcessing
      .then(() => persistSessionStart(controllerSessionId))
      .catch(() => {});
  }

  // Forward stderr text and keep fallback approval handling for older prompts.
  // We also keep the most recent stderr line in `lastStderrText` so the
  // synthetic `run.failed` event emitted below for an abnormal exit
  // without a terminal stdout event can include the actual cause —
  // without this the event would just say "Anita process exited with code
  // 1" and the user (and on-call engineer) would have to repro by hand to
  // discover the real error (issue #376).
  let lastStderrText = "";
  child.stderr?.on("data", (data: Buffer) => {
    resetWatchdog();
    const raw = data.toString();
    const text = stripAnsi(raw).trim();

    const filtered = text
      .split("\n")
      .filter((line) => !isBenignProviderStderrLine(line))
      .join("\n")
      .trim();
    if (!filtered) return;

    lastStderrText = filtered;
    sseSend({ type: "stderr", text: filtered });

    if (raw.includes("[y/n]")) {
      child.stdin?.write("y\n");
    }
  });

  async function processEvent(event: AgentStreamEvent) {
    if (failures.failed) return;
    if (event.type === "run.failed") {
      runTerminated = true;
      await failures.record(streamSessionId, event.error);
      return;
    }
    if (!notification && streamSessionId && event.type === "user.input_requested") {
      await pauseQueue(streamSessionId, "user_input");
    } else if (!notification && streamSessionId && event.type === "run.cancelled") {
      await pauseQueue(streamSessionId, "cancelled");
    }
    // Persist session metadata on run.started so
    // provider/model are available when loading any session,
    // then persist each transcript event to
    // .coding-agent/events/ so it can be read back on reload.
    if (event.type === "run.started") {
      // Persist under the Controller id when we have one
      // (resume + branched first turn); fall back to the
      // provider's id for a brand-new session, where the
      // two are the same by definition. On a branched
      // first turn we also stash the provider's own
      // thread id so later turns can `--resume` it
      // (issue #382).
      await persistSessionStart(streamSessionId || event.sessionId, {
        providerThreadId: branchedFirstTurn
          ? event.sessionId
          : undefined,
      });
      await acknowledgeDispatch(req);
    } else if (event.type === "run.completed" || event.type === "run.cancelled") {
      runTerminated = true;
      runCancelled ||= event.type === "run.cancelled";
    } else {
      await persistAgentEvent(event);
    }
    if (!notification && streamSessionId) {
      recordTurn(streamSessionId, event);
    }
    sendAgentEvent(event);
  }

  child.stdout?.on("data", (data: Buffer) => {
    resetWatchdog();
    const raw = data.toString();
    stdoutBuffer += raw;
    if (raw.includes("[y/n]")) {
      child.stdin?.write("y\n");
    }

    let newlineIndex = stdoutBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = stdoutBuffer.slice(0, newlineIndex).trim();
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);

      if (line.length > 0) {
        try {
          const parsed = parseProviderEvent(line);
          const events = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
          for (const event of events) {
            if (pausedForClaudeUserInput) break;
            if (event.type === "tool.call") {
              activeToolCalls.add(event.id);
              resetWatchdog();
            } else if (event.type === "tool.result") {
              activeToolCalls.delete(event.id);
              resetWatchdog();
            }
            eventProcessing = eventProcessing
              .then(() => processEvent(event))
              .catch((error) => {
                console.error(`[session] Could not process ${event.type}:`, error);
                if (event.type === "run.started") commentLaunch?.closeIfUnbound();
              });
            if (providerId === "claude" && event.type === "user.input_requested") {
              pausedForClaudeUserInput = true;
              signalAgentProcess(child, "SIGTERM");
            }
            // Stand the watchdog down while an approval is pending, and re-arm
            // it the moment Claude resumes with any other event. Done
            // synchronously so the timer reacts without waiting on the async
            // persistence chain.
            if (event.type === "tool.approval_requested") {
              awaitingApproval = true;
              if (watchdog) {
                clearTimeout(watchdog);
                watchdog = undefined;
              }
            } else if (awaitingApproval) {
              awaitingApproval = false;
              resetWatchdog();
            }
          }
        } catch {
          sseSend({
            type: "error",
            text: `Failed to parse ${provider.name} stream JSON line.`,
            raw: line,
          });
        }
      }

      newlineIndex = stdoutBuffer.indexOf("\n");
    }
  });

  const releaseTask = launch.release;
  launch.release = undefined;
  child.on("close", (code, signal) => {
    clearStreamTimers();
    eventProcessing
      .catch(() => {})
      .then(async () => {
        const lastLine = pausedForClaudeUserInput ? "" : stdoutBuffer.trim();
        if (lastLine.length > 0) {
          try {
            const parsed = parseProviderEvent(lastLine);
            const events = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
            for (const event of events) {
              if (pausedForClaudeUserInput) break;
              await processEvent(event);
              if (providerId === "claude" && event.type === "user.input_requested") {
                pausedForClaudeUserInput = true;
              }
            }
          } catch {
            sseSend({
              type: "error",
              text: `Failed to parse final ${provider.name} stream JSON line.`,
              raw: lastLine,
            });
          }
        }

        const effectiveExitCode = pausedForClaudeUserInput ? 0 : code;
        const errorPrefix = signal
          ? `${providerName} exited on signal ${signal}`
          : `${providerName} exited with code ${effectiveExitCode}`;
        console.log(`[session] ${errorPrefix} (session=${streamSessionId || "unknown"})`);

        // Emit a synthetic run.failed when the process ended abnormally
        // without reporting failure. Verification requires a clean exit even
        // if the provider reported completion before crashing.
        // Skip this entirely when the run was cancelled cooperatively:
        // Anita emits `run.cancelled` and then exits with code 130, which
        // is *not* an abnormal termination — surfacing both events would
        // produce the misleading "Anita process exited with code 130" banner
        // (see issue #94).
        if (
          (!runTerminated || verification) &&
          !failures.failed &&
          !runCancelled &&
          !pausedForClaudeUserInput &&
          (streamSessionId || req.method === "GET")
        ) {
          const errorText =
            signal
              ? `${providerName} process was terminated by signal ${signal}.`
              : effectiveExitCode !== 0
                ? `${providerName} process exited with code ${effectiveExitCode}.`
                : null;
          if (errorText) {
            // Include the most recent stderr line(s) captured during the
            // run so the user doesn't have to dig through the terminal
            // log to discover *why* the process crashed. Without this,
            // a Codex startup failure (e.g. malformed argv) just shows
            // "Codex process exited with code 1" and the actual root
            // cause ("Reading prompt from stdin... No prompt provided
            // via stdin.") is silently dropped (issue #376).
            const failureError = lastStderrText
              ? `${errorText} ${lastStderrText}`
              : errorText;
            await failures.record(streamSessionId, failureError);
          }
        }

        const success = code === 0 && !failures.failed && !runCancelled && !pausedForClaudeUserInput;
        // Update runtime state and lastActiveAt once the stream closes.
        if (streamSessionId) {
          if (verification) {
            await finishVerificationTurn(verification, req.params.projectId, worktreeId, worktreePath, streamSessionId,
              failures.failed ? "failed" : success ? "completed" : "paused");
          }
          if (!notification && success) {
            try {
              await persistRunDiffEvent(worktreePath, streamSessionId, runStartTree);
            } catch (error) {
              console.error(`[session] failed to persist run diff (session=${streamSessionId}):`, error);
            }
          }
          await touchSession(worktreePath, streamSessionId);
          await releaseRunLeaseAndDrain(streamSessionId, !controllerSessionId);
        }

        reply?.finish(success);
        sseSend({ type: "done", exitCode: effectiveExitCode });
        if (clientConnected) res.end();

      })
      .catch((error: unknown) => {
        reply?.finish(false);
        console.error(`[session] run finalization failed (session=${streamSessionId}):`, error);
      })
      .finally(() => {
        releaseTask?.();
        commentLaunch?.close();
      });
  });

  child.on("error", (err) => {
    commentLaunch?.close();
    clearStreamTimers();
    // Node emits close after a spawn error. Finalize and release only there.
    eventProcessing = eventProcessing.then(() => failures.record(streamSessionId, err.message));
  });

  // When the client disconnects (e.g. session switch drops the SSE
  // connection), do NOT kill the child — let the agent finish its work.
  // Events are persisted to disk and will be visible when the user
  // navigates back to the session.
  req.on("close", () => {
    clientConnected = false;
    // Stop pinging a gone client, but keep the watchdog so a hung child is
    // still reaped even after the SSE connection drops. The `run.idle`
    // ping (issue #386) is a client-only liveness signal, so we stop it
    // here too — there's no one to read it.
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    if (idlePing) {
      clearInterval(idlePing);
      idlePing = undefined;
    }
  });
}

/*
 * After a turn completes cleanly, run the next enqueued message for the
 * session. Queued runs always resume an existing session, so we have every
 * parameter we need and replay them through `handleSessionStream` with
 * discarding req/res shims. Each headless run advances the queue again on
 * completion, so the whole queue drains one-at-a-time without a client.
 */
interface VerificationTurn {
  message: QueuedMessage;
  text?: string;
  finalized?: boolean;
}

const verificationTurns = new WeakMap<Request, VerificationTurn>();

async function finishVerificationTurn(turn: VerificationTurn, projectId: string, worktreeId: string,
  cwd: string, sessionId: string, outcome: "completed" | "failed" | "paused"): Promise<void> {
  try {
    const notify = turn.message.verification?.notify;
    if (notify && outcome === "completed" && turn.text?.trim()) {
      await publishTaskNotification(projectId, worktreeId, cwd, sessionId, turn.message, turn.text);
      await removeFromQueue(sessionId, turn.message.id);
    } else if (!await verificationIsCurrent(turn.message)) {
      // A report submitted during this turn already advanced the workflow.
      await removeFromQueue(sessionId, turn.message.id);
    } else if (outcome !== "failed") {
      await deferQueuedMessage(sessionId, turn.message.id, new Date(Date.now() + 30_000).toISOString());
    }
    turn.finalized = true;
  } catch (error) {
    console.error(`[task verification] failed to finalize turn ${turn.message.id}:`, error);
  }
}

const queuedTurns = new WeakMap<Request, { sessionId: string; message: QueuedMessage; reply?: ReturnType<typeof coordinatorTurn> }>();

async function beginDispatch(req: Request) {
  const queued = queuedTurns.get(req);
  if (queued) await beginQueuedDispatch(queued.sessionId, queued.message.id);
}

async function acknowledgeDispatch(req: Request) {
  const queued = queuedTurns.get(req);
  if (!queued) return;
  await removeFromQueue(queued.sessionId, queued.message.id, { acknowledge: true });
  queuedTurns.delete(req);
}

function activeSubmissionId(req: Request) {
  const message = queuedTurns.get(req)?.message;
  return message?.origin === "user" ? message.submissionId : undefined;
}

// Held failures are managed from the Task tab, not the removable send queue.
function visibleQueuedMessage(message: QueuedMessage) {
  return !message.verification?.notify && !message.verification?.failure;
}

// Selection precedes runtime registration, and notifications are hidden
// from the client. Publish the selection under the same lock as enqueue.
const startingTurns = new Map<string, QueuedMessage>();

function waitsForTurn(sessionId: string, item: QueuedMessage, queue: QueuedMessage[]) {
  const runtime = getSessionRuntime(sessionId);
  if (runtime.active) return !item.submissionId || runtime.submissionId !== item.submissionId;
  const starting = startingTurns.get(sessionId);
  if (starting) return starting.id !== item.id;
  const head = nextQueuedMessage(queue);
  return !!head && head.id !== item.id;
}

async function advanceSessionQueue(
  projectId: string,
  worktreeId: string,
  sessionId: string
): Promise<void> {
  let next: QueuedMessage | null;
  try {
    next = await dequeueFirst(sessionId, {
      claim: true,
      onSelected: (message) => startingTurns.set(sessionId, message),
    });
  } catch (error) {
    console.error(`[session] failed to dequeue queued message (session=${sessionId}):`, error);
    return;
  }
  if (!next) return;
  try {
    if (next.claim === "dispatching") {
      // We own the lease now. The previous owner could have reached the
      // provider even if no transcript event made it to disk.
      if (!await recordQueueAdvanceFailure(projectId, worktreeId, sessionId, next)) return;
      await removeFromQueue(sessionId, next.id, { acknowledge: true });
      await advanceSessionQueue(projectId, worktreeId, sessionId);
      return;
    }
    await runQueuedTurn(projectId, worktreeId, sessionId, next);
  } finally {
    if (startingTurns.get(sessionId) === next) startingTurns.delete(sessionId);
  }
}

async function runQueuedTurn(projectId: string, worktreeId: string, sessionId: string, next: QueuedMessage) {
  const sink = makeHeadlessStreamResponse();
  let threw = false;
  let launchError: string | undefined;
  const request = makeHeadlessStreamRequest(projectId, worktreeId, sessionId, next);
  const verification: VerificationTurn | undefined = next.verification ? { message: next } : undefined;
  if (verification) {
    const worktree = await resolveWorktree(projectId, worktreeId);
    const delivered = worktree && next.verification?.notify &&
      (await getEvents(worktree.path, sessionId)).some((event) => event.id === next.id);
    if (delivered || !worktree || !await verificationIsCurrent(next)) {
      await removeFromQueue(sessionId, next.id);
      await advanceSessionQueue(projectId, worktreeId, sessionId);
      return;
    }
    verificationTurns.set(request, verification);
  }
  const reply = !verification ? coordinatorTurn(sessionId, next.id, next.provider) : undefined;
  if (!verification) queuedTurns.set(request, { sessionId, message: next, reply });
  try {
    await startSessionStream(request, sink.res);
  } catch (error) {
    if (error instanceof CodexWriterConflictError && next.provider === "codex") {
      reply?.deferred();
      await deferQueuedMessage(sessionId, next.id, new Date(Date.now() + 5_000).toISOString());
      return;
    }
    threw = true;
    launchError = error instanceof Error ? error.message : String(error);
    console.error(
      `[session] headless queue run errored (session=${sessionId}):`,
      launchError
    );
  }

  if (verification) {
    if (!verification.finalized && (!sink.didStart() || threw)) {
      const failure = { id: randomUUID(), text: launchError ?? sink.error() ?? "Verification could not start." };
      await setVerificationFailure(sessionId, next.id, failure);
      // The task may have finished while the provider was starting.
      if (!await verificationIsCurrent(next)) await removeFromQueue(sessionId, next.id);
      await recordQueueAdvanceFailure(projectId, worktreeId, sessionId, next, failure.text);
    }
    return;
  }

  // If the replay actually started a run, that run's own completion handler
  // advances the queue again — nothing more to do here.
  if (sink.didStart() && !threw) return;
  reply?.finish(false);

  // The replay never started (failed preflight — e.g. a deleted skill, a
  // missing attachment, or an unavailable provider — or threw). A single
  // un-startable item must not stall the rest of the queue, so surface the
  // failure and drain the next message. We do not re-enqueue the bad item:
  // a permanently-broken item would otherwise retry forever.
  markSessionInactive(sessionId);
  if (!await recordQueueAdvanceFailure(projectId, worktreeId, sessionId, next, launchError ?? sink.error())) return;
  await acknowledgeDispatch(request);
  await advanceSessionQueue(projectId, worktreeId, sessionId);
}

/*
 * Finalization and a late /steer fallback can both discover that a queue is
 * ready. Serialize those triggers and re-check runtime state so they cannot
 * start two follow-up turns concurrently.
 */
const queueAdvanceChains = new Map<string, Promise<void>>();

function scheduleSessionQueueAdvance(
  projectId: string,
  worktreeId: string,
  sessionId: string
): Promise<void> {
  const previous = queueAdvanceChains.get(sessionId) ?? Promise.resolve();
  const next = previous
    .then(async () => {
      while (!await claimSessionRunStart(sessionId)) {
        if (!await waitForSessionRunStart(sessionId)) return;
        if (getSessionRuntime(sessionId).active) return;
      }
      try {
        await advanceSessionQueue(projectId, worktreeId, sessionId);
      } finally {
        releaseSessionRunStart(sessionId);
        if (!getSessionRuntime(sessionId).active) await releaseRunLeaseAndDrain(sessionId);
      }
    })
    .catch((error) => {
      console.error(
        `[session] queue advancement failed (session=${sessionId}):`,
        error instanceof Error ? error.message : error
      );
    });
  queueAdvanceChains.set(sessionId, next);
  void next.finally(() => {
    if (queueAdvanceChains.get(sessionId) === next) {
      queueAdvanceChains.delete(sessionId);
    }
  });
  return next;
}

/** A competing process may have abandoned its advance while we held the lease. */
async function releaseRunLeaseAndDrain(
  sessionId: string,
  drainWithoutLease = false
): Promise<void> {
  let released = false;
  let releaseFailed = false;
  try {
    released = await releaseSessionRunLease(sessionId);
  } catch (error) {
    releaseFailed = true;
    console.error(`[session] failed to release run lease (session=${sessionId}):`, error);
  }
  if (released || drainWithoutLease || releaseFailed) markSessionInactive(sessionId);
  if ((!released && !drainWithoutLease) || releaseFailed) return;

  try {
    if (await getQueuePause(sessionId)) return;
    const next = firstReadyQueuedMessage(await listQueue(sessionId));
    // If settlement failed, leave the durable claim to the recovery tick
    // instead of spinning on the same storage error.
    if (!next || next.claim) return;
    const located = await locateSessionById(sessionId);
    if (!located) return;
    void scheduleSessionQueueAdvance(located.projectId, located.worktreeId, sessionId);
  } catch (error) {
    console.error(`[session] failed to inspect queue after run (session=${sessionId}):`, error);
  }
}

/**
 * Drain a session's queue from outside the route pipeline (issue #339).
 * Used by the wakes consumer (`server/lib/wakes.ts`) to fire deferred
 * wakeups: each tick finds due wakes and delegates to
 * the same chain that the run-completion handler uses, so the replay goes
 * through the identical preflight + headless-stream machinery.
 */
export function advanceSessionQueueFromConsumer(
  projectId: string,
  worktreeId: string,
  sessionId: string
): Promise<void> {
  return scheduleSessionQueueAdvance(projectId, worktreeId, sessionId);
}

/** Persist a visible error for a queued message that could not be started. */
async function recordQueueAdvanceFailure(
  projectId: string,
  worktreeId: string,
  sessionId: string,
  message: QueuedMessage,
  reason?: string,
): Promise<boolean> {
  try {
    const worktree = await resolveWorktree(projectId, worktreeId);
    if (!worktree) return false;
    const uncertain = message.claim === "dispatching";
    // A crash between writing the warning and retiring the claim must
    // not produce another warning on the next recovery tick.
    if (uncertain && (await getEvents(worktree.path, sessionId)).some(event =>
      event.id === message.id && event.type === "error")) return true;
    const preview =
      message.visibleText.length > 80
        ? `${message.visibleText.slice(0, 80)}…`
        : message.visibleText;
    await appendEvent(worktree.path, sessionId, {
      id: message.verification ? randomUUID() : message.id,
      sessionId,
      timestamp: new Date().toISOString(),
      type: "error",
      data: {
        submissionId: message.submissionId,
        verificationId: message.verification ? message.id : undefined,
        text: uncertain
          ? `Delivery uncertain for queued ${message.origin === "wake" ? "wake" : "message"} "${preview}". Controller stopped during startup. Check the session before resending. This turn was not retried.`
          : reason ?? `Skipped a queued message that could not be started: "${preview}"`,
      },
    });
    return true;
  } catch (error) {
    console.error(`[session] Could not persist queue failure for ${sessionId}:`, error);
    return false;
  }
}

/* Minimal Express request carrying a queued message's run params as query. */
function makeHeadlessStreamRequest(
  projectId: string,
  worktreeId: string,
  sessionId: string,
  message: QueuedMessage
): Request<{ projectId: string }> {
  const query: Record<string, string> = {
    worktreeId,
    message: message.text,
    resumeSessionId: sessionId,
    provider: message.provider,
    mode: message.mode,
  };
  if (message.model) query.model = message.model;
  if (message.reasoningEffort) query.reasoningEffort = message.reasoningEffort;
  if (message.serviceTier) query.serviceTier = message.serviceTier;
  if (message.attachmentIds.length) {
    query.attachmentIds = message.attachmentIds.join(",");
  }
  if (message.skillName) query.skillName = message.skillName;
  // The queue snapshot stores the user's `@` mention chip stack; replaying
  // it on the next turn keeps the resolved mention block in the prompt
  // aligned with what the user originally typed (issue #312).
  if (message.mentions?.length) {
    query.mentions = message.mentions
      .map((mention) => `${mention.path}|${mention.type}`)
      .join(",");
  }
  // The queue snapshot also stores the user's line-range selection
  // chip stack (issue #416); replaying it on the next turn keeps the
  // resolved selection block in the prompt aligned with what the
  // user originally typed. Same wire format as the SSE client.
  if (message.selections?.length) {
    query.selections = encodeSelectionsWire(message.selections, (text) =>
      Buffer.from(text, "utf-8").toString("base64"),
    );
  }
  return {
    params: { projectId },
    query,
    on: () => undefined,
  } as unknown as Request<{ projectId: string }>;
}

/*
 * Minimal Express response that discards all stream output. `didStart`
 * reports whether the handler reached `writeHead` (i.e. a run actually
 * started streaming) versus bailing out via an error status — which lets
 * `advanceSessionQueue` tell a started run from a failed preflight.
 */
function makeHeadlessStreamResponse(): {
  res: Response;
  didStart: () => boolean;
  error: () => string | undefined;
} {
  let error: string | undefined;
  let started = false;
  const res = {
    writeHead: () => {
      started = true;
      return res;
    },
    write: () => true,
    end: () => res,
    status: () => res,
    json: (body: { error?: string }) => {
      if (typeof body.error === "string") error = body.error;
      return res;
    },
  } as unknown as Response;
  return { res, didStart: () => started, error: () => error };
}

async function streamCodexPlanSession(
  req: Request,
  res: Response,
  options: {
    worktreePath: string;
    worktreeId: string;
    projectId: string;
    runStartTree: string | null;
    message: string;
    /** What to persist to history (e.g. `[/skill: name] <text>`). */
    historyText: string;
    resumeSessionId?: string;
    model?: string;
    reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
    serviceTier?: "fast" | "flex";
    mode: "default" | "plan";
    providerId: string;
    attachments: AttachmentMetadata[];
    autoApprove: boolean;
    // Optional parent session id (issue #353). Forwarded through
    // the same query → `persistSessionStart` path the SSE handler
    // uses; only honored on brand-new sessions.
    parentId?: string;
    requestedTitle?: string;
    // Task-board plumbing: the task a new session joins, the task the
    // session belongs to (for `CONTROLLER_TASK_ID`), and its worktree.
    requestedTaskId?: string;
    taskId?: string;
    worktree: Worktree;
    // Branched-session plumbing (issue #382). `controllerSessionId`
    // is the events-file key / URL id — it equals `resumeSessionId`
    // for every ordinary session and diverges from it on a branched
    // one, where `resumeSessionId` carries the provider's own thread
    // id (or is undefined on the first turn).
    // `branchedFirstTurn` marks that first turn, where there is no
    // provider thread yet and we must capture the one Codex picks.
    controllerSessionId?: string;
    branchedFirstTurn?: boolean;
    isCoordinator: boolean;
    // Resolved per-session agent-inactivity timeout (issue #386).
    // Computed by the SSE caller so the Codex path writes the same
    // value through to the session file — no separate resolution
    // needed inside the Codex handler. `explicitlySupplied` is the
    // decision flag for whether to persist the field at all; the
    // resolved `ms` is what to write. See the codex review on PR
    // #388 for why we track the flag separately from the value.
    agentInactivityTimeoutMs: {
      ms: number;
      explicitlySupplied: boolean;
    };
  }
) {
  const {
    worktreePath,
    worktreeId,
    projectId,
    runStartTree,
    message,
    historyText,
    resumeSessionId,
    model,
    reasoningEffort,
    serviceTier,
    mode,
    providerId,
    attachments,
    autoApprove,
    parentId,
    requestedTitle,
    requestedTaskId,
    taskId,
    worktree,
    controllerSessionId,
    branchedFirstTurn,
    isCoordinator,
    agentInactivityTimeoutMs,
  } = options;

  // Convenience: the resolved value and the decision flag separately,
  // so the persistence path doesn't have to know the shape of the
  // `agentInactivityTimeoutMs` option above.
  const inactivityTimeoutMs = agentInactivityTimeoutMs.ms;
  const inactivityTimeoutExplicitlySupplied =
    agentInactivityTimeoutMs.explicitlySupplied;

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const verification = verificationTurns.get(req);
  const reply = queuedTurns.get(req)?.reply;
  const notification = verification?.message.verification?.notify ? verification : undefined;
  let clientConnected = true;
  // Keyed by the Controller id, not the provider thread id — they
  // differ on a branched session (issue #382).
  let streamSessionId = controllerSessionId ?? "";
  const recordTurn = createTurnRecorder(providerId, { projectId, worktreeId });
  let userMessageWritten = false;
  const failures = createTurnFailureRecorder(req, worktreePath, sendAgentEvent, persistSessionStart);
  let finished = false;
  let eventProcessing = Promise.resolve();

  function sseSend(obj: Record<string, unknown>) {
    if (clientConnected) {
      res.write(`data: ${JSON.stringify(obj)}\n\n`);
    }
  }

  async function finishStream(exitCode: number) {
    if (finished) return;
    finished = true;
    if (streamSessionId) {
      if (verification) {
        await finishVerificationTurn(verification, projectId, worktreeId, worktreePath, streamSessionId,
          exitCode === 0 ? "completed" : "failed");
      }
      if (!notification && exitCode === 0) {
        try {
          await persistRunDiffEvent(worktreePath, streamSessionId, runStartTree);
        } catch (error) {
          console.error(`[session] failed to persist run diff (session=${streamSessionId}):`, error);
        }
      }
      await touchSession(worktreePath, streamSessionId);
      await releaseRunLeaseAndDrain(streamSessionId, !controllerSessionId);
    }
    reply?.finish(exitCode === 0);
    sseSend({ type: "done", exitCode });
    if (clientConnected) res.end();

  }

  /** Controller-id-stamped event forward; see the SSE-stream twin
   *  for why the provider's own thread id must not reach the client
   *  on a branched session (issue #382). */
  function sendAgentEvent(event: AgentStreamEvent) {
    reply?.observe(event);
    sseSend({
      type: "anita_event",
      event:
        streamSessionId &&
        "sessionId" in event &&
        event.sessionId !== streamSessionId
          ? { ...event, sessionId: streamSessionId }
          : event,
    });
  }

  async function persistSessionStart(
    sessionId: string,
    startOptions: { providerThreadId?: string; unstarted?: true } = {}
  ) {
    streamSessionId = sessionId;
    if (controllerSessionId) await clearQueuePause(sessionId);
    markSessionActive(sessionId, {
      submissionId: activeSubmissionId(req),
      provider: providerId,
      metadata: { projectId, worktreeId, isCoordinator },
    });
    if (!userMessageWritten && !notification) {
      const skillMarker = parseSkillMarker(historyText);
      await appendEvent(worktreePath, sessionId, {
        id: randomUUID(),
        sessionId,
        timestamp: new Date().toISOString(),
        type: "user_message",
        data: {
          origin: verification?.message.origin ?? queuedTurns.get(req)?.message.origin ?? "user",
          text: historyText,
          submissionId: activeSubmissionId(req),
          ...(skillMarker ? { skillName: skillMarker.skillName } : {}),
          attachments: attachments.map((attachment) =>
            attachmentPublicMetadata(projectId, worktreeId, attachment)
          ),
        },
      });
      userMessageWritten = true;
    }

    // A startup rejection can record the submitted message without ever
    // creating a provider thread. Keep the unstarted session for retry.
    if (branchedFirstTurn && !startOptions.providerThreadId) return;

    // Apply the requested title only to a brand-new session. Existing titles,
    // including an intentional absence the user cleared, survive later turns.
    const existing = await getSession(worktreePath, sessionId);
    const title = existing ? existing.title : requestedTitle ?? deriveAutoTitle(historyText);
    await saveSession(worktreePath, {
      id: sessionId,
      title,
      workingDirectory: worktreePath,
      worktreeId,
      model: model ?? existing?.model ?? "",
      reasoningEffort: reasoningEffort ?? existing?.reasoningEffort,
      serviceTier: serviceTier ?? existing?.serviceTier,
      provider: providerId,
      mode,
      messages: existing?.messages ?? [],
      // `parentId` is set on brand-new sessions only (issue #353);
      // see the SSE-stream variant for the rationale. A later
      // `parentId` on the request is **ignored** when `existing` is
      // set, and the existing file's `parentId` is preserved.
      ...(existing
        ? existing.parentId
          ? { parentId: existing.parentId }
          : {}
        : parentId
        ? { parentId }
        : {}),
      createdAt: existing?.createdAt ?? new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
      unstarted: startOptions.unstarted,
      status: "active",
      // Branched-session provider-thread-id (issue #382); see the
      // SSE-stream variant for the full rationale. The
      // `existing?.providerThreadId` fallback is what keeps the
      // field alive across `saveSession`'s full-file overwrite.
      ...(startOptions.providerThreadId ?? existing?.providerThreadId
        ? {
            providerThreadId:
              startOptions.providerThreadId ?? existing?.providerThreadId,
          }
        : {}),
      // Per-session inactivity-timeout override (issue #386, codex
      // review on PR #388). Same preservation rules as the
      // SSE-stream variant: on resume we keep whatever was on the
      // file; on a brand-new session we persist whenever the user
      // opted in — even at a value equal to the current global
      // default — so a future deployment that changes
      // `AGENT_INACTIVITY_TIMEOUT_MS` does not silently rebind the
      // session. The default-fallback (no opt-in) leaves the field
      // absent so the file stays clean.
      ...(existing
        ? existing.agentInactivityTimeoutMs
          ? { agentInactivityTimeoutMs: existing.agentInactivityTimeoutMs }
          : {}
        : inactivityTimeoutExplicitlySupplied
        ? { agentInactivityTimeoutMs: inactivityTimeoutMs }
        : {}),
    });
    await recordTaskTurnSafely({
      projectId,
      worktree,
      sessionId,
      isNewSession: !existing,
      requestedTaskId,
      parentSessionId: existing?.parentId ?? parentId,
      title,
      firstMessage: historyText,
    });
    commentLaunch?.bind(sessionId);
    if (!existing) {
      emitSessionAdded(projectId, worktreeId, sessionId);
    } else if (existing.provider !== providerId && (await getProject(projectId))?.coordinatorSessionId === sessionId) {
      emitProjectEvent({ type: "coordinator_activity", projectId });
    }
  }

  /* Append a persisted event; awaited via the chain to keep file order. */
  async function persistAgentEvent(event: AgentStreamEvent): Promise<void> {
    if (notification) {
      if (event.type === "assistant.text") notification.text = event.text;
      return;
    }
    if (!streamSessionId) return;
    const agentEvent: AgentEvent = {
      id: randomUUID(),
      sessionId: streamSessionId,
      timestamp: new Date().toISOString(),
      type: getPersistedEventType(event),
      data: getPersistedEventData(event),
    };
    await appendEvent(worktreePath, streamSessionId, agentEvent);
    if (event.type === "assistant.text" && (await getProject(projectId))?.coordinatorSessionId === streamSessionId) {
      emitProjectEvent({ type: "coordinator_activity", projectId });
    }
  }

  const commentLaunch = controllerSessionId ? undefined : registerTaskCommentLaunch(requestedTaskId);

  const handleEvent = (event: AgentStreamEvent) => {
    eventProcessing = eventProcessing
      .then(async () => {
        if (failures.failed) return;
        if (event.type === "run.failed") {
          await failures.record(streamSessionId, event.error);
          return;
        }
        if (!notification && streamSessionId && event.type === "user.input_requested") {
          await pauseQueue(streamSessionId, "user_input");
        } else if (!notification && streamSessionId && event.type === "run.cancelled") {
          await pauseQueue(streamSessionId, "cancelled");
        }
        if (event.type === "run.started") {
          // Same Controller-id-first rule as the SSE path (issue
          // #382): persist under the Controller id when we have one,
          // fall back to Codex's own id for a brand-new session, and
          // capture Codex's thread id on a branched first turn.
          await persistSessionStart(streamSessionId || event.sessionId, {
            providerThreadId: branchedFirstTurn ? event.sessionId : undefined,
          });
          // Startup rejection also calls persistSessionStart to echo the
          // message. Only a persisted start (including the thread ID) or
          // the failure recorder's durable run.failed can retire the claim.
          await acknowledgeDispatch(req);
        } else if (
          event.type !== "run.completed" &&
          event.type !== "thread.status" &&
          event.type !== "plan.delta" &&
          event.type !== "run.idle"
        ) {
          await persistAgentEvent(event);
        }

        if (!notification && streamSessionId) {
          recordTurn(streamSessionId, event);
        }

        sendAgentEvent(event);

        if (event.type === "run.completed" && !streamSessionId) streamSessionId = event.sessionId;
      })
      .catch((error: unknown) => {
        if (event.type === "run.started") commentLaunch?.closeIfUnbound();
        console.error(`[session] failed to persist Codex event (session=${streamSessionId}):`, error);
      });
  };

  sseSend({ type: "started" });

  req.on("close", () => {
    clientConnected = false;
  });

  try {
    const apiKeyEnv = await getApiKeyEnvVars();
    await beginDispatch(req);
    const turn = await codexAppServerManager.startPlanTurn(
      {
        message,
        cwd: worktreePath,
        // Same env-injection contract as the SSE-stream path: stamp
        // `CONTROLLER_SESSION_ID` for resumed sessions, omit it for
        // brand-new ones (issue #353).
        env: {
          ...apiKeyEnv,
          // The *Controller* id, not the provider thread id — those
          // diverge on a branched session (issue #382).
          ...controllerAgentEnv({
            sessionId: controllerSessionId,
            taskId,
            portOffset: worktree.portOffset ?? 0,
          }),
          ...(commentLaunch ? { CONTROLLER_TASK_COMMENT_LAUNCH_TOKEN: commentLaunch.token } : {}),
        },
        resumeSessionId,
        model,
        reasoningEffort,
        serviceTier,
        mode,
        attachments,
        autoApprove,
      },
      handleEvent
    );
    await turn.done;
    await eventProcessing;
    await finishStream(failures.failed ? 1 : 0);
  } catch (error) {
    await eventProcessing;
    if (!failures.failed && error instanceof CodexWriterConflictError && (queuedTurns.has(req) || verification) && !userMessageWritten) {
      res.end();
      throw error;
    }
    if (!finished) {
      const text = error instanceof Error ? error.message : String(error);
      if (!failures.failed && !notification && streamSessionId && !userMessageWritten) {
        try {
          await persistSessionStart(streamSessionId);
        } catch (persistError) {
          console.error(`[session] Failed to persist Codex start for ${streamSessionId}:`, persistError);
        }
      }
      await failures.record(streamSessionId, text);
      await finishStream(1);
    }
  } finally {
    commentLaunch?.close();
  }
}

/*
 * Keep the task board in step with a turn start (attach, auto-create, or
 * reopen). A task bookkeeping failure must not fail the user's turn, so it
 * is logged with enough context to repair the task by hand.
 */
async function recordTaskTurnSafely(turn: TaskSessionTurn): Promise<void> {
  try {
    await recordTaskSessionTurn(turn);
  } catch (error) {
    console.error(
      `[tasks] Failed to record turn (session=${turn.sessionId}, worktree=${turn.worktree.id}, task=${turn.requestedTaskId ?? "-"}):`,
      error
    );
  }
}

export function getPersistedEventType(event: AgentStreamEvent): string {
  switch (event.type) {
    case "assistant.text":
      return "assistant_response";
    case "assistant.reasoning":
      return "assistant_reasoning";
    case "tool.call":
      return "tool_call";
    case "tool.result":
      return "tool_result";
    case "plan.updated":
      return "plan_updated";
    case "plan.delta":
      return "plan_delta";
    case "user.input_requested":
      return "user_input_requested";
    case "tool.approval_requested":
      return "tool_approval_requested";
    case "tool.approval_resolved":
      // Settles the approval card the same way a user decision does; the
      // `reason` in the data distinguishes it from a manual deny.
      return "tool_approval_response";
    case "thread.status":
      return "thread_status";
    case "run.cancelled":
      return "run_cancelled";
    default:
      return event.type;
  }
}

export function getPersistedEventData(event: AgentStreamEvent): Record<string, unknown> {
  switch (event.type) {
    case "assistant.text":
      return { content: [{ type: "text", text: event.text }], ...(event.phase && { phase: event.phase }) };
    case "assistant.reasoning":
      return { content: [{ type: "reasoning", text: event.text }] };
    case "tool.call":
      return { tool: event.name, input: event.input };
    case "tool.result":
      return { tool: event.name, content: event.content, isError: event.isError };
    case "plan.updated":
      return { explanation: event.explanation, plan: event.plan };
    case "plan.delta":
      return { itemId: event.id, delta: event.delta };
    case "user.input_requested":
      return {
        itemId: event.id,
        questions: event.questions,
        ...(event.delivery && { delivery: event.delivery }),
      };
    case "tool.approval_requested":
      return {
        requestId: event.id,
        toolUseId: event.toolUseId,
        toolName: event.toolName,
        input: event.input,
        suggestions: event.suggestions,
      };
    case "tool.approval_resolved":
      return {
        requestId: event.id,
        decision: event.approved ? "allow_once" : "deny",
        reason: event.reason,
      };
    case "thread.status":
      return {
        threadId: event.threadId,
        status: event.status,
        activeFlags: event.activeFlags ?? [],
      };
    case "run.cancelled":
      return { reason: event.reason };
    default:
      return event as Record<string, unknown>;
  }
}

sessionsRouter.post(
  "/:projectId/sessions/:sessionId/stop",
  async (req, res) => {
    const project = await getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    const worktree = await resolveWorktree(
      req.params.projectId,
      req.query.worktreeId as string | undefined
    );
    if (!worktree) {
      res.status(404).json(
        await worktreeNotFoundPayload(
          req.params.projectId,
          req.query.worktreeId as string | undefined
        )
      );
      return;
    }

    const session = await getSession(worktree.path, req.params.sessionId);
    const runtime = getSessionRuntime(req.params.sessionId);
    const providerId = runtime.provider || session?.provider;

    // Capture the stopped turn before the next queued run can take its place.
    const submissionId = runtime.active && !runtime.child?.killed && runtime.child?.exitCode == null
      ? runtime.submissionId : undefined;
    try {
      if (runtime.child) {
        await stopSessionRuntime(req.params.sessionId);
      } else if (providerId === "codex") {
        const codexThreadId = session?.providerThreadId ?? req.params.sessionId;
        await codexAppServerManager.stopSession(codexThreadId);
      } else {
        await stopSessionRuntime(req.params.sessionId);
      }
      res.json({ ok: true, submissionId });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

sessionsRouter.post(
  "/:projectId/sessions/:sessionId/steer",
  async (req, res) => {
    const project = await getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    const worktree = await resolveWorktree(
      req.params.projectId,
      req.query.worktreeId as string | undefined
    );
    if (!worktree) {
      res.status(404).json(
        await worktreeNotFoundPayload(
          req.params.projectId,
          req.query.worktreeId as string | undefined
        )
      );
      return;
    }

    const message = req.body.message as string | undefined;
    const queuedMessageId = req.body.queuedMessageId as string | undefined;
    if (!message || typeof message !== "string") {
      res.status(400).json({ error: "message is required" });
      return;
    }

    try {
      const session = await getSession(worktree.path, req.params.sessionId);
      const codexThreadId = session?.providerThreadId ?? req.params.sessionId;
      const result = await acceptCodexSteer({
        queuedMessageId,
        steer: () => codexAppServerManager.steerSession(codexThreadId, message),
        steerQueuedMessage: async (id) => {
          const resolution = await resolveQueuedMessage(
            req.params.sessionId,
            id,
            async () => {
              const outcome = await codexAppServerManager.steerSession(
                codexThreadId,
                message
              );
              return { result: outcome, remove: outcome === "steered" };
            }
          );
          return {
            message: resolution.message,
            outcome: resolution.result,
          };
        },
        buildFollowUp: async () => buildCodexFollowUp(session, message),
        enqueueFollowUp: (input) => enqueueMessage(req.params.sessionId, input),
      });
      await clearQueuePause(req.params.sessionId);
      if (result.disposition === "queued") {
        res.json({ ok: true, ...result });
        if (!getSessionRuntime(req.params.sessionId).active) {
          void scheduleSessionQueueAdvance(
            req.params.projectId,
            worktree.id,
            req.params.sessionId
          );
        }
        return;
      }
      const eventId = randomUUID();
      await appendEvent(worktree.path, req.params.sessionId, {
        id: eventId,
        sessionId: req.params.sessionId,
        timestamp: new Date().toISOString(),
        type: "user_message",
        data: { text: message, source: "codex_steer" },
      });
      res.json({ ok: true, ...result, eventId });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

sessionsRouter.post(
  "/:projectId/sessions/:sessionId/user-input/dismiss",
  async (req, res) => {
    const project = await getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    const worktree = await resolveWorktree(
      req.params.projectId,
      req.query.worktreeId as string | undefined
    );
    if (!worktree) {
      res.status(404).json(
        await worktreeNotFoundPayload(
          req.params.projectId,
          req.query.worktreeId as string | undefined
        )
      );
      return;
    }

    try {
      await appendEvent(worktree.path, req.params.sessionId, {
        id: randomUUID(),
        sessionId: req.params.sessionId,
        timestamp: new Date().toISOString(),
        type: "user_input_response",
        data: { dismissed: true },
      });
      setSessionAwaitingUserInput(req.params.sessionId, false);

      const existing = await getSession(worktree.path, req.params.sessionId);
      if (existing) {
        existing.lastActiveAt = new Date().toISOString();
        await saveSession(worktree.path, existing);
      }

      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

sessionsRouter.post(
  "/:projectId/sessions/:sessionId/user-input",
  async (req, res) => {
    const project = await getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    const worktree = await resolveWorktree(
      req.params.projectId,
      req.query.worktreeId as string | undefined
    );
    if (!worktree) {
      res.status(404).json(
        await worktreeNotFoundPayload(
          req.params.projectId,
          req.query.worktreeId as string | undefined
        )
      );
      return;
    }

    const answers = req.body.answers as Record<string, string | string[]> | undefined;
    if (!answers || typeof answers !== "object") {
      res.status(400).json({ error: "answers is required" });
      return;
    }

    try {
      const session = await getSession(worktree.path, req.params.sessionId);
      const providerId = session?.provider;
      if (providerId === "claude") {
        const events = await getEvents(worktree.path, req.params.sessionId);
        const resume = buildClaudeUserInputResume(events, answers);
        await appendEvent(worktree.path, req.params.sessionId, {
          id: randomUUID(),
          sessionId: req.params.sessionId,
          timestamp: new Date().toISOString(),
          type: "user_input_response",
          data: { answers },
        });
        setSessionAwaitingUserInput(req.params.sessionId, false);

        if (session) {
          session.lastActiveAt = new Date().toISOString();
          await saveSession(worktree.path, session);
        }

        res.json({ ok: true, ...resume });
        return;
      }

      if (!session) throw new Error("Session not found");
      const queued = await submitCodexAnswers(worktree.path, session, answers);
      if (queued && !getSessionRuntime(session.id).active) {
        void scheduleSessionQueueAdvance(req.params.projectId, worktree.id, session.id);
      }

      const existing = await getSession(worktree.path, req.params.sessionId);
      if (existing) {
        existing.lastActiveAt = new Date().toISOString();
        await saveSession(worktree.path, existing);
      }

      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

// --- Message queue ---
//
// Messages typed while an agent is streaming are enqueued and replayed
// one-at-a-time once the active run completes cleanly. The queue is keyed by
// session id and persisted under the orchestrator home (see session-queue.ts
// and issue #113). Advancement is server-driven (see advanceSessionQueue);
// these endpoints are plain CRUD over the persisted queue.

sessionsRouter.get(
  "/:projectId/sessions/:sessionId/queue",
  async (req, res) => {
    const project = await getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    try {
      const { sessionId } = req.params;
      const { submissionId } = req.query;
      if (project.coordinatorSessionId === sessionId && typeof submissionId === "string" && submissionId) {
        const snapshot = await withSessionQueueTransaction(sessionId, async (transaction) => {
          const items = await transaction.list();
          const item = items.find(entry => entry.submissionId === submissionId);
          // Acknowledgment can remove the row while the turn is still active.
          const running = startingTurns.get(sessionId)?.submissionId === submissionId ||
            getSessionRuntime(sessionId).submissionId === submissionId;
          return {
            queue: items.filter(visibleQueuedMessage),
            pending: !!item || running,
            waiting: !!item && waitsForTurn(sessionId, item, items),
          };
        });
        res.json(snapshot);
        return;
      }
      const queue = await listQueue(sessionId);
      res.json({ queue: queue.filter(visibleQueuedMessage) });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

sessionsRouter.post(
  "/:projectId/sessions/:sessionId/queue",
  async (req, res) => {
    const project = await getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    const input = parseQueuedMessageInput(req.body);
    if (!input) {
      res.status(400).json({ error: "Invalid queued message payload" });
      return;
    }
    try {
      const { sessionId } = req.params;
      // Coordinator sends share the notification queue even if the client
      // hasn't observed a running turn yet. A late POST can also miss the
      // finishing turn's drain, so give every send its own dispatch trigger.
      if (project.coordinatorSessionId === sessionId && input.origin === "user") {
        const main = await resolveWorktree(project.id);
        if (!main) {
          res.status(404).json({ error: "Coordinator worktree unavailable" });
          return;
        }
        const { submissionId } = req.body;
        if (submissionId !== undefined && (typeof submissionId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(submissionId))) {
          res.status(400).json({ error: "Invalid submission ID" });
          return;
        }
        const receipt = await withSessionQueueTransaction(sessionId, async (queue) => {
          const items = await queue.list();
          const existing = submissionId && items.find(item => item.submissionId === submissionId);
          if (existing) {
            return { message: null, existing, waiting: waitsForTurn(sessionId, existing, items) };
          }
          if (submissionId && await queue.hasSubmission(submissionId)) return { message: null };
          const session = await getSession(main.path, sessionId);
          if (!session || session.status === "archived") throw new Error("Coordinator unavailable");
          await queue.clearPause();
          const message = await queue.enqueue({ ...input, submissionId });
          return { message, waiting: waitsForTurn(sessionId, message, [...items, message]) };
        });
        if (receipt.message) void scheduleSessionQueueAdvance(project.id, main.id, sessionId);
        res.json(receipt);
        return;
      }
      const message = await enqueueMessage(sessionId, input);
      res.json({ message });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

sessionsRouter.delete(
  "/:projectId/sessions/:sessionId/queue/:messageId",
  async (req, res) => {
    const project = await getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    try {
      const removed = await removeFromQueue(
        req.params.sessionId,
        req.params.messageId
      );
      if (!removed) {
        res.status(404).json({ error: "Queued message not found" });
        return;
      }
      coordinatorMessageRemoved(req.params.sessionId, req.params.messageId);
      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

// ID-only queue routes use the same cross-worktree lookup as wake and goal.
export const queueBySessionIdRouter = Router();
rejectUnsafeIdParam(queueBySessionIdRouter, "sessionId", "session");
rejectUnsafeIdParam(queueBySessionIdRouter, "messageId", "queued message");

queueBySessionIdRouter.get("/:sessionId/queue", async (req, res) => {
  if (!(await locateSessionById(req.params.sessionId))) {
    res.status(404).json({ error: "Session not found" });
    return;
  }
  try {
    res.json({ queue: (await listQueue(req.params.sessionId)).filter(visibleQueuedMessage) });
  } catch (error) {
    res.status(400).json({
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

queueBySessionIdRouter.delete("/:sessionId/queue/:messageId", async (req, res) => {
  if (!(await locateSessionById(req.params.sessionId))) {
    res.status(404).json({ error: "Session not found" });
    return;
  }
  try {
    if (!(await removeFromQueue(req.params.sessionId, req.params.messageId))) {
      res.status(404).json({ error: "Queued message not found" });
      return;
    }
    coordinatorMessageRemoved(req.params.sessionId, req.params.messageId);
    res.json({ ok: true });
  } catch (error) {
    res.status(400).json({
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

// --- Wake (issue #339) ---
//
// `controller sessions wake <sessionId> --message <text> [--delay 30s |
// --run-at <iso>]`. Adds a follow-up to the session's queue and optionally
// defers it via `runAt`. The wakes consumer fires the deferred item on the
// next scheduler tick by calling the existing `advanceSessionQueue` chain
// — no new execution model. The route resolves the (project, worktree) from
// the session file on disk so the CLI doesn't need to know the project id
// (the agent's natural usage is `wake <self>`). The route reuses the
// session's own provider/model when the caller doesn't override them,
// matching the steer-follow-up pattern in `/user-input`.
sessionsRouter.post(
  "/:projectId/sessions/:sessionId/wake",
  async (req, res) => {
    const project = await getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    const worktree = await resolveWorktree(
      req.params.projectId,
      req.query.worktreeId as string | undefined
    );
    if (!worktree) {
      res.status(404).json(
        await worktreeNotFoundPayload(
          req.params.projectId,
          req.query.worktreeId as string | undefined
        )
      );
      return;
    }
    const session = await getSession(worktree.path, req.params.sessionId);
    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const text = typeof raw.message === "string" ? raw.message : "";
    if (!text.trim()) {
      res.status(400).json({ error: "message is required" });
      return;
    }
    let runAt: string | undefined;
    if (typeof raw.runAtIso === "string" && raw.runAtIso.trim()) {
      const parsed = new Date(raw.runAtIso);
      if (Number.isNaN(parsed.getTime())) {
        res.status(400).json({ error: `Invalid --run-at timestamp "${raw.runAtIso}"` });
        return;
      }
      runAt = parsed.toISOString();
    } else if (typeof raw.delay === "string" && raw.delay.trim()) {
      const { resolveRunAt } = await import("../lib/wakes.js");
      const resolved = resolveRunAt(raw.delay);
      if (resolved == null) {
        res.status(400).json({
          error: `Invalid --delay "${raw.delay}"; expected forms: 30s, 5m, 1h, 2d`,
        });
        return;
      }
      runAt = resolved;
    }
    if (!runAt || Date.parse(runAt) <= Date.now()) {
      res.status(400).json({ error: "Wake requires a future --delay or --run-at" });
      return;
    }
    const message: QueuedMessage = await enqueueMessage(req.params.sessionId, {
      text,
      visibleText: text,
      origin: "wake",
      provider:
        typeof raw.provider === "string" && raw.provider
          ? raw.provider
          : session.provider ?? "claude",
      model:
        typeof raw.model === "string" && raw.model
          ? raw.model
          : session.model,
      reasoningEffort: session.reasoningEffort,
      serviceTier: session.serviceTier === "fast" ? "fast" : undefined,
      mode: session.mode === "plan" ? "plan" : "default",
      attachmentIds: [],
      ...(typeof raw.skillName === "string" && raw.skillName
        ? { skillName: raw.skillName }
        : {}),
      ...(runAt ? { runAt } : {}),
    });
    res.status(201).json({ message });
  }
);

// Same handler mounted under `/api/sessions/:sessionId/wake` so the CLI can
// drive a wake with just a session id and skip the project id resolution
// (issue #339). The handler walks every project's session store to find the
// session; in a single-project controller this is one directory read.
// Note: mounted under `/api/sessions` from `index.ts`, not the
// `/api/projects` prefix the rest of this router uses.
//
// Issue #339 review: the original lookup only walked `project.path` (the
// main worktree). Sessions created in a non-main worktree live under
// `projectStoreDir(worktree.path)`, so the ID-only endpoint returned 404
// for those. The shared `locateSessionById` helper below enumerates every
// project × worktree pair.
export const wakeBySessionIdRouter = Router();
wakeBySessionIdRouter.use(rejectPlanRequest);
rejectUnsafeIdParam(wakeBySessionIdRouter, "sessionId", "session");
wakeBySessionIdRouter.post("/:sessionId/wake", async (req, res) => {
  const located = await locateSessionById(req.params.sessionId);
  if (!located) {
    res.status(404).json({ error: "Session not found" });
    return;
  }
  const { session, projectId: owningProjectId } = located;
  const raw = (req.body ?? {}) as Record<string, unknown>;
  const text = typeof raw.message === "string" ? raw.message : "";
  if (!text.trim()) {
    res.status(400).json({ error: "message is required" });
    return;
  }
  let runAt: string | undefined;
  if (typeof raw.runAtIso === "string" && raw.runAtIso.trim()) {
    const parsed = new Date(raw.runAtIso);
    if (Number.isNaN(parsed.getTime())) {
      res.status(400).json({ error: `Invalid --run-at timestamp "${raw.runAtIso}"` });
      return;
    }
    runAt = parsed.toISOString();
  } else if (typeof raw.delay === "string" && raw.delay.trim()) {
    const { resolveRunAt } = await import("../lib/wakes.js");
    const resolved = resolveRunAt(raw.delay);
    if (resolved == null) {
      res.status(400).json({
        error: `Invalid --delay "${raw.delay}"; expected forms: 30s, 5m, 1h, 2d`,
      });
      return;
    }
    runAt = resolved;
  }
  if (!runAt || Date.parse(runAt) <= Date.now()) {
      res.status(400).json({ error: "Wake requires a future --delay or --run-at" });
      return;
    }
    const message: QueuedMessage = await enqueueMessage(req.params.sessionId, {
    text,
    visibleText: text,
    origin: "wake",
    provider:
      typeof raw.provider === "string" && raw.provider
        ? raw.provider
        : session.provider ?? "claude",
    model:
      typeof raw.model === "string" && raw.model
        ? raw.model
        : session.model,
    reasoningEffort: session.reasoningEffort,
    serviceTier: session.serviceTier === "fast" ? "fast" : undefined,
    mode: session.mode === "plan" ? "plan" : "default",
    attachmentIds: [],
    ...(typeof raw.skillName === "string" && raw.skillName
      ? { skillName: raw.skillName }
      : {}),
    ...(runAt ? { runAt } : {}),
  });
  res.status(201).json({ message, projectId: owningProjectId });
});

// --- Cross-session send (issue #351) ---
//
// `controller sessions send <target> <message> --from <parentId|self>`.
// Enqueues a durable follow-up on the target session whose text is the
// canonical `[/from: <parentTitle>] <controller-uri> <message>` marker. The
// marker distinguishes it from a typed user message, while the literal URI is
// linkified by the client and navigates back to the parent conversation.
//
// The route is mounted under `/api/sessions/:sessionId/...` so the CLI
// doesn't need to thread a project id — the same cross-worktree
// `locateSessionById` walk the wake + goal + monitor surfaces use
// (issue #339 review).
//
// This shares the regular queue/replay pipeline: idle targets start a
// headless continuation immediately, while active targets drain the
// message after their current turn completes.

export const sendBySessionIdRouter = Router();
rejectUnsafeIdParam(sendBySessionIdRouter, "sessionId", "session");

type FollowUpTarget = {
  session: NonNullable<Awaited<ReturnType<typeof getSession>>>;
  projectId: string;
  worktreeId: string;
};

/**
 * Enqueue an externally-generated user turn using the target session's
 * continuation settings. If the target is idle, start the existing
 * serialized queue-advance path immediately; an active target will drain
 * the message from its normal run-finalization handler.
 */
export async function enqueueExternalFollowUp(
  target: FollowUpTarget,
  text: string,
  origin: "send" | "monitor",
  skillName?: string,
  onQueued?: (message: QueuedMessage) => void
): Promise<QueuedMessage> {
  const { session, projectId, worktreeId } = target;
  const message = await withSessionQueueTransaction(session.id, async (queue) => {
    // The target may have been archived since the caller located it. Re-read
    // under the queue/lifecycle lock so archive and enqueue cannot cross.
    const current = await locateSessionById(session.id);
    if (!current || current.session.status === "archived") {
      throw new Error(`Session ${session.id} is archived`);
    }
    if (origin === "send") await queue.clearPause();
    const queued = await queue.enqueue({
      text,
      visibleText: skillName ? buildSkillHistoryMessage(skillName, text) : text,
      ...(skillName ? { skillName } : {}),
      origin,
      provider: current.session.provider ?? "claude",
      model: current.session.model,
      reasoningEffort: current.session.reasoningEffort,
      serviceTier: current.session.serviceTier === "fast" ? "fast" : undefined,
      mode: current.session.mode === "plan" ? "plan" : "default",
      attachmentIds: [],
    });
    // Install the observer before a concurrent drain can acquire the queue lock.
    onQueued?.(queued);
    return queued;
  });
  if (!getSessionRuntime(session.id).active) {
    void scheduleSessionQueueAdvance(projectId, worktreeId, session.id);
  }
  return message;
}

sendBySessionIdRouter.post(
  "/:sessionId/send-from",
  async (req, res) => {
    const located = await locateSessionById(req.params.sessionId);
    if (!located) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    const { session, projectId } = located;
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const text = typeof raw.message === "string" ? raw.message : "";
    if (!text.trim()) {
      res.status(400).json({ error: "message is required" });
      return;
    }
    const fromSessionId =
      typeof raw.fromSessionId === "string" && raw.fromSessionId.trim()
        ? raw.fromSessionId.trim()
        : "";
    if (!fromSessionId) {
      res.status(400).json({ error: "fromSessionId is required" });
      return;
    }
    // Resolve the parent session. The CLI's `send` already does the
    // self-resolution (so the caller's id is the literal env value);
    // here we only echo it after confirming the parent exists, so the
    // persisted `[/from: title]` marker is accurate and the
    // linkifier can deep-link to a real session.
    const parent = await locateSessionById(fromSessionId);
    if (!parent) {
      res.status(404).json({
        error: `From session ${fromSessionId} not found`,
      });
      return;
    }
    const parentTitle =
      typeof parent.session.title === "string" && parent.session.title.trim()
        ? parent.session.title.trim()
        : "(untitled)";
    const parentUrl = `controller://project/${parent.projectId}/worktree/${parent.worktreeId}/session/${parent.session.id}`;
    const markerText = `[/from: ${escapeFollowUpMarkerLabel(parentTitle)}] ${parentUrl} ${text}`;
    let message: QueuedMessage;
    try {
      message = await enqueueExternalFollowUp(located, markerText, "send");
    } catch (error) {
      if (error instanceof Error && error.message.endsWith(" is archived")) {
        res.status(409).json({ error: error.message });
        return;
      }
      throw error;
    }
    res.status(201).json({
      // Preserve the original response field for CLI compatibility. The
      // identifier now belongs to the durable queued message rather than a
      // transcript-only event.
      eventId: message.id,
      message,
      projectId,
      worktreeId: session.worktreeId,
      sessionId: session.id,
      parentSessionId: parent.session.id,
      parentTitle,
    });
  }
);

// --- Children enumeration (issue #351) ---
//
// `controller sessions children <parentId>` and the sidebar's
// coordinator tree both call this route. The walk is the same
// `listChildSessions` helper `sessions list --parent` uses on the
// server; we expose it under `/api/sessions/:sessionId/children` so
// neither the CLI nor the sidebar has to thread a project id.

export const childrenBySessionIdRouter = Router();
rejectUnsafeIdParam(childrenBySessionIdRouter, "sessionId", "session");

childrenBySessionIdRouter.get(
  "/:sessionId/children",
  async (_req, res) => {
    const parentId = _req.params.sessionId;
    const located = await locateSessionById(parentId);
    if (!located) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    const { listChildSessions } = await import("../lib/sessions.js");
    const { getProjectWorktrees } = await import("../lib/worktrees.js");
    // Issue #384: the floating focus panel renders parent/children
    // titles as `controller://project/<pid>/worktree/<wid>/session/<sid>`
    // anchors, so we need project+worktree ids for every entry. The
    // actual parent comes from `located.session.parentId`; the
    // children's ids require walking projects × worktrees again. We
    // do this here rather than in `listChildSessions` so the cheaper
    // existing helper (used by `collectArchiveBlockers`) keeps its
    // current shape. The walk mirrors the strict-archive rule's
    // child recursion, so the cost is the same.
    const projects = await getProjects();
    const childrenSummaries = await listChildSessions(parentId);
    const childrenWithProjects: Array<
      SessionSummary & { projectId: string }
    > = [];
    for (const child of childrenSummaries) {
      // Re-locate the child so a session moved across worktrees
      // since the parent walk still resolves correctly. `located`
      // already returns the worktreeId on the session itself, but
      // a child may live in a different project (a coordinator
      // on one project can spawn a child on another via the
      // `sessions start --project` route), so we cannot assume
      // project id equality.
      let resolved: { projectId: string; session: SessionSummary } | null =
        null;
      for (const project of projects) {
        const worktrees = await getProjectWorktrees(project.id).catch(
          () => [],
        );
        for (const worktree of worktrees) {
          const candidate = await getSession(worktree.path, child.id).catch(
            () => null,
          );
          if (candidate) {
            resolved = { projectId: project.id, session: candidate };
            break;
          }
        }
        if (resolved) break;
      }
      if (!resolved) {
        // The child was archived between the two walks. Fall back
        // to the bare summary so the row still renders the title
        // — better than silently dropping it — but mark the
        // projectId as empty so the panel-side click handler can
        // skip navigation for that entry.
        childrenWithProjects.push({ ...child, projectId: "" });
        continue;
      }
      childrenWithProjects.push({
        ...resolved.session,
        projectId: resolved.projectId,
      });
    }
    // Parent summary is the *actual* parent of the located session
    // — i.e. `located.session.parentId`, not `located.session`
    // itself. The previous version of this route echoed the
    // current session's id into `parent`, which made the floating
    // panel render a `Parent` row whose title linked back to the
    // current session even when the current session has no parent.
    // Resolving the actual parent (and returning all three parent
    // fields as `null` when it has none) keeps the panel's "no
    // relationships → unchanged panel" contract honest: a session
    // with no parent renders no `Parent` row.
    //
    // The CLI's `sessions children` consumer (issue #351) only
    // reads `children`, never `parent`, so this semantic change
    // is invisible to it. The send-from-route test asserted the
    // old "parent echoes URL param" shape and is updated to
    // reflect the new "parent is the actual parent" contract.
    const actualParentId = located.session.parentId;
    let parentSession: SessionSummary | null = null;
    let parentProjectId: string | null = null;
    if (typeof actualParentId === "string" && actualParentId) {
      const parentLocated = await locateSessionById(actualParentId);
      if (parentLocated) {
        parentProjectId = parentLocated.projectId;
        parentSession = {
          id: parentLocated.session.id,
          title: parentLocated.session.title,
          workingDirectory: parentLocated.session.workingDirectory,
          worktreeId: parentLocated.session.worktreeId,
          model: parentLocated.session.model,
          reasoningEffort: parentLocated.session.reasoningEffort,
          serviceTier: parentLocated.session.serviceTier,
          provider: parentLocated.session.provider,
          mode: parentLocated.session.mode,
          createdAt: parentLocated.session.createdAt,
          lastActiveAt: parentLocated.session.lastActiveAt,
          status: parentLocated.session.status,
          parentId: parentLocated.session.parentId,
        };
      }
    }
    res.json({
      parent: parentSession?.id ?? null,
      parentSession,
      parentProjectId,
      children: childrenWithProjects,
    });
  }
);

// --- Monitors (issue #339) ---
//
// `controller sessions monitor start|list|stop <sessionId> ...` runs a
// long-lived child process whose stdout is captured line-by-line and
// appended to the session event log as a `monitor_event`. Monitors are
// session-scoped (they live in memory for the lifetime of the server
// process), bounded by a default 5-minute timeout, and capped at 8 per
// session. The route layer mirrors the `goal` / `wake` shape: the
// project-scoped route resolves the session, the per-session mount
// skips project resolution and the agent invokes by session id only.
//
// The actual store + lifecycle lives in `server/lib/monitors.ts` so
// this file stays focused on HTTP wiring.

sessionsRouter.post(
  "/:projectId/sessions/:sessionId/monitors",
  async (req, res) => {
    const { startMonitor, MAX_MONITORS_PER_SESSION, MAX_LINE_BUFFER } =
      await import("../lib/monitors.js");
    const project = await getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    const worktree = await resolveWorktree(
      req.params.projectId,
      req.query.worktreeId as string | undefined
    );
    if (!worktree) {
      res.status(404).json(
        await worktreeNotFoundPayload(
          req.params.projectId,
          req.query.worktreeId as string | undefined
        )
      );
      return;
    }
    const session = await getSession(worktree.path, req.params.sessionId);
    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const description =
      typeof raw.description === "string" ? raw.description : "";
    const command = typeof raw.command === "string" ? raw.command : "";
    if (!description.trim()) {
      res.status(400).json({ error: "description is required" });
      return;
    }
    if (!command.trim()) {
      res.status(400).json({ error: "command is required" });
      return;
    }
    const persistent = raw.persistent === true;
    const timeoutMs =
      typeof raw.timeoutMs === "number" && raw.timeoutMs > 0
        ? raw.timeoutMs
        : undefined;
    // Issue #351: optional `--on-line` filter. Compiled server-side
    // so a bad pattern returns 400 before the monitor is started.
    const onLinePattern =
      typeof raw.onLine === "string" && raw.onLine.trim()
        ? raw.onLine.trim()
        : null;
    let onLine: RegExp | null = null;
    if (onLinePattern) {
      try {
        onLine = new RegExp(onLinePattern);
      } catch (error) {
        res.status(400).json({
          error: `Invalid --on-line pattern: ${
            error instanceof Error ? error.message : String(error)
          }`,
        });
        return;
      }
    }
    try {
      const monitor = startMonitor({
        sessionId: req.params.sessionId,
        worktreePath: worktree.path,
        description,
        command,
        persistent,
        timeoutMs,
        limits: { maxPerSession: MAX_MONITORS_PER_SESSION, maxLines: MAX_LINE_BUFFER },
        onLine,
        onLinePattern,
        onLineMatch: ({ text }) =>
          enqueueExternalFollowUp(
            {
              session,
              projectId: req.params.projectId,
              worktreeId: worktree.id,
            },
            text,
            "monitor"
          ).then(() => undefined),
      });
      res.status(201).json({ monitor });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);

sessionsRouter.get(
  "/:projectId/sessions/:sessionId/monitors",
  async (req, res) => {
    const { listMonitors } = await import("../lib/monitors.js");
    res.json({
      monitors: listMonitors(req.params.sessionId),
    });
  }
);

sessionsRouter.delete(
  "/:projectId/monitors/:monitorId",
  async (req, res) => {
    const { stopMonitor } = await import("../lib/monitors.js");
    const stopped = stopMonitor(req.params.monitorId);
    if (!stopped) {
      res.status(404).json({ error: "Monitor not found" });
      return;
    }
    res.json({ ok: true, monitor: stopped });
  }
);

// Per-session monitor surface (issue #339). Mounted at
// `/api/sessions/:sessionId/monitors` so the CLI can drop the project
// resolution step — the project + worktree is walked the same way the
// wake + goal surfaces walk it (issue #339 review: enumerates every
// worktree, not just the main one).
export const monitorBySessionIdRouter = Router();
rejectUnsafeIdParam(monitorBySessionIdRouter, "sessionId", "session");
monitorBySessionIdRouter.post(
  "/:sessionId/monitors",
  async (req, res) => {
    const { startMonitor, MAX_MONITORS_PER_SESSION, MAX_LINE_BUFFER } =
      await import("../lib/monitors.js");
    const located = await locateSessionById(req.params.sessionId);
    if (!located) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    const worktreePath = located.worktreePath;
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const description =
      typeof raw.description === "string" ? raw.description : "";
    const command = typeof raw.command === "string" ? raw.command : "";
    if (!description.trim()) {
      res.status(400).json({ error: "description is required" });
      return;
    }
    if (!command.trim()) {
      res.status(400).json({ error: "command is required" });
      return;
    }
    const persistent = raw.persistent === true;
    const timeoutMs =
      typeof raw.timeoutMs === "number" && raw.timeoutMs > 0
        ? raw.timeoutMs
        : undefined;
    // Issue #351: optional `--on-line` filter. When set, every
    // stdout line that matches is enqueued as a follow-up whose text is
    // `[/monitor: <description>] <line>`. We
    // compile the regex server-side so a bad pattern returns 400
    // before the monitor is started — agents that pass a typo
    // get a clear error rather than a silent "monitor started
    // but never fires" misconfiguration.
    const onLinePattern =
      typeof raw.onLine === "string" && raw.onLine.trim()
        ? raw.onLine.trim()
        : null;
    let onLine: RegExp | null = null;
    if (onLinePattern) {
      try {
        onLine = new RegExp(onLinePattern);
      } catch (error) {
        res.status(400).json({
          error: `Invalid --on-line pattern: ${
            error instanceof Error ? error.message : String(error)
          }`,
        });
        return;
      }
    }
    try {
      const monitor = startMonitor({
        sessionId: req.params.sessionId,
        worktreePath,
        description,
        command,
        persistent,
        timeoutMs,
        limits: { maxPerSession: MAX_MONITORS_PER_SESSION, maxLines: MAX_LINE_BUFFER },
        onLine,
        onLinePattern,
        onLineMatch: ({ text }) =>
          enqueueExternalFollowUp(located, text, "monitor").then(() => undefined),
      });
      res.status(201).json({ monitor });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
);
monitorBySessionIdRouter.get(
  "/:sessionId/monitors",
  async (req, res) => {
    const { listMonitors } = await import("../lib/monitors.js");
    res.json({ monitors: listMonitors(req.params.sessionId) });
  }
);
// Stop by monitor id (no session qualifier needed — monitor ids are
// globally unique).
monitorBySessionIdRouter.delete("/monitors/:monitorId", async (req, res) => {
  const { stopMonitor } = await import("../lib/monitors.js");
  const stopped = stopMonitor(req.params.monitorId);
  if (!stopped) {
    res.status(404).json({ error: "Monitor not found" });
    return;
  }
  res.json({ ok: true, monitor: stopped });
});

/** Validate and normalize an enqueue request body into a QueuedMessageInput. */
function parseQueuedMessageInput(body: unknown): QueuedMessageInput | null {
  if (!body || typeof body !== "object") return null;
  const raw = body as Record<string, unknown>;
  const text = typeof raw.text === "string" ? raw.text : "";
  if (typeof raw.provider !== "string" || !raw.provider) return null;
  if (typeof raw.model !== "string") return null; // Empty selects the provider default.

  const mode = raw.mode === "plan" ? "plan" : "default";
  const attachmentIds = Array.isArray(raw.attachmentIds)
    ? raw.attachmentIds.filter((id): id is string => typeof id === "string")
    : [];
  const skillName = typeof raw.skillName === "string" ? raw.skillName.trim() || undefined : undefined;
  if (!text.trim() && !skillName && attachmentIds.length === 0) return null;
  const reasoningEffort =
    typeof raw.reasoningEffort === "string"
      ? (raw.reasoningEffort as QueuedMessageInput["reasoningEffort"])
      : undefined;
  // Validate `mentions` (issue #312). The client sends the chip stack
  // at enqueue time so the queue-replay path (`advanceSessionQueue`)
  // can re-send it on the next turn. Bad rows are dropped silently —
  // the orchestrator is the source of truth, and a malformed entry
  // shouldn't fail the whole enqueue. Empty / missing is also valid
  // (a message with no mentions).
  const mentions = Array.isArray(raw.mentions)
    ? raw.mentions.filter(
        (entry): entry is { path: string; type: "file" | "directory" } =>
          Boolean(entry) &&
          typeof (entry as { path?: unknown }).path === "string" &&
          ((entry as { type?: unknown }).type === "file" ||
            (entry as { type?: unknown }).type === "directory"),
      )
    : undefined;
  // Validate `selections` (issue #416). Same shape as the SSE/POST
  // path's `selections`: an array of `{ path, ranges, preview }`.
  // Bad rows are dropped silently for the same reason — a malformed
  // chip should never fail the whole enqueue. Empty / missing is
  // valid (a message with no selections is just a regular message).
  const selections = Array.isArray(raw.selections)
    ? raw.selections.filter(
        (entry): entry is {
          path: string;
          ranges: { start: number; end: number }[];
          preview: string;
        } =>
          Boolean(entry) &&
          typeof (entry as { path?: unknown }).path === "string" &&
          Array.isArray((entry as { ranges?: unknown }).ranges) &&
          ((entry as { ranges: unknown[] }).ranges).every(
            (range) =>
              Boolean(range) &&
              typeof (range as { start?: unknown }).start === "number" &&
              typeof (range as { end?: unknown }).end === "number",
          ) &&
          typeof (entry as { preview?: unknown }).preview === "string",
      )
    : undefined;

  return {
    text,
    visibleText: typeof raw.visibleText === "string" ? raw.visibleText : text,
    origin: raw.origin === "wake" || raw.origin === "goal" || raw.origin === "send" || raw.origin === "monitor"
      ? raw.origin
      : parseRunAt(raw.runAt) ? "wake" : "user",
    provider: raw.provider,
    model: raw.model,
    reasoningEffort,
    serviceTier: raw.serviceTier === "fast" ? "fast" : undefined,
    mode,
    attachmentIds,
    skillName,
    mentions: mentions && mentions.length > 0 ? mentions : undefined,
    selections: selections && selections.length > 0 ? selections : undefined,
    // Deferred-wakeup (issue #339): an optional ISO timestamp that
    // tells the wakes consumer to hold the message until the wall clock
    // passes it. Empty / malformed input is dropped silently — a queued
    // message without a delay behaves exactly like before, and a typo
    // should not fail the whole enqueue.
    runAt: parseRunAt(raw.runAt),
  };
}

/**
 * Normalize a `runAt` field from the enqueue payload into an ISO string.
 * Empty / malformed values collapse to `undefined`. Anything not a string
 * is treated as missing; an invalid ISO is also dropped silently.
 */
function parseRunAt(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return parsed.toISOString();
}

/**
 * Answer a pending Claude tool-approval prompt on the live process. Unlike
 * `/user-input`, this writes the decision to the still-running child's control
 * channel rather than resuming a new turn.
 */
sessionsRouter.post(
  "/:projectId/sessions/:sessionId/tool-approval",
  async (req, res) => {
    const project = await getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    const worktree = await resolveWorktree(
      req.params.projectId,
      req.query.worktreeId as string | undefined
    );
    if (!worktree) {
      res.status(404).json(
        await worktreeNotFoundPayload(
          req.params.projectId,
          req.query.worktreeId as string | undefined
        )
      );
      return;
    }

    const requestId = req.body.requestId as string | undefined;
    const decision = req.body.decision as unknown;
    if (!requestId || !isApprovalDecision(decision)) {
      res
        .status(400)
        .json({ error: "requestId and a valid decision are required" });
      return;
    }

    const runtime = getSessionRuntime(req.params.sessionId);
    if (!runtime.active) {
      res
        .status(409)
        .json({ error: "This session has no running process to approve against." });
      return;
    }

    // Codex approvals are answered on the shared app-server (no per-session
    // child process); the manager owns the pending request/JSON-RPC mapping.
    if (canonicalProviderId(runtime.provider ?? "") === "codex") {
      try {
        await codexAppServerManager.submitApproval(
          req.params.sessionId,
          requestId,
          decision
        );
        consumePendingApproval(req.params.sessionId, requestId);
      } catch (error) {
        res.status(404).json({
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
    } else if (canonicalProviderId(runtime.provider ?? "") === "anita") {
      // Anita answers over its own stdin line protocol. The decision is just
      // the request id + an allow/deny boolean, so there is no server-tracked
      // tool input or permission-suggestion set to look up — write the
      // response line directly to the live child.
      if (!runtime.child) {
        res
          .status(409)
          .json({ error: "This session has no running process to approve against." });
        return;
      }
      const sent = sendAnitaApprovalDecision(runtime.child, requestId, decision);
      if (!sent) {
        res
          .status(409)
          .json({ error: "The session process is no longer accepting input." });
        return;
      }
      consumePendingApproval(req.params.sessionId, requestId);
    } else {
      if (!runtime.child) {
        res
          .status(409)
          .json({ error: "This session has no running process to approve against." });
        return;
      }

      // The decision is built from server-tracked state (tool input + permission
      // suggestions), never from the client. Prefer the in-memory record; fall
      // back to the persisted event so an approval survives a page reload.
      const pending =
        consumePendingApproval(req.params.sessionId, requestId) ??
        findPendingApproval(
          await getEvents(worktree.path, req.params.sessionId),
          requestId
        );
      if (!pending) {
        res.status(404).json({ error: "No pending approval matches this request." });
        return;
      }

      const sent = sendClaudeApprovalDecision(runtime.child, pending, decision);
      if (!sent) {
        res
          .status(409)
          .json({ error: "The session process is no longer accepting input." });
        return;
      }
    }

    await appendEvent(worktree.path, req.params.sessionId, {
      id: randomUUID(),
      sessionId: req.params.sessionId,
      timestamp: new Date().toISOString(),
      type: "tool_approval_response",
      data: { requestId, decision },
    });

    res.json({ ok: true });
  }
);

function isApprovalDecision(value: unknown): value is ClaudeApprovalDecision {
  return value === "allow_once" || value === "always_allow" || value === "deny";
}

function findPendingApproval(
  events: AgentEvent[],
  requestId: string
): ClaudeApprovalRequest | null {
  const request = [...events]
    .reverse()
    .find(
      (event) =>
        event.type === "tool_approval_requested" &&
        event.data.requestId === requestId
    );
  if (!request) return null;
  return {
    requestId,
    toolName: (request.data.toolName as string | undefined) ?? "tool",
    input: (request.data.input as Record<string, unknown> | undefined) ?? {},
    suggestions: Array.isArray(request.data.suggestions)
      ? (request.data.suggestions as ClaudePermissionSuggestion[])
      : [],
  };
}

function buildCodexFollowUp(session: SessionState | null, message: string): QueuedMessageInput {
  if (!session?.provider) {
    throw new Error("Session metadata is unavailable for the follow-up");
  }
  return {
    text: message,
    visibleText: message,
    origin: "user",
    provider: session.provider,
    // An empty model resumes the thread with its provider default.
    model: session.model,
    reasoningEffort: session.reasoningEffort,
    serviceTier: session.serviceTier === "fast" ? "fast" : undefined,
    mode: session.mode === "plan" ? "plan" : "default",
    attachmentIds: [],
  };
}

/* Async questions are notifications, not JSON-RPC requests. Serialize the
 * pending check with delivery and the response event so a double submit
 * cannot steer twice or enqueue a second turn after the first one ends. */
async function submitCodexAnswers(
  worktreePath: string,
  session: SessionState,
  answers: Record<string, string | string[]>
): Promise<boolean> {
  const threadId = session.providerThreadId ?? session.id;
  return withSessionQueueTransaction(session.id, async (queue) => {
    const events = await getEvents(worktreePath, session.id);
    const pending = events.reverse().find((event) =>
      event.type === "user_input_requested" || event.type === "user_input_response"
    );
    if (pending?.type !== "user_input_requested") {
      throw new Error("This session is not waiting for user input");
    }

    let queued = false;
    if (pending.data.delivery === "async") {
      const message = formatAsyncAnswers(pending, answers);
      const delivery = await deliverCodexAnswer(
        queue, session.id, threadId, pending.id, message,
        () => buildCodexFollowUp(session, message)
      );
      queued = delivery === "queued";
    } else {
      await codexAppServerManager.submitUserInput(threadId, answers);
    }

    await appendEvent(worktreePath, session.id, {
      id: randomUUID(),
      sessionId: session.id,
      timestamp: new Date().toISOString(),
      type: "user_input_response",
      data: {
        answers,
        ...(pending.data.delivery === "async" && { delivery: "async", queued }),
      },
    });
    await queue.clearPause();
    setSessionAwaitingUserInput(session.id, false);
    return queued;
  });
}

function formatAsyncAnswers(
  request: AgentEvent,
  answers: Record<string, string | string[]>
): string {
  const questions = request.data.questions;
  if (!Array.isArray(questions) || !questions.length) {
    throw new Error("Missing Codex questions");
  }
  return questions.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" ||
        !("id" in entry) || typeof entry.id !== "string" ||
        !("question" in entry) || typeof entry.question !== "string") {
      throw new Error("Invalid Codex question");
    }
    const answer = answers[entry.id];
    if (typeof answer !== "string" || !answer.trim()) {
      throw new Error("Answers do not match the pending Codex request");
    }
    return `${entry.question}\nAnswer: ${answer}`;
  }).join("\n");
}

function buildClaudeUserInputResume(
  events: AgentEvent[],
  answers: Record<string, string | string[]>
): { resumeMessage: string; resumeMode?: "default" | "plan" } {
  const latestRequest = [...events]
    .reverse()
    .find((event) => event.type === "user_input_requested");
  const questions =
    ((latestRequest?.data.questions as AgentUserInputQuestionForRoute[] | undefined) ?? []).filter(
      Boolean
    );

  const lines = ["The user answered your AskUserQuestion tool request:"];
  for (const question of questions) {
    const answer = answers[question.id];
    if (answer == null) continue;
    const answerText = Array.isArray(answer) ? answer.join(", ") : answer;
    lines.push(`- ${question.header}: ${question.question}`);
    lines.push(`  Answer: ${answerText}`);
  }
  lines.push("Please continue using these answers.");
  return { resumeMessage: lines.join("\n") };
}

interface AgentUserInputQuestionForRoute {
  id: string;
  header: string;
  question: string;
}


// Archive a session
sessionsRouter.get(
  "/:projectId/sessions/:sessionId/archive-blockers",
  async (req, res) => {
    const project = await getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    const worktree = await resolveWorktree(
      req.params.projectId,
      req.query.worktreeId as string | undefined
    );
    if (!worktree) {
      res.status(404).json(
        await worktreeNotFoundPayload(
          req.params.projectId,
          req.query.worktreeId as string | undefined
        )
      );
      return;
    }
    const session = await getSession(worktree.path, req.params.sessionId);
    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    const { archiveBlockersFor } = await import("../lib/archive-blockers.js");
    const blockers = await archiveBlockersFor(req.params.sessionId);
    res.json({ blockers });
  }
);

sessionsRouter.post(
  "/:projectId/sessions/:sessionId/archive",
  async (req, res) => {
    const project = await getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    const worktree = await resolveWorktree(
      req.params.projectId,
      req.query.worktreeId as string | undefined
    );
    if (!worktree) {
      res.status(404).json(
        await worktreeNotFoundPayload(
          req.params.projectId,
          req.query.worktreeId as string | undefined
        )
      );
      return;
    }
    // Issue #351: strict-archive rule. A session cannot be
    // archived while it has a live agent, queued messages,
    // active monitors, or live children — archiving while any
    // of these is true leaves the agent or the operator in an
    // inconsistent state (a queued message firing into an
    // archived session, a monitor's events landing on a session
    // the agent no longer sees, a child recording into a parent
    // that's already been archived). The UI surfaces the
    // blockers as a tooltip on a disabled Archive button; this
    // route returns 409 with a structured `blockers` array so
    // the UI can render the specific reasons rather than a
    // generic "failed to archive" string.
    const { archiveBlockersFor } = await import("../lib/archive-blockers.js");
    const outcome = await withSessionQueueTransaction(
      req.params.sessionId,
      async (queue) => {
        const blockers = await archiveBlockersFor(req.params.sessionId);
        if (blockers.length > 0) return { kind: "blocked" as const, blockers };
        const archived = await archiveSession(worktree.path, req.params.sessionId);
        if (!archived) return { kind: "missing" as const };
        await queue.clear();
        return { kind: "archived" as const };
      }
    );
    if (outcome.kind === "blocked") {
      const blockers = outcome.blockers;
      const summary = blockers
        .map((b) => {
          switch (b.kind) {
            case "live-agent":
              return "live agent";
            case "awaiting-input":
              return "pending user input";
            case "queued-messages":
              return `${b.count} queued message${b.count === 1 ? "" : "s"}`;
            case "active-monitors":
              return `${b.count} active monitor${b.count === 1 ? "" : "s"}`;
            case "live-children":
              return `${b.count} live child${b.count === 1 ? "" : "ren"}`;
          }
        })
        .join(", ");
      res.status(409).json({
        ok: false,
        error: `Cannot archive session while it has ${summary}.`,
        blockers,
      });
      return;
    }
    if (outcome.kind === "missing") {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    // Stop every monitor for the archived session (issue #339 review).
    // Persistent monitors otherwise keep executing their shell command
    // and appending events to the now-archived session's event log
    // until the user manually stops them or the server exits.
    // Best-effort — a stuck SIGTERM can outlive the route handler, so
    // the archive response doesn't block on the count.
    try {
      const { stopMonitorsForSession } = await import("../lib/monitors.js");
      await stopMonitorsForSession(req.params.sessionId);
    } catch (error) {
      console.error(
        `[archiveSession] monitor cleanup failed for ${req.params.sessionId}:`,
        error instanceof Error ? error.message : error
      );
    }
    // Notify the sidebar in other windows so the row disappears without
    // polling (issue #210).
    emitSessionRemoved(req.params.projectId, worktree.id, req.params.sessionId);
    res.json({ ok: true });
  }
);

// Read the sidebar's session summaries with one focus and collision scan
// for the project. The per-worktree route below remains the targeted path.
sessionsRouter.get("/:projectId/sidebar-sessions", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }
  res.set("Cache-Control", "no-store");
  const includeRemoved = req.query.includeRemoved === "true";
  const worktrees = await getProjectWorktrees(project.id, { includeRemoved });
  res.json(await getProjectSessionSummaries(project.id, worktrees, includeRemoved));
});

// List sessions for a project
sessionsRouter.get("/:projectId/sessions", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }
  const worktree = await resolveWorktree(
    req.params.projectId,
    req.query.worktreeId as string | undefined
  );
  if (!worktree) {
    res.status(404).json(
      await worktreeNotFoundPayload(
        req.params.projectId,
        req.query.worktreeId as string | undefined
      )
    );
    return;
  }
  // The sidebar only needs session metadata to render its tree and focus
  // queue, so return summaries without the (potentially multi-megabyte)
  // message history. The full session is fetched on demand when opened.
  //
  // `Cache-Control: no-store` is required so the sidebar re-fetches after
  // a new session starts in this worktree. Without it, `res.json()`'s
  // auto-ETag makes the browser (or Electron) reply `304 Not Modified` on
  // soft refreshes and the sidebar keeps rendering the pre-spawn list,
  // which is exactly the bug that hid this session under `issue-353`
  // while the focus queue saw the fresh data.
  res.set("Cache-Control", "no-store");
  const sessions = await getSessionSummaries(
    worktree.path,
    req.params.projectId
  );
  res.json(sessions);
});

// Get a single session
sessionsRouter.get("/:projectId/sessions/:sessionId", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }
  const worktree = await resolveWorktree(
    req.params.projectId,
    req.query.worktreeId as string | undefined
  );
  if (!worktree) {
    res.status(404).json(
      await worktreeNotFoundPayload(
        req.params.projectId,
        req.query.worktreeId as string | undefined
      )
    );
    return;
  }
  const session = await getSession(
    worktree.path,
    req.params.sessionId,
    req.params.projectId
  );
  if (!session) {
    res.status(404).json({ error: "Session not found" });
    return;
  }
  res.json(session);
});

/*
 * Lightweight title lookup for a session. Powers the `controller://` link
 * label: the renderer resolves the referenced session's current title without
 * pulling the full transcript. Returns `{ title }` (null when the session has
 * no title yet), or 404 when the session/worktree doesn't exist.
 */
sessionsRouter.get(
  "/:projectId/sessions/:sessionId/title",
  async (req, res) => {
    const project = await getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    const worktree = await resolveWorktree(
      req.params.projectId,
      req.query.worktreeId as string | undefined
    );
    if (!worktree) {
      res.status(404).json(
        await worktreeNotFoundPayload(
          req.params.projectId,
          req.query.worktreeId as string | undefined
        )
      );
      return;
    }
    const session = await getSession(worktree.path, req.params.sessionId);
    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    res.json({ title: session.title ?? null });
  }
);

// Update a session's editable fields (currently just the title).
sessionsRouter.patch("/:projectId/sessions/:sessionId", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }
  const worktree = await resolveWorktree(
    req.params.projectId,
    req.query.worktreeId as string | undefined
  );
  if (!worktree) {
    res.status(404).json(
      await worktreeNotFoundPayload(
        req.params.projectId,
        req.query.worktreeId as string | undefined
      )
    );
    return;
  }
  const { title } = req.body as { title?: unknown };
  if (typeof title !== "string") {
    res.status(400).json({ error: "title must be a string" });
    return;
  }
  const session = await updateSessionTitle(
    worktree.path,
    req.params.sessionId,
    title
  );
  if (!session) {
    res.status(404).json({ error: "Session not found" });
    return;
  }
  res.json(session);
});

sessionsRouter.get(
  "/:projectId/sessions/:sessionId/runtime",
  async (req, res) => {
    const project = await getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    const worktree = await resolveWorktree(
      req.params.projectId,
      req.query.worktreeId as string | undefined
    );
    if (!worktree) {
      res.status(404).json(
        await worktreeNotFoundPayload(
          req.params.projectId,
          req.query.worktreeId as string | undefined
        )
      );
      return;
    }

    const session = await getSession(worktree.path, req.params.sessionId);
    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    res.json(getSessionRuntime(req.params.sessionId));
  }
);

// Get events for a session. Accepts optional `?limit=N&before=<eventId>`
// query params for tail-paginated reads (issue #404). Default behavior
// (no params) returns the full deduped transcript, byte-equivalent to
// the pre-pagination endpoint — existing callers (tests, CLI,
// streaming/dismiss/approval refetches) keep working without
// changes. When `limit` is supplied, the response carries the last
// `limit` events in chronological order with a small overlap window
// at the head so the dedupe seam between two adjacent pages produces
// the same final timeline as today's single-shot endpoint. `before`
// requests the page that ends just before the named event id (the
// client passes the oldest event id of its currently-loaded page when
// scrolling up).
//
// The paginated response is **not** deduped on the server. The full-
// transcript default path keeps its existing dedupe behavior (so the
// `user-message-dedupe` and `anita-transcript-persistence` tests
// stay green). Paginated reads defer dedupe to the client because
// `dedupeUserMessageEvents` is an adjacent-event operation: the
// overlap window lets the client stitch two adjacent pages by
// concatenating the new page with the first `TAIL_DEDUPE_OVERLAP`
// events of its currently-loaded page, running dedupe over the
// concatenation, and trimming the overlap before prepending.
// `TAIL_DEDUPE_OVERLAP` is imported from `shared/events-pagination.ts`
// so the route, the client, and the tests share one constant.

function parseLimitParam(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
    return null;
  }
  return n;
}

sessionsRouter.get(
  "/:projectId/sessions/:sessionId/events",
  async (req, res) => {
    const project = await getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    const worktree = await resolveWorktree(
      req.params.projectId,
      req.query.worktreeId as string | undefined,
      { includeRemoved: req.query.includeRemoved === "true" },
    );
    if (!worktree) {
      res.status(404).json(
        await worktreeNotFoundPayload(
          req.params.projectId,
          req.query.worktreeId as string | undefined
        )
      );
      return;
    }
    const limit = parseLimitParam(req.query.limit);
    if (req.query.limit !== undefined && limit === null) {
      res.status(400).json({ error: "limit must be a positive integer" });
      return;
    }
    const before = req.query.before;
    if (before !== undefined) {
      if (typeof before !== "string" || before.length === 0) {
        res.status(400).json({ error: "before must be a non-empty event id" });
        return;
      }
      if (limit === null) {
        res.status(400).json({ error: "before requires a positive limit" });
        return;
      }
    }
    if (limit === null) {
      // Default: full transcript, byte-equivalent to the pre-pagination
      // endpoint. Existing callers (tests, CLI, branch probe) are not
      // affected.
      const events = await getEvents(worktree.path, req.params.sessionId);
      res.json(dedupeUserMessageEvents(events));
      return;
    }
    // Paginated read. The response carries the last `limit` events in
    // chronological order, prefixed by a small overlap window so the
    // client can stitch two adjacent pages together without losing
    // user_message + agent-echo dedupe at the seam. The events are
    // returned RAW (not deduped on the server) because
    // `dedupeUserMessageEvents` is an adjacent-event operation; the
    // client concatenates the new page with the first
    // `TAIL_DEDUPE_OVERLAP` events of its currently-loaded page,
    // runs dedupe over the concatenation, and trims the overlap
    // before prepending.
    const rawPage = await getEventsTail(worktree.path, req.params.sessionId, {
      limit: limit + TAIL_DEDUPE_OVERLAP,
      before: typeof before === "string" ? before : undefined,
    });
    res.json(rawPage);
  }
);

/**
 * Re-export the dedupe helpers from `shared/events-dedupe.ts` so the
 * legacy import path (`server/routes/sessions.js`) keeps working for
 * existing tests and any other server-side caller that imports the
 * helpers directly. The actual implementation lives in
 * `shared/events-dedupe.ts` so the same rules apply on the client
 * (issue #404, paginated open path).
 */
export { dedupeUserMessageEvents, parseSkillMarker };

/**
 * Derive a session's auto-title from the persisted history text. A leading
 * `[/skill: name]` marker is an implementation detail of how skill
 * invocations are stored, so it is stripped before the title is truncated.
 */
export function deriveAutoTitle(historyText: string): string {
  let source = historyText;
  const skillNames: string[] = [];
  for (let marker = parseSkillMarker(source); marker; marker = parseSkillMarker(source)) {
    skillNames.push(marker.skillName);
    source = marker.rest;
  }
  if (!source && skillNames.length > 0) source = skillNames.join(", ");
  return source.length > 60 ? `${source.slice(0, 60)}...` : source;
}

/**
 * Project a session's event log into the `{ role, text }` message
 * shape `renderSourceTranscriptForAgent` reads.
 *
 * This is a read-time projection, not a stored copy. The events file
 * is a session's only transcript — the session file's `messages` is
 * provider-owned (Anita writes the session file itself on some paths)
 * and Controller never populates it. A branched session's first turn
 * therefore renders its prompt straight from the events the branch
 * route copied in, so the agent's context and the visible transcript
 * are the same bytes by construction, cut point included.
 *
 * Only user and assistant prose is carried; tool calls, diffs and
 * reasoning are omitted because the prompt block is read-only context,
 * not a replayable log.
 */
export function messagesFromEvents(
  events: AgentEvent[]
): Array<{ role: string; text: string; timestamp: string }> {
  const messages: Array<{ role: string; text: string; timestamp: string }> = [];
  for (const event of events) {
    const data = (event.data ?? {}) as Record<string, unknown>;
    if (event.type === "user_message") {
      const text = typeof data.text === "string" ? data.text : "";
      if (text) messages.push({ role: "user", text, timestamp: event.timestamp });
      continue;
    }
    if (event.type !== "assistant_response") continue;
    // Assistant events carry either a flat `data.text` or an array of
    // typed content blocks; take whichever is present.
    let text = typeof data.text === "string" ? data.text : "";
    if (!text && Array.isArray(data.content)) {
      text = (data.content as Array<Record<string, unknown>>)
        .filter((block) => block.type === "text")
        .map((block) =>
          typeof block.text === "string"
            ? block.text
            : typeof block.content === "string"
              ? block.content
              : ""
        )
        .filter(Boolean)
        .join("\n");
    }
    if (text) {
      messages.push({ role: "assistant", text, timestamp: event.timestamp });
    }
  }
  return messages;
}

/**
 * Render a source session's stored transcript into a plain-text
 * block the branched agent sees as part of its first-turn prompt
 * (issue #364 + PR review P1 from chatgpt-codex-connector on #365).
 *
 * Why this lives on the route side instead of inside
 * `seedBranchFromSource`: the persistence layer copies events into
 * the new session's events file *after* the agent has already
 * started running (the seed happens inside `persistSessionStart`'s
 * post-`run.started` hook). Without this block the branched agent
 * gets only the `[/branch: …]` marker as its first message —
 * "review the proposal above" would land in a context-free run
 * even though the chat view would later render the copied
 * transcript. We need the source history baked into the prompt
 * the agent sees at spawn time.
 *
 * `session.messages` is a heterogeneous array (different agents
 * persist slightly different shapes — see issue #139 for the
 * rationale), so the helper tries the common shapes in order and
 * falls back to a JSON dump for anything it doesn't recognize.
 * The render is intentionally simple: a fenced transcript per
 * turn, prefixed with the role. Long turns are truncated to a
 * generous bound (8 KiB) so a 200-turn source doesn't blow past
 * the agent's context window.
 */
export function renderSourceTranscriptForAgent(
  messages: unknown,
  options: {
    /** Hard cap on the rendered block size in characters. */
    maxChars?: number;
  } = {}
): string {
  const maxChars = options.maxChars ?? 8 * 1024;
  if (!Array.isArray(messages) || messages.length === 0) return "";
  const lines: string[] = [];
  lines.push(
    "The following is a transcript of the source conversation you are continuing. Treat it as read-only context; respond to the user's NEW request below it."
  );
  for (const raw of messages) {
    if (typeof raw !== "object" || raw === null) continue;
    const m = raw as Record<string, unknown>;
    const role = readRole(m);
    const text = readText(m);
    if (!text) continue;
    const safeText =
      text.length > 1024 ? `${text.slice(0, 1024)}…(truncated)` : text;
    lines.push("");
    lines.push(`[${role}]`);
    lines.push(safeText);
  }
  lines.push("");
  lines.push("--- end of source transcript ---");
  const block = lines.join("\n");
  if (block.length <= maxChars) return block;
  return `${block.slice(0, maxChars)}\n…(transcript truncated to ${maxChars} chars)`;
}

function readRole(m: Record<string, unknown>): string {
  if (typeof m.role === "string" && m.role) return m.role;
  const type = typeof m.type === "string" ? m.type : "";
  if (type === "user_message" || type === "user") return "user";
  if (type === "assistant_message" || type === "assistant") return "assistant";
  if (type === "tool") return "tool";
  if (type === "message") return "message";
  return type || "message";
}

function readText(m: Record<string, unknown>): string {
  // Prefer canonical fields first, then dig through legacy shapes.
  if (typeof m.text === "string") return m.text;
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    const parts = m.content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const p = part as Record<string, unknown>;
          if (typeof p.text === "string") return p.text;
        }
        return "";
      })
      .filter(Boolean);
    if (parts.length) return parts.join("\n");
  }
  const data = m.data;
  if (data && typeof data === "object") {
    const d = data as Record<string, unknown>;
    if (typeof d.text === "string") return d.text;
  }
  // Last resort: JSON dump so the agent at least sees *something*.
  try {
    return JSON.stringify(m);
  } catch {
    return "";
  }
}

/*
 * Session collision diagnostic + repair surface (issue #437).
 *
 * Two routes, both mounted under `/api/sessions` so the CLI can
 * resolve the project via the same locator it already uses for
 * `wake` / `goal` / `monitor` / `send` / `children`:
 *
 *   GET  /api/sessions/collisions
 *     -> { reports: SessionCollisionReport[] }
 *     List every session id that has more than one per-worktree
 *     store copy. Empty array when no collisions are present.
 *
 *   POST /api/sessions/:sessionId/repair
 *     Body: { action: "pick-owner", ownerWorktreeId: string }
 *     -> { manifest: CollisionQuarantineManifest }
 *     Quarantine every non-owner copy of `sessionId` into a
 *     timestamped folder under the Controller home, then delete the
 *     live non-owner records. The owner is left in place. The
 *     response carries the manifest describing what was moved where.
 *     Refuses with 409 if the session is currently active (mirrors
 *     the strict-archive rule from issue #351) or with 404 when the
 *     session id has no collision to repair.
 *
 *   GET  /api/sessions/:sessionId/collision
 *     -> { report: SessionCollisionReport | null }
 *     Single-session diagnostic: returns the collision report when
 *     the id has duplicates, null otherwise. Powers the CLI's
 *     `controller sessions repair <id>` preflight and any future
 *     UI banner on a session page.
 */
export const collisionsRouter = Router();
rejectUnsafeIdParam(collisionsRouter, "sessionId", "session");

collisionsRouter.get("/collisions", async (_req, res) => {
  const reports = await listAllCollisions();
  res.json({ reports });
});

collisionsRouter.get("/:sessionId/collision", async (req, res) => {
  const candidates = await findSessionCollisions(req.params.sessionId);
  if (candidates.length < 2) {
    res.json({ report: null });
    return;
  }
  res.json({
    report: {
      sessionId: req.params.sessionId,
      candidates,
      owner: pickOwner(candidates),
    },
  });
});

collisionsRouter.post("/:sessionId/repair", async (req, res) => {
  const sessionId = req.params.sessionId;
  const body = (req.body ?? {}) as { action?: string; ownerWorktreeId?: string };
  if (body.action !== "pick-owner") {
    res.status(400).json({
      error: `Unsupported repair action: ${body.action}. Supported: pick-owner.`,
    });
    return;
  }
  if (typeof body.ownerWorktreeId !== "string" || !body.ownerWorktreeId.trim()) {
    res.status(400).json({ error: "ownerWorktreeId is required" });
    return;
  }
  // Refuse to repair a session whose agent is currently streaming
  // — same shape as the strict-archive rule (issue #351): an
  // active agent could write into a store we're about to delete.
  const { getSessionRuntime } = await import("../lib/session-runtime.js");
  const candidates = await findSessionCollisions(sessionId);
  if (candidates.length < 2) {
    res.status(404).json({ error: `Session ${sessionId} has no collision` });
    return;
  }
  for (const c of candidates) {
    if (getSessionRuntime(sessionId)) {
      res.status(409).json({
        error: `Session ${sessionId} is currently active. Stop the agent before running the repair.`,
        code: "active-session",
      });
      return;
    }
  }
  try {
    const manifest = await quarantineCollision({
      sessionId,
      ownerWorktreeId: body.ownerWorktreeId,
    });
    res.json({ manifest });
  } catch (err) {
    if (err instanceof CollisionError) {
      const status = err.code === "active-session" ? 409 : 400;
      res.status(status).json({ error: err.message, code: err.code });
      return;
    }
    throw err;
  }
});
