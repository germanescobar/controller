const BASE = "/api";

import type { SessionUsage } from "../../shared/session-usage.ts";
import type { ShortcutBindings } from "../../shared/shortcuts.ts";
import type {
  PrErrorCode,
  PrResponse,
} from "../../shared/controller.ts";
import { includesPath } from "./lib/explorer-paths.ts";
import { shouldExcludeDirectory } from "./lib/file-excludes.ts";
import { encodeSelectionsWire } from "../../shared/diff-selection.ts";
import type { TaskView } from "../../shared/tasks.ts";

export type {
  PrAuthor,
  PrCheck,
  PrComment,
  PrErrorCode,
  PrInlineComment,
  PrResponse,
  PrReview,
  PullRequest,
} from "../../shared/controller.ts";

export interface Project {
  id: string;
  name: string;
  path: string;
  setupCommands?: string;
  runCommands?: string;
  createdAt: string;
  /* The project's coordinator session, once it has been created. */
  coordinatorSessionId?: string;
  coordinatorProvider?: string;
  coordinatorRunning?: boolean;
  coordinatorLatestMessageId?: string;
  coordinatorUnread?: boolean;
}

export interface Session {
  id: string;
  title?: string;
  workingDirectory: string;
  worktreeId?: string;
  model: string;
  reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
  serviceTier?: "fast" | "flex";
  provider?: string;
  mode?: "default" | "plan";
  messages: unknown[];
  createdAt: string;
  lastActiveAt: string;
  status: string;
  parentId?: string;
  // True when this session was created by the UI's empty-message
  // branch shortcut (issue #364 + #381 P2). The session is
  // keyed by a real provider thread id but the user hasn't typed
  // the first real turn yet — the composer pickers stay unlocked
  // while this is true so the user can swap the agent on the
  // first turn. Cleared by the server on the user's first
  // follow-up resume.
  unstarted?: boolean;
  /**
   * Other per-worktree stores that hold a record for the same
   * session id (issue #437). Populated by the server when a
   * collision is detected; absent on a healthy store. The
   * per-worktree session-list endpoint and the single-session
   * endpoint both carry this when a project id is in scope.
   * The sidebar uses it to render a "duplicate copy" badge on a
   * colliding row.
   */
  duplicates?: Array<{
    worktreeId: string;
    worktreeName: string;
    lastActiveAt: string;
    eventsSize: number;
  }>;
}

/**
 * A session without its `messages` history. The session-list endpoint returns
 * these so the sidebar avoids downloading every transcript (which
 * can total tens of megabytes). The full `Session` is fetched on demand when a
 * session is opened.
 */
export type SessionSummary = Omit<Session, "messages">;

export interface Worktree {
  id: string;
  projectId: string;
  name: string;
  path: string;
  branch?: string;
  isMain: boolean;
  portOffset?: number;
  createdAt: string;
  setupRanAt?: string;
  setupExitCode?: number;
  setupLogPath?: string;
  origin?: "controller" | "external";
  presence?: "active" | "missing" | "removed";
  linkedPr?: { number: number; state: "OPEN" | "CLOSED" | "MERGED"; url: string };
  /** Project has a run.sh; without one there is no server to report. */
  hasRunScript?: boolean;
  serverRunning?: boolean;
}

export interface TerminalTab {
  id: string;
  label: string;
}

export interface SourceFile {
  image?: boolean;
  path: string;
  relativePath: string;
  content: string;
  // File mtime at the moment the read happened. The Files-tab
  // editor captures this on open and echoes it back as
  // `baseMtime` on save so the server can detect a concurrent
  // external write and reject with 412 (Codex P1 review, PR #422).
  // Optional so the field stays backwards-compatible with older
  // clients that hit `GET /source` from before this change.
  mtime?: string;
}

export interface SourceDirectoryEntry {
  name: string;
  path: string;
  relativePath: string;
  type: "directory" | "file";
}

export type WorktreeCreateEvent =
  | { type: "started"; name: string; branch: string }
  | { type: "log"; stream: "stdout" | "stderr"; text: string }
  | { type: "worktree_created"; worktree: Worktree }
  | { type: "error"; text: string }
  | { type: "done"; exitCode: number; worktree?: Worktree };

/**
 * Project-scoped lifecycle event delivered by the
 * `GET /api/projects/:projectId/events` SSE stream (issue #210).
 *
 * Mirrors the server's `ProjectEvent` union. The app shell subscribes
 * to this stream and refetches the relevant slice of state when an
 * event lands (instead of polling).
 */
export type ProjectEvent =
  | { type: "worktree_added"; projectId: string; worktree: Worktree }
  | { type: "worktree_removed"; projectId: string; worktreeId: string }
  | { type: "worktree_updated"; projectId: string; worktree: Worktree }
  | { type: "session_added"; projectId: string; worktreeId: string; sessionId: string }
  | { type: "session_removed"; projectId: string; worktreeId: string; sessionId: string }
  | { type: "session_updated"; projectId: string; worktreeId: string; sessionId: string }
  | { type: "project_added"; project: Project }
  | { type: "project_updated"; project: Project }
  | { type: "coordinator_activity"; projectId: string }
  | { type: "project_removed"; projectId: string }
  | { type: "task_updated"; projectId: string; taskId: string }
  | { type: "task_removed"; projectId: string; taskId: string };

export interface WorktreeSetupLogResponse {
  log: string | null;
  exitCode: number | null;
  ranAt: string | null;
}

export type WorktreeSetupEvent =
  | { type: "started"; worktreeId: string }
  | { type: "log"; stream: "stdout" | "stderr"; text: string }
  | { type: "error"; text: string }
  | { type: "done"; exitCode: number; worktree?: Worktree };

export interface SessionRuntime {
  active: boolean;
}

export interface SessionRuntimeEntry {
  sessionId: string;
  active: boolean;
  provider?: string;
  projectId?: string;
  worktreeId?: string;
  /**
   * True when the agent has paused on a user-input request OR has at
   * least one pending tool approval. The focus-queue sidebar uses
   * this as the highest-priority "needs your attention" signal
   * regardless of the session's `active` state.
   */
  awaitingInput?: boolean;
}

export interface AgentEvent {
  id: string;
  sessionId: string;
  timestamp: string;
  type: string;
  data: Record<string, unknown>;
}

export interface SessionAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  path: string;
  isImage: boolean;
  createdAt?: string;
  url?: string;
}

export interface PendingAttachmentUpload {
  name: string;
  mimeType: string;
  size: number;
  data: string;
}

export type PlanStepStatus = "pending" | "in_progress" | "completed";

export interface PlanStep {
  step: string;
  status: PlanStepStatus;
}

export interface UserInputOption {
  label: string;
  description: string;
}

export interface UserInputQuestion {
  id: string;
  header: string;
  question: string;
  options: UserInputOption[];
}

export type AnitaStreamEvent =
  | {
      type: "run.started";
      sessionId: string;
      model: string;
      workingDirectory: string;
      timestamp: string;
    }
  | {
      type: "assistant.text";
      text: string;
    }
  | {
      type: "assistant.reasoning";
      text: string;
    }
  | {
      type: "tool.call";
      id: string;
      name: string;
      input: Record<string, unknown>;
    }
  | {
      type: "tool.result";
      id: string;
      name: string;
      content: string;
      isError: boolean;
    }
  | {
      type: "plan.updated";
      explanation: string | null;
      plan: PlanStep[];
    }
  | {
      type: "plan.delta";
      id: string;
      delta: string;
    }
  | {
      type: "user.input_requested";
      id: string;
      questions: UserInputQuestion[];
    }
  | {
      type: "tool.approval_requested";
      id: string;
      toolUseId: string;
      toolName: string;
      input: Record<string, unknown>;
      suggestions: Record<string, unknown>[];
    }
  | {
      type: "tool.approval_resolved";
      id: string;
      approved: boolean;
      reason: "aborted" | "eof" | "error";
    }
  | {
      type: "thread.status";
      threadId: string;
      status: string;
      activeFlags?: string[];
    }
  | {
      // In-memory liveness ping (issue #386). The SSE handler emits
      // this periodically while the agent is alive and no terminal
      // event has fired so the UI can render a "still running"
      // indicator during long synchronous tool calls (e.g.
      // `gh pr checks --watch` waiting on CI). Not persisted to
      // disk, so reloads will not see past pings.
      type: "run.idle";
      sessionId: string;
      timestamp: string;
    }
  | {
      type: "run.completed";
      sessionId: string;
      status: "completed" | "max_iterations";
      stopReason: string;
      timestamp: string;
    }
  | {
      type: "run.failed";
      eventId?: string;
      sessionId: string;
      error: string;
      timestamp: string;
    }
  | {
      type: "run.cancelled";
      sessionId: string;
      reason: string;
      timestamp: string;
    };

export type SessionStreamEvent =
  | { type: "started" }
  | { type: "anita_event"; event: AnitaStreamEvent; messageTimestamp?: string }
  | { type: "stderr"; text: string }
  | { type: "done"; exitCode: number | null }
  | { type: "error"; text: string; raw?: string };

export async function fetchProjects(): Promise<Project[]> {
  const res = await fetch(`${BASE}/projects`);
  await throwIfNotOk(res, "Failed to fetch projects");
  const body = await res.json().catch(() => {
    throw new Error("Failed to fetch projects");
  });
  if (!Array.isArray(body)) {
    throw new Error("Failed to fetch projects");
  }
  return body;
}

export async function markCoordinatorSeen(projectId: string, sessionId: string, eventId: string): Promise<void> {
  const res = await fetch(`${BASE}/projects/${projectId}/coordinator/seen`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId, eventId }),
  });
  await throwIfNotOk(res, "Failed to mark coordinator message read");
}

export async function createProject(
  name: string,
  path: string,
  setupCommands?: string,
  runCommands?: string
): Promise<Project> {
  const res = await fetch(`${BASE}/projects`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, path, setupCommands, runCommands }),
  });
  await throwIfNotOk(res, "Failed to create project");
  return res.json();
}

export async function updateProject(
  id: string,
  patch: { name?: string; setupCommands?: string; runCommands?: string }
): Promise<Project> {
  const res = await fetch(`${BASE}/projects/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  await throwIfNotOk(res, "Failed to update project");
  return res.json();
}

export async function deleteProject(id: string): Promise<void> {
  const res = await fetch(`${BASE}/projects/${id}`, { method: "DELETE" });
  await throwIfNotOk(res, "Failed to delete project");
}

function withWorktree(worktreeId?: string, extra?: URLSearchParams): string {
  const params = extra ?? new URLSearchParams();
  if (worktreeId) params.set("worktreeId", worktreeId);
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

async function throwIfNotOk(res: Response, fallbackMessage: string): Promise<void> {
  if (res.ok) return;
  const body = await res.clone().json().catch(async () => {
    const text = await res.text().catch(() => "");
    return text.trim() ? { error: text.trim() } : {};
  }) as { error?: unknown; message?: unknown };
  const rawMessage = body.error ?? body.message;
  if (typeof rawMessage === "string" && rawMessage.trim()) {
    throw new Error(rawMessage);
  }
  if (rawMessage && typeof rawMessage === "object") {
    const nested = rawMessage as Record<string, unknown>;
    if (typeof nested.message === "string" && nested.message.trim()) {
      throw new Error(nested.message);
    }
  }
  throw new Error(fallbackMessage);
}

export async function fetchSessions(
  projectId: string,
  worktreeId?: string
): Promise<SessionSummary[]> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/sessions${withWorktree(worktreeId)}`
  );
  await throwIfNotOk(res, "Failed to fetch sessions");
  return res.json();
}

/** Fresh summaries for every registered worktree in a project. */
export async function fetchProjectSessionSummaries(
  projectId: string,
  options?: { includeRemoved?: boolean },
): Promise<Record<string, SessionSummary[]>> {
  const query = options?.includeRemoved ? "?includeRemoved=true" : "";
  const res = await fetch(`${BASE}/projects/${projectId}/sidebar-sessions${query}`);
  await throwIfNotOk(res, "Failed to fetch project sessions");
  return res.json();
}

export async function fetchSession(
  projectId: string,
  sessionId: string,
  worktreeId?: string
): Promise<Session> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/sessions/${sessionId}${withWorktree(worktreeId)}`
  );
  await throwIfNotOk(res, "Failed to fetch session");
  return res.json();
}

/*
 * Lightweight lookup of a session's current title, used to label
 * `controller://` conversation links without fetching the full transcript.
 * Returns null when the session has no title, doesn't exist, or the request
 * fails — callers fall back to a neutral label.
 */
export async function fetchSessionTitle(
  projectId: string,
  sessionId: string,
  worktreeId?: string
): Promise<string | null> {
  try {
    const res = await fetch(
      `${BASE}/projects/${projectId}/sessions/${sessionId}/title${withWorktree(worktreeId)}`
    );
    if (!res.ok) return null;
    const body = (await res.json()) as { title?: string | null };
    return body.title ?? null;
  } catch {
    return null;
  }
}

/*
 * Parent/children relationships for the floating focus panel (issue #384).
 *
 * The endpoint sits at `/api/sessions/:sessionId/children` (issue #353) so a
 * coordinator on one worktree and its child on another resolve without the
 * caller threading project ids. The route returns:
 *
 *   {
 *     parent: string | null,           // backwards-compat: the parent id
 *     parentSession: SessionSummary | null,        // for the panel's title link
 *     parentProjectId: string | null,             // for the controller:// URI
 *     children: Array<SessionSummary & { projectId: string }>,
 *   }
 *
 * Children carry `projectId` so the panel can build a clickable
 * `controller://project/<pid>/worktree/<wid>/session/<sid>` URI without a
 * second lookup. Empty `projectId` on a child means the session was archived
 * between the two server-side walks (see `server/routes/sessions.ts`); the
 * panel renders the title but skips the click handler in that case.
 */
export interface SessionChildSummary extends SessionSummary {
  projectId: string;
}

export interface SessionRelationships {
  parent: string | null;
  parentSession: SessionSummary | null;
  parentProjectId: string | null;
  children: SessionChildSummary[];
}

export async function fetchSessionRelationships(
  sessionId: string
): Promise<SessionRelationships | null> {
  try {
    const res = await fetch(`${BASE}/sessions/${sessionId}/children`);
    if (!res.ok) return null;
    return (await res.json()) as SessionRelationships;
  } catch {
    return null;
  }
}

export async function updateSessionTitle(
  projectId: string,
  sessionId: string,
  title: string,
  worktreeId?: string
): Promise<Session> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/sessions/${sessionId}${withWorktree(worktreeId)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title }),
    }
  );
  await throwIfNotOk(res, "Failed to update session title");
  return res.json();
}

export async function fetchSessionRuntime(
  projectId: string,
  sessionId: string,
  worktreeId?: string
): Promise<SessionRuntime> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/sessions/${sessionId}/runtime${withWorktree(worktreeId)}`
  );
  await throwIfNotOk(res, "Failed to fetch session runtime");
  return res.json();
}

/**
 * Bulk snapshot of every session runtime the server knows about. Cheaper than
 * calling `fetchSessionRuntime` per session — useful for the sidebar, which
 * needs the active state of every session in the workspace.
 */
export interface RuntimeSnapshot {
  sessions: SessionRuntimeEntry[];
  persistedAttentionReady: boolean;
}

let runtimeSnapshotRequest: Promise<RuntimeSnapshot> | null = null;

export function fetchRuntimeSnapshot(): Promise<RuntimeSnapshot> {
  if (runtimeSnapshotRequest) return runtimeSnapshotRequest;
  runtimeSnapshotRequest = (async () => {
    try {
      const res = await fetch(`${BASE}/runtimes`, {
        signal: AbortSignal.timeout(10_000),
      });
      await throwIfNotOk(res, "Failed to fetch session runtimes");
      const body = (await res.json()) as {
        sessions?: unknown;
        persistedAttentionReady?: unknown;
      };
      const sessions = Array.isArray(body?.sessions) ? body.sessions : [];
      return {
        sessions: sessions.filter(
          (entry): entry is SessionRuntimeEntry =>
            Boolean(entry) &&
            typeof (entry as SessionRuntimeEntry).sessionId === "string" &&
            typeof (entry as SessionRuntimeEntry).active === "boolean",
        ),
        persistedAttentionReady: body?.persistedAttentionReady === true,
      };
    } finally {
      runtimeSnapshotRequest = null;
    }
  })();
  return runtimeSnapshotRequest;
}

export async function fetchActiveRuntimes(): Promise<SessionRuntimeEntry[]> {
  return (await fetchRuntimeSnapshot()).sessions;
}

export type ArchiveBlocker =
  | { kind: "live-agent"; message: string }
  | { kind: "awaiting-input"; message: string }
  | { kind: "queued-messages"; count: number }
  | {
      kind: "active-monitors";
      count: number;
      monitorIds: string[];
      descriptions: string[];
    }
  | { kind: "live-children"; count: number; childIds: string[] };

export async function fetchArchiveBlockers(
  projectId: string,
  sessionId: string,
  worktreeId?: string,
): Promise<ArchiveBlocker[]> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/sessions/${sessionId}/archive-blockers${withWorktree(worktreeId)}`,
  );
  await throwIfNotOk(res, "Failed to check whether this session can be archived");
  const body = (await res.json()) as { blockers?: unknown };
  return Array.isArray(body.blockers) ? (body.blockers as ArchiveBlocker[]) : [];
}

export async function archiveSession(
  projectId: string,
  sessionId: string,
  worktreeId?: string
): Promise<void> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/sessions/${sessionId}/archive${withWorktree(worktreeId)}`,
    { method: "POST" }
  );
  await throwIfNotOk(res, "Failed to archive session");
}

export async function fetchEvents(
  projectId: string,
  sessionId: string,
  worktreeId?: string
): Promise<AgentEvent[]> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/sessions/${sessionId}/events${withWorktree(worktreeId)}`
  );
  await throwIfNotOk(res, "Failed to fetch events");
  const body = await res.json();
  if (!Array.isArray(body)) {
    throw new Error("Failed to fetch events");
  }
  return body;
}

/*
 * Tail-paginated read of a session's events (issue #404). The default
 * `fetchEvents` always ships the full transcript — fine for the
 * streaming/dismiss/approval refetches that need to rebuild the
 * persisted timeline, but the spinner added in #397 only papers over
 * the seconds-long wait for a 1000-turn conversation. Use this on
 * the initial open path so the user sees the bottom of the timeline
 * within ~250ms regardless of conversation length.
 *
 * Pass `before` to request the page that ends just before the named
 * event id (the client passes the oldest event id of its
 * currently-loaded page when the user scrolls up). The response is
 * **raw** (not deduped) — `dedupeUserMessageEvents` is an
 * adjacent-event operation, so the client stitches the new page
 * with its currently-loaded events to dedupe at the seam.
 */
export async function fetchEventsPage(
  projectId: string,
  sessionId: string,
  options: { limit: number; before?: string; worktreeId?: string; includeRemoved?: boolean }
): Promise<AgentEvent[]> {
  const params = new URLSearchParams();
  params.set("limit", String(options.limit));
  if (options.before) params.set("before", options.before);
  if (options.worktreeId) params.set("worktreeId", options.worktreeId);
  if (options.includeRemoved) params.set("includeRemoved", "true");
  const qs = params.toString();
  const url = `${BASE}/projects/${projectId}/sessions/${sessionId}/events?${qs}`;
  const res = await fetch(url);
  await throwIfNotOk(res, "Failed to fetch events page");
  const body = await res.json();
  if (!Array.isArray(body)) {
    throw new Error("Failed to fetch events page");
  }
  return body;
}

export async function stopSession(
  projectId: string,
  sessionId: string,
  worktreeId?: string
): Promise<{ submissionId?: string }> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/sessions/${sessionId}/stop${withWorktree(worktreeId)}`,
    { method: "POST" }
  );
  await throwIfNotOk(res, "Failed to stop session");
  return res.json();
}

type SteerSessionResult =
  | { disposition: "steered"; eventId: string; timestamp?: string }
  | { disposition: "queued"; message?: QueuedMessage };

export async function steerSession(
  projectId: string,
  sessionId: string,
  message: string,
  worktreeId?: string,
  queuedMessageId?: string
): Promise<SteerSessionResult> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/sessions/${sessionId}/steer${withWorktree(worktreeId)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message, queuedMessageId }),
    }
  );
  await throwIfNotOk(res, "Failed to steer session");
  return await res.json() as SteerSessionResult;
}

/** A message enqueued to run after the active turn completes (see issue #113). */
export interface QueuedMessage {
  submissionId?: string;
  id: string;
  origin?: "user" | "wake" | "goal" | "send" | "monitor";
  text: string;
  visibleText: string;
  provider: string;
  model: string;
  reasoningEffort?: ReasoningEffort;
  serviceTier?: "fast";
  mode: "default" | "plan";
  attachmentIds: string[];
  skillName?: string;
  /**
   * Optional ISO timestamp for deferred wakeups (issue #339). When
   * set, the wakes consumer holds the message until the wall clock
   * passes it. The floating bar reads the first delayed follow-up to
   * surface an in-progress delay in the session.
   */
  runAt?: string;
  createdAt: string;
}

export interface QueuedMessageInput extends Omit<QueuedMessage, "id" | "createdAt"> {
  /**
   * File/directory mentions from the composer's `@` picker (issue #312).
   * The orchestrator snapshots the chip stack at enqueue time and the
   * queue-replay effect re-sends it on the next turn so the resolved
   * mention block in the prompt matches what the user typed. Mirrors
   * the `mentions` query param on `startSession`.
   */
  mentions?: { path: string; type: "file" | "directory" }[];
  /**
   * Line-range selection chips from a diff-selection gesture
   * (issue #416). Same snapshot semantics as `mentions`: the
   * orchestrator carries the chip stack across run boundaries
   * so a queued turn replays the user's selection on the next
   * run, keeping the resolved prompt byte-identical to the
   * user's intent. Mirrors the `selections` query param on
   * `startSession`.
   */
  selections?: {
    path: string;
    ranges: { start: number; end: number }[];
    preview: string;
  }[];
}

export async function fetchSessionQueue(
  projectId: string,
  sessionId: string
): Promise<QueuedMessage[]> {
  return (await fetchQueueSnapshot(projectId, sessionId)).queue;
}

export async function fetchQueueSnapshot(projectId: string, sessionId: string, submissionId?: string) {
  const query = submissionId ? `?submissionId=${encodeURIComponent(submissionId)}` : "";
  const res = await fetch(
    `${BASE}/projects/${projectId}/sessions/${sessionId}/queue${query}`,
    { signal: AbortSignal.timeout(10_000) },
  );
  await throwIfNotOk(res, "Failed to fetch message queue");
  const body = (await res.json()) as { queue?: QueuedMessage[]; pending?: boolean; waiting?: boolean };
  return { ...body, queue: body.queue ?? [] };
}

export interface QueueReceipt {
  token?: string;
  message: QueuedMessage | null;
  existing?: QueuedMessage;
  waiting?: boolean;
}

export async function enqueueSessionMessage(
  projectId: string,
  sessionId: string,
  input: QueuedMessageInput & { voice?: boolean }
): Promise<QueueReceipt> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/sessions/${sessionId}/queue`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
      signal: input.voice ? AbortSignal.timeout(10000) : undefined,
    }
  );
  await throwIfNotOk(res, "Failed to enqueue message");
  // Null acknowledges an already accepted submission without re-adding a queue row.
  return res.json();
}

export async function removeSessionQueuedMessage(
  projectId: string,
  sessionId: string,
  messageId: string
): Promise<void> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/sessions/${sessionId}/queue/${messageId}`,
    { method: "DELETE" }
  );
  await throwIfNotOk(res, "Failed to remove queued message");
}

export async function stopSessionMonitor(monitorId: string): Promise<void> {
  const res = await fetch(`${BASE}/sessions/monitors/${monitorId}`, { method: "DELETE" });
  await throwIfNotOk(res, "Failed to stop monitor");
}

// --- Monitors (issue #339) ----------------------------------------------
//
// A monitor is a long-lived child process per session whose stdout
// streams into the session event log (see `server/lib/monitors.ts`).
// The floating bar reads the session list to surface watches in
// the current session. Stop / start are out of scope for the bar
// (issue #339 review); they live in dedicated surfaces.

export interface Monitor {
  id: string;
  sessionId: string;
  worktreePath: string;
  description: string;
  command: string;
  persistent: boolean;
  /** Epoch ms; `null` for persistent monitors with no deadline. */
  deadlineAt: number | null;
  startedAt: string;
  status: "running" | "exited";
  /** Number of stdout lines captured so far. */
  lineCount: number;
  /** Pattern string used to re-inject matching lines as user turns; `null` when unset. */
  onLinePattern: string | null;
}

/**
 * List every retained monitor on a session. Uses the per-session mirror
 * route (`/api/sessions/:sessionId/monitors`) so the floating bar
 * doesn't need a project id — the relationship rows already carry
 * that for the current session but the monitor surface is symmetric.
 *
 * Returns an empty list on a 404 so a server hiccup doesn't crash the
 * panel; real errors propagate so they show up in logs.
 */
export async function listSessionMonitors(
  sessionId: string
): Promise<Monitor[]> {
  const res = await fetch(`${BASE}/sessions/${sessionId}/monitors`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 404) return [];
  await throwIfNotOk(res, "Failed to fetch monitors");
  const body = (await res.json()) as { monitors?: Monitor[] };
  return body.monitors ?? [];
}

export async function submitSessionUserInput(
  projectId: string,
  sessionId: string,
  answers: Record<string, string | string[]>,
  worktreeId?: string
): Promise<{ resumeMessage?: string; resumeMode?: "default" | "plan" }> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/sessions/${sessionId}/user-input${withWorktree(worktreeId)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ answers }),
    }
  );

  await throwIfNotOk(res, "Failed to submit user input");

  return (await res.json()) as { resumeMessage?: string; resumeMode?: "default" | "plan" };
}

export type ToolApprovalDecision = "allow_once" | "always_allow" | "deny";

/**
 * Answer a pending Claude tool-approval prompt. The decision is written to the
 * still-running process's control channel; the run continues on the same SSE
 * stream rather than resuming a new turn.
 */
export async function submitToolApproval(
  projectId: string,
  sessionId: string,
  requestId: string,
  decision: ToolApprovalDecision,
  worktreeId?: string
): Promise<void> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/sessions/${sessionId}/tool-approval${withWorktree(worktreeId)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId, decision }),
    }
  );

  await throwIfNotOk(res, "Failed to submit approval");
}

export async function dismissSessionUserInput(
  projectId: string,
  sessionId: string,
  worktreeId?: string
): Promise<void> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/sessions/${sessionId}/user-input/dismiss${withWorktree(worktreeId)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    }
  );

  await throwIfNotOk(res, "Failed to dismiss user input");
}

export interface ModelCapabilities {
  images: boolean;
  files: boolean;
}

export interface Model {
  id: string;
  name: string;
  provider: string;
  size: string;
  group?: string;
  contextWindowTokens?: number;
  capabilities?: ModelCapabilities;
}

export type ReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh";

export type ServiceTier = "fast" | "flex";

export interface ProviderFieldStatus {
  id: string;
  label: string;
  configured: boolean;
  hint: string | null;
  secret: boolean;
}

export interface ProviderStatus {
  id: string;
  name: string;
  /**
   * When true, the provider exposes a single field and the legacy shape
   * (one key per provider) applies. The Cloudflare provider is the
   * canonical multi-field provider; the UI renders one row per field
   * when `singleField` is false.
   */
  singleField: boolean;
  fields: ProviderFieldStatus[];
}

export interface AgentProviderInfo {
  id: string;
  name: string;
}

export async function fetchAgentProviders(): Promise<AgentProviderInfo[]> {
  const res = await fetch(`${BASE}/agent-providers`);
  await throwIfNotOk(res, "Failed to fetch agent providers");
  return res.json();
}

export type SkillScope =
  | "unified"
  | "user"
  | "system"
  | "repo"
  | "controller";

export interface AgentSkill {
  name: string;
  description: string;
  path: string;
  scope: SkillScope;
}

export async function fetchAgentSkills(
  providerId: string,
  cwd: string
): Promise<AgentSkill[]> {
  const params = new URLSearchParams();
  if (cwd) params.set("cwd", cwd);
  const qs = params.toString();
  const res = await fetch(
    `${BASE}/agents/${encodeURIComponent(providerId)}/skills${qs ? `?${qs}` : ""}`
  );
  await throwIfNotOk(res, "Failed to fetch skills");
  const body = (await res.json()) as { skills?: unknown };
  if (!body || !Array.isArray(body.skills)) return [];
  return body.skills.filter(
    (entry): entry is AgentSkill =>
      Boolean(entry) &&
      typeof (entry as AgentSkill).name === "string" &&
      typeof (entry as AgentSkill).description === "string" &&
      typeof (entry as AgentSkill).path === "string" &&
      typeof (entry as AgentSkill).scope === "string"
  );
}

export interface UnifiedSkillInput {
  name: string;
  description: string;
  body: string;
}

export type UnifiedSkill = AgentSkill & { scope: "unified" };

export async function fetchUnifiedSkills(): Promise<UnifiedSkill[]> {
  const res = await fetch(`${BASE}/unified-skills`);
  await throwIfNotOk(res, "Failed to fetch unified skills");
  const body = (await res.json()) as { skills?: unknown };
  if (!body || !Array.isArray(body.skills)) return [];
  return body.skills.filter(
    (entry): entry is UnifiedSkill =>
      Boolean(entry) &&
      typeof (entry as UnifiedSkill).name === "string" &&
      typeof (entry as UnifiedSkill).description === "string" &&
      typeof (entry as UnifiedSkill).path === "string" &&
      (entry as UnifiedSkill).scope === "unified"
  );
}

export async function fetchUnifiedSkill(name: string): Promise<{ metadata: UnifiedSkill; body: string }> {
  const res = await fetch(`${BASE}/unified-skills/${encodeURIComponent(name)}`);
  await throwIfNotOk(res, "Failed to fetch unified skill");
  return res.json();
}

export async function createUnifiedSkill(
  input: UnifiedSkillInput
): Promise<UnifiedSkill> {
  const res = await fetch(`${BASE}/unified-skills`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  await throwIfNotOk(res, "Failed to create unified skill");
  return res.json();
}

export async function updateUnifiedSkill(
  name: string,
  input: UnifiedSkillInput
): Promise<UnifiedSkill> {
  const res = await fetch(`${BASE}/unified-skills/${encodeURIComponent(name)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  await throwIfNotOk(res, "Failed to update unified skill");
  return res.json();
}

export async function deleteUnifiedSkill(name: string): Promise<void> {
  const res = await fetch(`${BASE}/unified-skills/${encodeURIComponent(name)}`, {
    method: "DELETE",
  });
  await throwIfNotOk(res, "Failed to delete unified skill");
}

// --- Memory (issue #350) ---

export type MemoryScope = "global" | "project";

export interface MemoryEntry {
  slug: string;
  scope: MemoryScope;
  projectId?: string;
  preview: string;
  mtimeMs: number;
}

export interface MemoryNoteResponse {
  entry: MemoryEntry;
  content: string;
}

export interface MemoryListResponse {
  entries: MemoryEntry[];
  pinned?: string;
}

export interface MemorySearchHit {
  slug: string;
  scope: MemoryScope;
  projectId?: string;
  preview: string;
}

function memoryScopeQuery(scope: MemoryScope, projectId?: string): string {
  const params = new URLSearchParams();
  params.set("scope", scope);
  if (projectId) params.set("projectId", projectId);
  return params.toString();
}

export async function fetchMemoryNotes(args: {
  scope: MemoryScope;
  projectId?: string;
  includePinned?: boolean;
}): Promise<MemoryListResponse> {
  const params = new URLSearchParams();
  params.set("scope", args.scope);
  if (args.projectId) params.set("projectId", args.projectId);
  if (args.includePinned) params.set("includePinned", "1");
  const res = await fetch(`${BASE}/memory?${params.toString()}`);
  await throwIfNotOk(res, "Failed to fetch memory notes");
  return res.json();
}

export async function fetchMemoryNote(args: {
  scope: MemoryScope;
  slug: string;
  projectId?: string;
}): Promise<MemoryNoteResponse> {
  const res = await fetch(
    `${BASE}/memory/${args.scope}/${encodeURIComponent(args.slug)}?${memoryScopeQuery(args.scope, args.projectId)}`
  );
  await throwIfNotOk(res, "Failed to fetch memory note");
  return res.json();
}

export async function writeMemoryNote(args: {
  scope: MemoryScope;
  slug: string;
  content: string;
  projectId?: string;
}): Promise<void> {
  const res = await fetch(
    `${BASE}/memory/${args.scope}/${encodeURIComponent(args.slug)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: args.content,
        ...(args.projectId ? { projectId: args.projectId } : {}),
      }),
    }
  );
  await throwIfNotOk(res, "Failed to write memory note");
}

export async function deleteMemoryNote(args: {
  scope: MemoryScope;
  slug: string;
  projectId?: string;
}): Promise<void> {
  const res = await fetch(
    `${BASE}/memory/${args.scope}/${encodeURIComponent(args.slug)}?${memoryScopeQuery(args.scope, args.projectId)}`,
    { method: "DELETE" }
  );
  await throwIfNotOk(res, "Failed to delete memory note");
}

export async function fetchPinnedMemory(args: {
  scope: MemoryScope;
  projectId?: string;
}): Promise<string> {
  const res = await fetch(
    `${BASE}/memory/${args.scope}/pinned?${memoryScopeQuery(args.scope, args.projectId)}`
  );
  await throwIfNotOk(res, "Failed to fetch pinned memory");
  const body = (await res.json()) as { content?: string };
  return typeof body.content === "string" ? body.content : "";
}

export async function writePinnedMemory(args: {
  scope: MemoryScope;
  content: string;
  projectId?: string;
}): Promise<void> {
  const res = await fetch(`${BASE}/memory/${args.scope}/pinned`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      content: args.content,
      ...(args.projectId ? { projectId: args.projectId } : {}),
    }),
  });
  await throwIfNotOk(res, "Failed to write pinned memory");
}

export async function searchMemory(args: {
  scope: MemoryScope;
  query: string;
  projectId?: string;
  limit?: number;
}): Promise<MemorySearchHit[]> {
  const params = new URLSearchParams();
  params.set("scope", args.scope);
  params.set("query", args.query);
  if (args.projectId) params.set("projectId", args.projectId);
  if (args.limit != null) params.set("limit", String(args.limit));
  const res = await fetch(`${BASE}/memory/${args.scope}/search?${params.toString()}`);
  await throwIfNotOk(res, "Failed to search memory");
  const body = (await res.json()) as { results?: MemorySearchHit[] };
  return Array.isArray(body.results) ? body.results : [];
}

export type ImportableSkillScope = "user" | "system" | "repo";

export interface ImportableSkill {
  name: string;
  description: string;
  providerId: string;
  scope: ImportableSkillScope;
  sourcePath: string;
  projectPath: string | null;
}

export async function fetchImportableSkills(): Promise<ImportableSkill[]> {
  const res = await fetch(`${BASE}/unified-skills/import/discover`);
  await throwIfNotOk(res, "Failed to discover importable skills");
  const body = (await res.json()) as { skills?: unknown };
  if (!body || !Array.isArray(body.skills)) return [];
  return body.skills.filter(
    (entry): entry is ImportableSkill =>
      Boolean(entry) &&
      typeof (entry as ImportableSkill).name === "string" &&
      typeof (entry as ImportableSkill).providerId === "string" &&
      typeof (entry as ImportableSkill).sourcePath === "string" &&
      (entry as ImportableSkill).scope !== undefined
  );
}

export type SkillImportStatus = "imported" | "skipped" | "error";

export interface SkillImportResult {
  providerId: string;
  scope: ImportableSkillScope;
  name: string;
  status: SkillImportStatus;
  reason?: string;
  metadata?: UnifiedSkill;
}

export interface SkillImportRequest {
  selections: Array<{
    providerId: string;
    sourcePath: string;
    scope: ImportableSkillScope;
    overwrite?: boolean;
  }>;
}

export async function importUnifiedSkills(
  request: SkillImportRequest
): Promise<{ results: SkillImportResult[] }> {
  const res = await fetch(`${BASE}/unified-skills/import`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
  });
  await throwIfNotOk(res, "Failed to import skills");
  return res.json();
}

export interface AgentStatus {
  id: string;
  name: string;
  command: string;
  installed: boolean;
  enabled: boolean;
  resolvedPath: string | null;
  version: string | null;
  defaultModel: string | null;
  autoApprove: boolean;
}

export async function fetchAgents(): Promise<AgentStatus[]> {
  const res = await fetch(`${BASE}/agents`);
  await throwIfNotOk(res, "Failed to fetch agents");
  return res.json();
}

export async function updateAgent(
  agentId: string,
  patch: {
    enabled?: boolean;
    path?: string | null;
    defaultModel?: string | null;
    autoApprove?: boolean;
  }
): Promise<AgentStatus> {
  const res = await fetch(`${BASE}/agents/${agentId}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  await throwIfNotOk(res, "Failed to update agent");
  return res.json();
}

export async function fetchModels(agent?: string): Promise<Model[]> {
  const params = agent ? `?agent=${encodeURIComponent(agent)}` : "";
  const res = await fetch(`${BASE}/models${params}`);
  await throwIfNotOk(res, "Failed to fetch models");
  return res.json();
}

export async function fetchProviders(): Promise<ProviderStatus[]> {
  const res = await fetch(`${BASE}/api-keys`);
  await throwIfNotOk(res, "Failed to fetch providers");
  return res.json();
}

export async function deleteProviderKey(providerId: string): Promise<void> {
  await deleteProviderField(providerId, "apiToken");
}

/**
 * Set a single field on a provider. Multi-field providers (e.g. Cloudflare)
 * expose one field per editable value: `accountId`, `apiToken`,
 * `aiGatewayId`. Single-field providers expose the implicit `apiToken` field.
 */
export async function setProviderField(
  providerId: string,
  fieldId: string,
  value: string
): Promise<void> {
  const res = await fetch(
    `${BASE}/api-keys/${encodeURIComponent(providerId)}/${encodeURIComponent(fieldId)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value }),
    }
  );
  await throwIfNotOk(res, "Failed to save field");
}

/** Remove a single field on a provider. */
export async function deleteProviderField(
  providerId: string,
  fieldId: string
): Promise<void> {
  const res = await fetch(
    `${BASE}/api-keys/${encodeURIComponent(providerId)}/${encodeURIComponent(fieldId)}`,
    { method: "DELETE" }
  );
  await throwIfNotOk(res, "Failed to delete field");
}

// --- Integrations (issue #130) ---

// A connection is two orthogonal axes: a transport (how we reach the backend)
// and an auth mode (how a credential is acquired and attached). They compose,
// so any transport works with any auth mode.
export type ConnectionMode = "mcp" | "openapi" | "rest" | "graphql" | "cli";

// Auth is an AND-set of scheme instances. Each scheme is two orthogonal pieces:
// an acquisition (how the credential value is produced) and an attachment
// (where the value is placed). An API token, a Trello query key, and an OAuth
// access token differ only in acquisition; most attach the same way.
export type Acquisition =
  | "static"
  | "basic"
  | "oauth"
  | "oauth_client_credentials"
  | "oauth_dynamic"
  | "cloud"
  | "hmac"
  | "mtls";

export interface Attachment {
  kind: "header" | "query";
  name: string;
  prefix?: string;
}

export interface TransportConfig {
  mode: ConnectionMode;
  config: Record<string, string>;
  // Constant non-secret headers applied to every request (e.g. Notion-Version).
  headers: Record<string, string>;
  // Constant non-secret query params applied to every request (e.g. api-version).
  query: Record<string, string>;
}

// State of a credential Controller acquires on the user's behalf (OAuth, STS).
// Acquisition is not implemented yet, so schemes start "none".
export interface AcquiredState {
  status: "none" | "connected" | "expired";
  expiresAt?: string;
}

export interface AuthScheme {
  id: string;
  acquisition: Acquisition;
  attachment?: Attachment;
  config: Record<string, string>;
  // Whether a secret value is stored; the value itself never leaves the server.
  hasSecret: boolean;
  acquired?: AcquiredState;
}

export interface AuthConfig {
  schemes: AuthScheme[];
}

export interface IntegrationConnection {
  id: string;
  name: string;
  enabled: boolean;
  transport: TransportConfig;
  auth: AuthConfig;
  createdAt: string;
  updatedAt: string;
}

export interface AuthSchemeInput {
  id?: string;
  acquisition: Acquisition;
  attachment?: Attachment;
  config?: Record<string, string>;
  // undefined = keep stored secret; "" = clear it; non-empty = set it.
  secret?: string;
}

export interface ConnectionInput {
  name: string;
  enabled?: boolean;
  transport: {
    mode: ConnectionMode;
    config?: Record<string, string>;
    headers?: Record<string, string>;
    query?: Record<string, string>;
  };
  auth: { schemes: AuthSchemeInput[] };
}

// Auth scheme set derived from an OpenAPI spec's securitySchemes/security.
export interface DerivedScheme {
  acquisition: Acquisition;
  attachment?: Attachment;
  config: Record<string, string>;
  label: string;
}

export interface SchemeAlternative {
  schemes: DerivedScheme[];
}

export interface OpenApiAuthInfo {
  title?: string;
  baseUrl?: string;
  alternatives: SchemeAlternative[];
  unsupported: string[];
}

export async function fetchConnections(): Promise<IntegrationConnection[]> {
  const res = await fetch(`${BASE}/integrations`);
  await throwIfNotOk(res, "Failed to fetch integrations");
  return res.json();
}

export async function createConnection(
  input: ConnectionInput
): Promise<IntegrationConnection> {
  const res = await fetch(`${BASE}/integrations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  await throwIfNotOk(res, "Failed to create integration");
  return res.json();
}

export async function updateConnection(
  id: string,
  patch: Partial<ConnectionInput>
): Promise<IntegrationConnection> {
  const res = await fetch(`${BASE}/integrations/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  await throwIfNotOk(res, "Failed to update integration");
  return res.json();
}

export async function deleteConnection(id: string): Promise<void> {
  const res = await fetch(`${BASE}/integrations/${id}`, { method: "DELETE" });
  await throwIfNotOk(res, "Failed to delete integration");
}

export async function inspectOpenApiSpec(specUrl: string): Promise<OpenApiAuthInfo> {
  const res = await fetch(`${BASE}/integrations/openapi/inspect`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ specUrl }),
  });
  await throwIfNotOk(res, "Failed to inspect spec");
  return res.json();
}

export interface OAuthDynamicStatus {
  status: "none" | "connected" | "expired";
  expiresAt?: string;
}

/**
 * Kick off the OAuth (dynamic / MCP) acquisition for a scheme (issue #280).
 * The server discovers the AS, registers a client, opens the user's browser
 * to the auth URL, captures the redirect, and stores the resulting tokens.
 * The call blocks until the user finishes the browser flow (or it times
 * out) so the form can show a single spinner.
 */
export async function acquireOAuthDynamic(
  connectionId: string,
  schemeId: string
): Promise<OAuthDynamicStatus> {
  const res = await fetch(
    `${BASE}/integrations/${encodeURIComponent(connectionId)}/schemes/${encodeURIComponent(schemeId)}/acquire`,
    { method: "POST" }
  );
  await throwIfNotOk(res, "Failed to start OAuth acquisition");
  const json = (await res.json()) as { ok: true; status: OAuthDynamicStatus };
  return json.status;
}

export async function fetchOAuthDynamicStatus(
  connectionId: string,
  schemeId: string
): Promise<OAuthDynamicStatus> {
  const res = await fetch(
    `${BASE}/integrations/${encodeURIComponent(connectionId)}/schemes/${encodeURIComponent(schemeId)}/status`
  );
  await throwIfNotOk(res, "Failed to fetch scheme status");
  return res.json();
}

export async function disconnectOAuthDynamic(
  connectionId: string,
  schemeId: string
): Promise<void> {
  const res = await fetch(
    `${BASE}/integrations/${encodeURIComponent(connectionId)}/schemes/${encodeURIComponent(schemeId)}/acquire`,
    { method: "DELETE" }
  );
  await throwIfNotOk(res, "Failed to disconnect scheme");
}

export function startSession(
  projectId: string,
  message: string,
  options?: {
    resumeSessionId?: string;
    model?: string;
    reasoningEffort?: ReasoningEffort;
    serviceTier?: ServiceTier;
    provider?: string;
    mode?: "default" | "plan";
    worktreeId?: string;
    attachmentIds?: string[];
    /**
     * Repo-relative paths the user referenced with `@` in the composer
     * (issue #312). The backend resolves each path against the active
     * worktree, reads a preview, and prepends a deterministic
     * `<mentions>...</mentions>` block to the agent prompt so two runs
     * that mention the same files produce identical prompts.
     */
    mentions?: { path: string; type: "file" | "directory" }[];
    /**
     * Line-range selection chips seeded from a diff (issue #416).
     * Each chip is `{ path, ranges, preview }`; the resolver inlines
     * the preview under a `### Selection: path:start-end` header so
     * the agent can refer back to a specific span. Wire format
     * matches the SSE handler's `selections` query param.
     */
    selections?: {
      path: string;
      ranges: { start: number; end: number }[];
      preview: string;
    }[];
    skillName?: string;
    /**
     * Per-session agent-inactivity timeout in ms (issue #386). When
     * the session is expected to run a long synchronous tool call
     * (e.g. `gh pr checks --watch` waiting on CI), the client can
     * extend the watchdog window above the 5-minute default here.
     * Forwarded on the `agentInactivityTimeoutMs` query param; the
     * server persists it on the session file so resume / follow-up
     * turns re-use it without re-supplying.
     */
    agentInactivityTimeoutMs?: number;
  }
): EventSource {
  const params = new URLSearchParams({ message });
  if (options?.resumeSessionId) params.set("resumeSessionId", options.resumeSessionId);
  if (options?.model != null) params.set("model", options.model);
  if (options?.reasoningEffort) params.set("reasoningEffort", options.reasoningEffort);
  if (options?.serviceTier) params.set("serviceTier", options.serviceTier);
  if (options?.provider) params.set("provider", options.provider);
  if (options?.mode) params.set("mode", options.mode);
  if (options?.worktreeId) params.set("worktreeId", options.worktreeId);
  if (options?.attachmentIds?.length) {
    params.set("attachmentIds", options.attachmentIds.join(","));
  }
  if (options?.mentions?.length) {
    // The backend re-checks every path against the worktree root before
    // reading it, so this list is a hint, not an authorization. The
    // serialised form is `path|type,path|type,…` so a single comma-
    // separated query param carries both fields without a second round
    // trip. Reorder-preserving: the backend sorts by request order so
    // the mention block in the prompt matches the chip order in the
    // composer.
    const encoded = options.mentions
      .map((mention) => `${mention.path}|${mention.type}`)
      .join(",");
    params.set("mentions", encoded);
  }
  if (options?.selections?.length) {
    // Wire format shared with the headless POST endpoint and the
    // queue-replay path (issue #416): `encodeSelectionsWire` emits
    // `encodeURIComponent(token)|previewBase64` entries joined by
    // commas, so a multi-range token (`a.ts:42,57,61-65`) survives
    // the decoder's comma split. The preview is UTF-8-encoded via
    // TextEncoder before `btoa` because `btoa` alone throws on
    // non-Latin-1 input.
    const encoded = encodeSelectionsWire(options.selections, (text) => {
      let binary = "";
      for (const byte of new TextEncoder().encode(text)) {
        binary += String.fromCharCode(byte);
      }
      return btoa(binary);
    });
    if (encoded) params.set("selections", encoded);
  }
  if (options?.skillName) params.set("skillName", options.skillName);
  if (
    typeof options?.agentInactivityTimeoutMs === "number" &&
    Number.isFinite(options.agentInactivityTimeoutMs) &&
    options.agentInactivityTimeoutMs > 0
  ) {
    params.set(
      "agentInactivityTimeoutMs",
      String(options.agentInactivityTimeoutMs)
    );
  }
  return new EventSource(
    `${BASE}/projects/${projectId}/sessions/stream?${params}`
  );
}

/**
 * Subscribe to project-scoped lifecycle events (issue #210).
 *
 * Returns the raw `EventSource` so callers can `.close()` it. The
 * server emits heartbeats as `: ping` comment lines; the browser's
 * `EventSource` ignores those, but a stalled connection will trigger
 * the standard `error` event, which the app shell uses to retry with
 * backoff.
 */
export function subscribeProjectEvents(
  projectId: string,
  onEvent: (event: ProjectEvent) => void
): EventSource {
  const source = new EventSource(
    `${BASE}/projects/${projectId}/events`
  );
  source.addEventListener("message", (ev: MessageEvent) => {
    try {
      const parsed = JSON.parse(ev.data) as ProjectEvent;
      onEvent(parsed);
    } catch {
      // Ignore malformed payloads — the server is the source of truth
      // and a refetch will reconcile.
    }
  });
  return source;
}

/**
 * Branch an existing session into a brand-new one (issue #382).
 *
 * Pass `upToEventId` to branch from a specific response rather than
 * from the end of the conversation — the copied transcript stops
 * there.
 *
 * The server responds synchronously: no agent is spawned, no turn
 * runs. The new session's events file is seeded with the source's
 * transcript plus a `[/branch: …]` breadcrumb, and its composer
 * pickers are unlocked so the caller can pick a different agent or
 * model for the first turn. That first turn goes through the regular
 * `startSession` flow; the server starts a fresh provider thread and
 * feeds it the seeded transcript.
 */
export async function branchSession(
  projectId: string,
  sourceSessionId: string,
  options?: {
    /** Cut the copied transcript after this event (inclusive), so
     *  branching from an earlier response yields a session that ends
     *  there. Omit to copy the whole conversation. */
    upToEventId?: string;
    /** Defaults to the source's worktree. */
    worktreeId?: string;
    /** Defaults to "Branch of <sourceTitle>". */
    title?: string;
    /** Link a continuation to its source as a child conversation. */
    linkAsChild?: boolean;
  }
): Promise<{ sessionId: string; url: string }> {
  const res = await fetch(`${BASE}/projects/${projectId}/sessions/branch`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      sourceSessionId,
      ...(options?.upToEventId ? { upToEventId: options.upToEventId } : {}),
      ...(options?.worktreeId ? { worktreeId: options.worktreeId } : {}),
      ...(options?.title ? { title: options.title } : {}),
      ...(options?.linkAsChild ? { linkAsChild: true } : {}),
    }),
  });
  await throwIfNotOk(res, "Failed to branch session");
  return (await res.json()) as { sessionId: string; url: string };
}

export async function uploadSessionAttachments(
  projectId: string,
  attachments: PendingAttachmentUpload[],
  worktreeId?: string
): Promise<SessionAttachment[]> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/attachments${withWorktree(worktreeId)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ attachments }),
    }
  );
  await throwIfNotOk(res, "Failed to upload attachments");
  const body = (await res.json()) as { attachments?: SessionAttachment[] };
  return body.attachments ?? [];
}

export async function fetchBranches(
  projectId: string
): Promise<{ branches: string[]; head: string | null; defaultBranch: string | null }> {
  const res = await fetch(`${BASE}/projects/${projectId}/branches`);
  await throwIfNotOk(res, "Failed to fetch branches");
  return res.json();
}

export async function fetchGitDiff(
  projectId: string,
  worktreeId?: string,
  signal?: AbortSignal,
): Promise<{ diff: string }> {
  const params = worktreeId ? `?worktreeId=${encodeURIComponent(worktreeId)}` : "";
  const res = await fetch(`${BASE}/projects/${projectId}/git/diff${params}`, { signal });
  await throwIfNotOk(res, "Failed to fetch diff");
  return res.json();
}

export async function fetchBranchDiff(
  projectId: string,
  worktreeId?: string,
  signal?: AbortSignal,
): Promise<{ diff: string }> {
  const params = worktreeId ? `?worktreeId=${encodeURIComponent(worktreeId)}` : "";
  const res = await fetch(`${BASE}/projects/${projectId}/git/branch-diff${params}`, { signal });
  await throwIfNotOk(res, "Failed to fetch branch diff");
  return res.json();
}

/**
 * Read-only PR metadata for the worktree's current branch (issue #387).
 *
 * `pr: null` is the normal "no PR for this branch" response — the
 * panel hides itself entirely. `error` is only set for install / auth
 * failure modes the client may want to log.
 */
export async function fetchPullRequest(
  projectId: string,
  worktreeId?: string
): Promise<PrResponse> {
  const params = worktreeId ? `?worktreeId=${encodeURIComponent(worktreeId)}` : "";
  const res = await fetch(`${BASE}/projects/${projectId}/git/pr${params}`);
  await throwIfNotOk(res, "Failed to fetch pull request");
  return res.json();
}

export async function fetchWorktrees(
  projectId: string,
  options: { includeRemoved?: boolean } = {}
): Promise<Worktree[]> {
  // `?includeRemoved=1` is the archive-view escape hatch — the
  // default response hides removed rows so the normal sidebar can
  // never accidentally render one. Callers that want the full
  // registry (the dedicated archive view, the worktree-create
  // collision check) opt in explicitly.
  const query = options.includeRemoved ? "?includeRemoved=1" : "";
  const res = await fetch(`${BASE}/projects/${projectId}/worktrees${query}`);
  await throwIfNotOk(res, "Failed to fetch worktrees");
  return res.json();
}

export async function fetchTerminalTabs(
  projectId: string,
  worktreeId?: string
): Promise<TerminalTab[]> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/terminal-tabs${withWorktree(worktreeId)}`
  );
  await throwIfNotOk(res, "Failed to fetch terminal tabs");
  const body = (await res.json()) as { tabs?: unknown };
  return Array.isArray(body.tabs) ? (body.tabs as TerminalTab[]) : [];
}

export async function updateTerminalTabs(
  projectId: string,
  tabs: TerminalTab[],
  worktreeId?: string,
  options?: { removeTerminalId?: string }
): Promise<TerminalTab[]> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/terminal-tabs${withWorktree(worktreeId)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tabs, removeTerminalId: options?.removeTerminalId }),
    }
  );
  await throwIfNotOk(res, "Failed to update terminal tabs");
  const body = (await res.json()) as { tabs?: unknown };
  return Array.isArray(body.tabs) ? (body.tabs as TerminalTab[]) : tabs;
}

export async function runProjectScript(
  projectId: string,
  worktreeId?: string
): Promise<{ terminalId: string; tabs: TerminalTab[] }> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/run-script${withWorktree(worktreeId)}`,
    { method: "POST" }
  );
  await throwIfNotOk(res, "Failed to run project script");
  const body = (await res.json()) as { terminalId?: unknown; tabs?: unknown };
  if (typeof body.terminalId !== "string" || !Array.isArray(body.tabs)) {
    throw new Error("Failed to run project script");
  }
  return { terminalId: body.terminalId, tabs: body.tabs as TerminalTab[] };
}

/** Interrupt the worktree's running run.sh terminals; their tabs stay open. */
export async function stopProjectScript(
  projectId: string,
  worktreeId?: string
): Promise<{ stoppedTerminalIds: string[] }> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/stop-run-script${withWorktree(worktreeId)}`,
    { method: "POST" }
  );
  await throwIfNotOk(res, "Failed to stop project script");
  return res.json();
}

export async function fetchSourceFile(
  projectId: string,
  filePath: string,
  worktreeId?: string
): Promise<SourceFile> {
  const params = new URLSearchParams({ path: filePath });
  const query = withWorktree(worktreeId, params);
  const res = await fetch(`${BASE}/projects/${projectId}/source${query}`);
  await throwIfNotOk(res, "Failed to open source file");
  return res.json();
}

export interface SavedSourceFile extends SourceFile {
  savedAt: string;
}

/*
 * Save the contents of a file inside the active worktree. Mirrors
 * `fetchSourceFile` on the server side — the same path-safety rules
 * apply (realpath against the project + worktree roots). The Files
 * tab uses this from the in-experience editor; see
 * `SourceViewerPanel` in `client/src/pages/SessionView.tsx`.
 *
 * `baseMtime` is the mtime the client captured at open time. When
 * supplied, the server compares it to the on-disk mtime and
 * returns 412 if they disagree (Codex P1 review, PR #422) — that
 * way a concurrent external write isn't silently clobbered.
 * Omit it to opt out of the check (back-compat for older callers
 * and for brand-new files that have no previous revision).
 *
 * On 412 the server response includes the *current* on-disk
 * mtime; we surface that as a `SourceFileConflictError` so the
 * editor can offer a Reload action with the freshest bytes.
 */
export class SourceFileConflictError extends Error {
  readonly currentMtime: string | undefined;
  constructor(message: string, currentMtime: string | undefined) {
    super(message);
    this.name = "SourceFileConflictError";
    this.currentMtime = currentMtime;
  }
}

// A PUT can outlive the editor that started it. Use a distinct token even
// when two editors save the same canonical absolute path.
const pendingSourceSaves = new Set<{ path: string }>();

export function hasPendingSourceSave(root: string): boolean {
  for (const save of pendingSourceSaves) {
    if (includesPath(root, save.path)) return true;
  }
  return false;
}

export async function saveSourceFile(
  projectId: string,
  filePath: string,
  content: string,
  worktreeId?: string,
  baseMtime?: string
): Promise<SavedSourceFile> {
  const save = { path: filePath };
  pendingSourceSaves.add(save);
  try {
    const params = new URLSearchParams({ path: filePath });
    const query = withWorktree(worktreeId, params);
    const body: { content: string; baseMtime?: string } = { content };
    if (baseMtime) body.baseMtime = baseMtime;
    const res = await fetch(`${BASE}/projects/${projectId}/source${query}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.status === 412) {
      // Don't run the generic `throwIfNotOk` path — we want to
      // preserve the structured `currentMtime` field for the
      // editor's Reload action. Fall back to the raw body if the
      // JSON parse fails so the error message is still useful.
      const conflictBody = await res
        .clone()
        .json()
        .catch(() => null) as { error?: unknown; currentMtime?: unknown } | null;
      const message =
        (typeof conflictBody?.error === "string" && conflictBody.error) ||
        "File changed on disk";
      const currentMtime =
        typeof conflictBody?.currentMtime === "string"
          ? conflictBody.currentMtime
          : undefined;
      throw new SourceFileConflictError(message, currentMtime);
    }
    await throwIfNotOk(res, "Failed to save source file");
    return await res.json();
  } finally {
    pendingSourceSaves.delete(save);
  }
}

export class PartialDeleteError extends Error {}

export async function mutateSourceEntry(
  projectId: string,
  operation: "create" | "rename" | "delete",
  entry: { directory: string; name: string; newName?: string; type: SourceDirectoryEntry["type"] },
  worktreeId: string | undefined,
  invalidateIndex: (projectId: string, worktreeId: string | undefined) => void,
): Promise<SourceDirectoryEntry | null> {
  const method = { create: "POST", rename: "PATCH", delete: "DELETE" }[operation];
  const res = await fetch(`${BASE}/projects/${projectId}/files${withWorktree(worktreeId)}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(entry),
  });
  if (operation === "delete" && res.status === 409) {
    const body = await res.clone().json().catch(() => null);
    if (body?.code === "PARTIAL_DELETE") {
      invalidateIndex(projectId, worktreeId);
      throw new PartialDeleteError(body.error);
    }
  }
  await throwIfNotOk(res, `Failed to ${operation} ${entry.type === "directory" ? "folder" : "file"}`);
  invalidateIndex(projectId, worktreeId);
  return operation === "delete" ? null : res.json();
}

export async function fetchSourceDirectory(
  projectId: string,
  dirPath?: string,
  worktreeId?: string,
  options?: { missingAsEmpty?: boolean }
): Promise<SourceDirectoryEntry[]> {
  const params = new URLSearchParams();
  if (dirPath) params.set("path", dirPath);
  const query = withWorktree(worktreeId, params);
  const res = await fetch(`${BASE}/projects/${projectId}/files${query}`);
  if (res.status === 404 && options?.missingAsEmpty) return [];
  await throwIfNotOk(res, "Failed to list files");
  const body = (await res.json()) as { entries?: unknown };
  const raw = Array.isArray(body.entries) ? (body.entries as SourceDirectoryEntry[]) : [];
  // Apply the client-side skip list (issue #313). See
  // `client/src/lib/file-excludes.ts` for the rationale. The server
  // still returns every entry — filtering here keeps the
  // `SourceDirectoryEntry` shape unchanged and makes it trivial to
  // swap in a server-side filter later without touching consumers.
  return raw.filter((entry) => {
    if (entry.type !== "directory") return true;
    return !shouldExcludeDirectory(entry.name);
  });
}

/**
 * Recursive file/directory walk for the `@`-mention picker (issue #312).
 * Returns a flat list of every path under the active worktree (subject
 * to the server's depth/limit caps and its denylist of directories
 * that should never be mentioned — `node_modules`, `.git`, build
 * artifacts, …). The list is then fuzzy-matched client-side so the
 * picker can rank candidates as the user types.
 *
 * The walk is bounded: the server caps depth (default 8, max 32) and
 * node count (default 2000, max 20000), and returns a `truncated`
 * flag when the cap is hit. Callers should surface the truncation as
 * a hint in the picker rather than a hard error.
 */
export async function fetchSourceIndex(
  projectId: string,
  worktreeId?: string,
  options?: { depth?: number; limit?: number }
): Promise<{ entries: SourceDirectoryEntry[]; truncated: boolean }> {
  const params = new URLSearchParams();
  if (options?.depth) params.set("depth", String(options.depth));
  if (options?.limit) params.set("limit", String(options.limit));
  const query = withWorktree(worktreeId, params);
  const res = await fetch(`${BASE}/projects/${projectId}/file-index${query}`);
  await throwIfNotOk(res, "Failed to index files");
  const body = (await res.json()) as { entries?: unknown; truncated?: unknown };
  return {
    entries: Array.isArray(body.entries)
      ? (body.entries as SourceDirectoryEntry[])
      : [],
    truncated: body.truncated === true,
  };
}

export async function deleteWorktree(
  projectId: string,
  worktreeId: string,
  options: { force?: boolean } = {}
): Promise<void> {
  const path = `${BASE}/projects/${projectId}/worktrees/${worktreeId}`;
  // Issue #332: the orchestrator's safe-by-default delete gate needs a
  // way to be overridden (`?force=1`) so destructive deletes can still
  // proceed after the user has been warned. We append the flag with a
  // simple ternary rather than reaching for URLSearchParams — the
  // existing fetch wrappers in this module follow the same pattern,
  // and this keeps the helper trivial to test under Node without a
  // window polyfill.
  const url = options.force ? `${path}?force=1` : path;
  const res = await fetch(url, { method: "DELETE" });
  if (!res.ok) {
    let body: { error?: string; dirtyFiles?: string[] } = {};
    try {
      body = (await res.json()) as { error?: string; dirtyFiles?: string[] };
    } catch {
      // ignore — non-JSON body
    }
    const message = body.error ?? "Failed to delete worktree";
    const err = new Error(message) as Error & {
      dirtyFiles?: string[];
      status?: number;
    };
    // Preserve the dirty-file list from the orchestrator's safe-by-default
    // gate (issue #332) so the sidebar can show the offending files and
    // offer a force-retry, rather than failing silently. The same
    // structure is also used to surface a "no archive configured" refusal
    // when the user has already opted into force.
    if (Array.isArray(body.dirtyFiles)) err.dirtyFiles = body.dirtyFiles;
    err.status = res.status;
    throw err;
  }
}

/**
 * Restore a previously-archived worktree back to the sidebar. The
 * server flips the registry row from `removed` to `active`; the
 * directory on disk is not touched. Resolves with the restored
 * worktree so the caller can navigate to it without a refetch.
 *
 * The dedicated archive view calls this on "Unarchive". Throws when
 * the server rejects the restore (typically 409 because the worktree
 * is no longer in the archived state).
 */
export async function restoreWorktree(
  projectId: string,
  worktreeId: string
): Promise<Worktree> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/worktrees/${worktreeId}/restore`,
    { method: "POST" }
  );
  await throwIfNotOk(res, "Failed to restore worktree");
  const body = (await res.json()) as { worktree: Worktree };
  return body.worktree;
}

/**
 * Hard-delete an archived worktree. The user has already confirmed
 * the consequences in the UI; this call purges the per-worktree
 * session history, terminal tabs, and registry row. Idempotent: a
 * second call against an already-purged worktree id returns 404,
 * which the caller treats as success-or-noop.
 *
 * Throws when the server refuses the purge (main worktree, or a
 * worktree that is still `active` and not yet archived).
 */
export async function purgeWorktree(
  projectId: string,
  worktreeId: string
): Promise<void> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/worktrees/${worktreeId}/purge`,
    { method: "DELETE" }
  );
  // 404 = the row was already gone (concurrent purge, or the user
  // raced themselves in two tabs). Treat as success so the UI can
  // stop showing a spinner.
  if (res.status === 404) return;
  await throwIfNotOk(res, "Failed to purge worktree");
}

export async function fetchWorktreeSetupLog(
  projectId: string,
  worktreeId: string
): Promise<WorktreeSetupLogResponse> {
  const res = await fetch(
    `${BASE}/projects/${projectId}/worktrees/${worktreeId}/setup-log`
  );
  await throwIfNotOk(res, "Failed to fetch setup log");
  const body = (await res.json()) as {
    log?: unknown;
    exitCode?: unknown;
    ranAt?: unknown;
  };
  return {
    log: typeof body.log === "string" ? body.log : null,
    exitCode: typeof body.exitCode === "number" ? body.exitCode : null,
    ranAt: typeof body.ranAt === "string" ? body.ranAt : null,
  };
}

/**
 * Stream worktree creation via SSE. The returned object exposes the
 * underlying EventSource (so callers can `.close()`) plus a `subscribe`
 * helper for typed events.
 */
export function createWorktree(
  projectId: string,
  body: { name: string; branch?: string; baseBranch?: string }
): {
  events: AsyncIterable<WorktreeCreateEvent>;
  cancel: () => void;
  result: Promise<Worktree>;
} {
  const controller = new AbortController();

  const queue: WorktreeCreateEvent[] = [];
  let resolveNext: ((v: IteratorResult<WorktreeCreateEvent>) => void) | null = null;
  let done = false;
  let error: Error | null = null;

  function push(event: WorktreeCreateEvent) {
    if (resolveNext) {
      const r = resolveNext;
      resolveNext = null;
      r({ value: event, done: false });
    } else {
      queue.push(event);
    }
  }

  function finish(err?: Error) {
    done = true;
    if (err) error = err;
    if (resolveNext) {
      const r = resolveNext;
      resolveNext = null;
      if (err) r({ value: undefined as unknown as WorktreeCreateEvent, done: true });
      else r({ value: undefined as unknown as WorktreeCreateEvent, done: true });
    }
  }

  let resolveResult: (w: Worktree) => void = () => {};
  let rejectResult: (e: Error) => void = () => {};
  const result = new Promise<Worktree>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  (async () => {
    try {
      const res = await fetch(`${BASE}/projects/${projectId}/worktrees`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        let message = `Failed to create worktree (${res.status})`;
        try {
          const j = (await res.json()) as { error?: string };
          if (j.error) message = j.error;
        } catch {
          // ignore
        }
        throw new Error(message);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let createdWorktree: Worktree | null = null;
      while (true) {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf("\n\n");
        while (idx !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const line of block.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            const json = line.slice(6);
            try {
              const event = JSON.parse(json) as WorktreeCreateEvent;
              push(event);
              if (event.type === "worktree_created") {
                createdWorktree = event.worktree;
              } else if (event.type === "done") {
                if (event.worktree) createdWorktree = event.worktree;
                if (createdWorktree) resolveResult(createdWorktree);
                else rejectResult(new Error("worktree creation finished without record"));
              } else if (event.type === "error" && !createdWorktree) {
                rejectResult(new Error(event.text));
              }
            } catch {
              // ignore parse errors
            }
          }
          idx = buffer.indexOf("\n\n");
        }
      }
      finish();
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      rejectResult(e);
      finish(e);
    }
  })();

  const events: AsyncIterable<WorktreeCreateEvent> = {
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<WorktreeCreateEvent>> {
          if (queue.length > 0) {
            return Promise.resolve({ value: queue.shift()!, done: false });
          }
          if (done) {
            if (error) return Promise.reject(error);
            return Promise.resolve({ value: undefined as unknown as WorktreeCreateEvent, done: true });
          }
          return new Promise((resolve) => {
            resolveNext = resolve;
          });
        },
      };
    },
  };

  return {
    events,
    cancel: () => controller.abort(),
    result,
  };
}

/**
 * Stream a setup re-run for an existing worktree. Mirrors `createWorktree`'s
 * SSE shape so callers can render live output in the same dialog. The result
 * promise resolves with the updated Worktree record once the server emits
 * `done`.
 */
export function runWorktreeSetup(
  projectId: string,
  worktreeId: string
): {
  events: AsyncIterable<WorktreeSetupEvent>;
  cancel: () => void;
  result: Promise<Worktree>;
} {
  const controller = new AbortController();

  const queue: WorktreeSetupEvent[] = [];
  let resolveNext: ((v: IteratorResult<WorktreeSetupEvent>) => void) | null = null;
  let done = false;
  let error: Error | null = null;

  function push(event: WorktreeSetupEvent) {
    if (resolveNext) {
      const r = resolveNext;
      resolveNext = null;
      r({ value: event, done: false });
    } else {
      queue.push(event);
    }
  }

  function finish(err?: Error) {
    done = true;
    if (err) error = err;
    if (resolveNext) {
      const r = resolveNext;
      resolveNext = null;
      r({ value: undefined as unknown as WorktreeSetupEvent, done: true });
    }
  }

  let resolveResult: (w: Worktree) => void = () => {};
  let rejectResult: (e: Error) => void = () => {};
  const result = new Promise<Worktree>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  (async () => {
    try {
      const res = await fetch(
        `${BASE}/projects/${projectId}/worktrees/${worktreeId}/run-setup`,
        {
          method: "POST",
          headers: { Accept: "text/event-stream" },
          signal: controller.signal,
        }
      );
      if (!res.ok || !res.body) {
        let message = `Failed to run setup (${res.status})`;
        try {
          const j = (await res.json()) as { error?: string };
          if (j.error) message = j.error;
        } catch {
          // ignore
        }
        throw new Error(message);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let lastWorktree: Worktree | null = null;
      while (true) {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf("\n\n");
        while (idx !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const line of block.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            const json = line.slice(6);
            try {
              const event = JSON.parse(json) as WorktreeSetupEvent;
              push(event);
              if (event.type === "done") {
                if (event.worktree) {
                  lastWorktree = event.worktree;
                  resolveResult(event.worktree);
                } else {
                  rejectResult(new Error("setup finished without a worktree record"));
                }
              }
            } catch {
              // ignore parse errors
            }
          }
          idx = buffer.indexOf("\n\n");
        }
      }
      if (!lastWorktree) {
        rejectResult(new Error("setup stream ended before completion"));
      }
      finish();
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      rejectResult(e);
      finish(e);
    }
  })();

  const events: AsyncIterable<WorktreeSetupEvent> = {
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<WorktreeSetupEvent>> {
          if (queue.length > 0) {
            return Promise.resolve({ value: queue.shift()!, done: false });
          }
          if (done) {
            if (error) return Promise.reject(error);
            return Promise.resolve({ value: undefined as unknown as WorktreeSetupEvent, done: true });
          }
          return new Promise((resolve) => {
            resolveNext = resolve;
          });
        },
      };
    },
  };

  return {
    events,
    cancel: () => controller.abort(),
    result,
  };
}

// --- Keyboard shortcut bindings (issue #235) ---

export async function fetchShortcutBindings(): Promise<ShortcutBindings> {
  const res = await fetch(`${BASE}/shortcuts`);
  await throwIfNotOk(res, "Failed to fetch shortcuts");
  return res.json();
}

export async function saveShortcutBindings(
  overrides: Partial<ShortcutBindings>
): Promise<ShortcutBindings> {
  const res = await fetch(`${BASE}/shortcuts`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(overrides),
  });
  await throwIfNotOk(res, "Failed to save shortcuts");
  return res.json();
}

export async function resetShortcutBindings(): Promise<ShortcutBindings> {
  const res = await fetch(`${BASE}/shortcuts`, { method: "DELETE" });
  await throwIfNotOk(res, "Failed to reset shortcuts");
  return res.json();
}

// --- Schedules (issue #303) ---
//
// Mirrors the server's `Schedule` / `ScheduleInput` shapes (server/lib/schedules.ts).
// The UI is a thin client over the existing REST surface: list, create, toggle
// enabled, delete, and inspect runs. Editing a trigger is intentionally out of
// scope — the server has no PUT route for it (issue #303 non-goals).

export type ScheduleSource = "user" | "agent";

export interface Schedule {
  id: string;
  projectId: string;
  worktreeId: string;
  prompt: string;
  provider?: string;
  model?: string;
  mode?: "default" | "plan";
  cron: string | null;
  timezone: string;
  runAt: string | null;
  nextRunAt: string;
  lastRunAt: string | null;
  lastRunSessionId: string | null;
  lastError: string | null;
  source: ScheduleSource;
  enabled: boolean;
  createdAt: string;
  createdBy: string | null;
}

export interface ScheduleInput {
  worktreeId: string;
  prompt: string;
  provider?: string;
  model?: string;
  mode?: "default" | "plan";
  cron?: string | null;
  timezone?: string;
  runAt?: string | null;
  enabled?: boolean;
  source?: ScheduleSource;
  createdBy?: string | null;
}

export interface ScheduleRun {
  firedAt: string;
  sessionId: string | null;
  error: string | null;
}

/**
 * A schedule paired with its owning project's id and a label, so the
 * cross-project Schedules section can render a single list without the
 * caller having to track which project each row came from. The
 * `projectName` is denormalised at fetch time and is purely a display
 * hint; the `projectId` is the source of truth.
 */
export interface ScheduleWithProject extends Schedule {
  projectName: string;
}

/**
 * Result of a cross-project schedule fetch. `schedules` is what the
 * UI renders; `failedProjectIds` lists projects whose storage we
 * couldn't read this round, so the section can surface a non-fatal
 * "some projects failed to load" banner instead of silently
 * dropping them. Issue #303 P2 review: swallowing per-project
 * failures made the UI show "No schedules yet" while active
 * schedules were still around.
 */
export interface AllSchedulesResult {
  schedules: ScheduleWithProject[];
  failedProjectIds: string[];
}

function schedulePath(projectId: string, scheduleId?: string): string {
  const base = `${BASE}/projects/${projectId}/schedules`;
  return scheduleId ? `${base}/${scheduleId}` : base;
}

export async function fetchSchedules(
  projectId: string,
  includeDisabled = true
): Promise<Schedule[]> {
  const params = new URLSearchParams({ includeDisabled: String(includeDisabled) });
  const res = await fetch(`${schedulePath(projectId)}?${params}`);
  await throwIfNotOk(res, "Failed to fetch schedules");
  const body = (await res.json()) as unknown;
  return Array.isArray(body) ? (body as Schedule[]) : [];
}

/**
 * Fetch every project's schedules in parallel and merge them into a
 * single list annotated with the owning project's display name.
 *
 * The server doesn't expose a `/api/schedules` cross-project endpoint
 * by design (issue #303 — the CLI is the source of truth for the data
 * model), so this is a client-side fan-out. It's the same shape every
 * per-project page already uses, just collected in one place.
 *
 * Per-project failures are reported back via `failedProjectIds`
 * rather than swallowed: in a corrupt-store or transient 500 case,
 * the user should see "X projects failed to load" rather than an
 * incomplete list that looks healthy. Issue #303 P2 review.
 */
export async function fetchAllSchedules(
  includeDisabled = true,
  scope?: readonly Pick<Project, "id" | "name">[],
): Promise<AllSchedulesResult> {
  const projects = scope ?? await fetchProjects();
  const settled = await Promise.all(
    projects.map(async (project) => {
      try {
        const schedules = await fetchSchedules(project.id, includeDisabled);
        return {
          ok: true as const,
          project,
          schedules: schedules.map((schedule) => ({
            ...schedule,
            projectName: project.name,
          })),
        };
      } catch (error) {
        return {
          ok: false as const,
          project,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }),
  );
  const schedules: ScheduleWithProject[] = [];
  const failedProjectIds: string[] = [];
  for (const entry of settled) {
    if (entry.ok) {
      schedules.push(...entry.schedules);
    } else {
      failedProjectIds.push(entry.project.id);
    }
  }
  return { schedules, failedProjectIds };
}

export async function createSchedule(
  projectId: string,
  input: ScheduleInput
): Promise<Schedule> {
  const res = await fetch(schedulePath(projectId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  await throwIfNotOk(res, "Failed to create schedule");
  return res.json();
}

export async function setScheduleEnabled(
  projectId: string,
  scheduleId: string,
  enabled: boolean
): Promise<Schedule> {
  const action = enabled ? "enable" : "disable";
  const res = await fetch(`${schedulePath(projectId, scheduleId)}/${action}`, {
    method: "POST",
  });
  await throwIfNotOk(res, `Failed to ${action} schedule`);
  return res.json();
}

export async function deleteSchedule(
  projectId: string,
  scheduleId: string
): Promise<void> {
  const res = await fetch(schedulePath(projectId, scheduleId), {
    method: "DELETE",
  });
  await throwIfNotOk(res, "Failed to delete schedule");
}

export async function fetchScheduleRuns(
  projectId: string,
  scheduleId: string
): Promise<ScheduleRun[]> {
  const res = await fetch(`${schedulePath(projectId, scheduleId)}/runs`);
  await throwIfNotOk(res, "Failed to fetch schedule runs");
  const body = (await res.json()) as unknown;
  return Array.isArray(body) ? (body as ScheduleRun[]) : [];
}

// --- Tasks (task board) ---

export type { TaskStatus, TaskView } from "../../shared/tasks.ts";

/** List task views. `done: false` returns only active tasks, `true` only Done ones. */
export async function fetchTasks(filter: { done?: boolean; projectId?: string } = {}): Promise<TaskView[]> {
  const params = new URLSearchParams();
  if (filter.done !== undefined) params.set("done", String(filter.done));
  if (filter.projectId) params.set("projectId", filter.projectId);
  const qs = params.toString();
  const res = await fetch(`${BASE}/tasks${qs ? `?${qs}` : ""}`);
  await throwIfNotOk(res, "Failed to load tasks");
  const body: unknown = await res.json();
  if (!Array.isArray(body)) throw new Error("Failed to load tasks");
  return body as TaskView[];
}

export async function fetchTask(taskId: string): Promise<TaskView> {
  const res = await fetch(`${BASE}/tasks/${encodeURIComponent(taskId)}`);
  await throwIfNotOk(res, "Failed to load the task");
  return (await res.json()) as TaskView;
}

/** The task a session belongs to, or null when it belongs to none. */
export async function fetchTaskForSession(sessionId: string): Promise<TaskView | null> {
  const res = await fetch(`${BASE}/tasks/by-session/${encodeURIComponent(sessionId)}`);
  if (res.status === 404) return null;
  await throwIfNotOk(res, "Failed to load the task");
  return (await res.json()) as TaskView;
}

export async function retryVerification(taskId: string, failureId: string): Promise<TaskView> {
  const res = await fetch(`${BASE}/tasks/${encodeURIComponent(taskId)}/verification/retry`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ failureId }),
  });
  await throwIfNotOk(res, "Failed to retry verification");
  return res.json();
}

export async function updateTask(
  taskId: string,
  patch: { title?: string; description?: string; prUrl?: string }
): Promise<TaskView> {
  const res = await fetch(`${BASE}/tasks/${encodeURIComponent(taskId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  await throwIfNotOk(res, "Failed to update the task");
  return (await res.json()) as TaskView;
}

async function postTaskAction(taskId: string, action: "done" | "reopen" | "seen", failure: string): Promise<TaskView> {
  const res = await fetch(`${BASE}/tasks/${encodeURIComponent(taskId)}/${action}`, { method: "POST" });
  await throwIfNotOk(res, failure);
  return (await res.json()) as TaskView;
}

export function markTaskDone(taskId: string): Promise<TaskView> {
  return postTaskAction(taskId, "done", "Failed to mark the task done");
}

export function reopenTask(taskId: string): Promise<TaskView> {
  return postTaskAction(taskId, "reopen", "Failed to reopen the task");
}

export function markTaskSeen(taskId: string): Promise<TaskView> {
  return postTaskAction(taskId, "seen", "Failed to mark the task seen");
}

/** One-time import of the radar "handled" timestamps kept in localStorage. */
export async function importTaskSeenAt(seenAt: Record<string, string>): Promise<{ imported: number }> {
  const res = await fetch(`${BASE}/tasks/import-seen`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ seenAt }),
  });
  await throwIfNotOk(res, "Failed to import the radar seen state");
  return (await res.json()) as { imported: number };
}

export type WorktreeRemovalOffer = { eligible: true } | { eligible: false; reason: string };

/** Whether marking the task Done may offer to remove its worktree. */
export async function fetchWorktreeRemovalOffer(taskId: string): Promise<WorktreeRemovalOffer> {
  const res = await fetch(`${BASE}/tasks/${encodeURIComponent(taskId)}/worktree-removal`);
  await throwIfNotOk(res, "Failed to check the task's worktree");
  return (await res.json()) as WorktreeRemovalOffer;
}

/** Create an empty session attached to the task; returns where to open it. */
export async function createTaskSession(
  taskId: string
): Promise<{ projectId: string; worktreeId: string; sessionId: string }> {
  const res = await fetch(`${BASE}/tasks/${encodeURIComponent(taskId)}/sessions`, { method: "POST" });
  await throwIfNotOk(res, "Failed to start a session on the task");
  return (await res.json()) as { projectId: string; worktreeId: string; sessionId: string };
}

export interface CoordinatorRef {
  projectId: string;
  worktreeId: string;
  sessionId: string;
  created: boolean;
}

/** The project's coordinator, created on first use. */
export async function ensureCoordinator(projectId: string): Promise<CoordinatorRef> {
  const res = await fetch(`${BASE}/projects/${encodeURIComponent(projectId)}/coordinator`, { method: "POST" });
  await throwIfNotOk(res, "Failed to open the coordinator");
  return (await res.json()) as CoordinatorRef;
}

export async function switchCoordinator(projectId: string, previousId: string, provider: string, model: string): Promise<CoordinatorRef> {
  const res = await fetch(`${BASE}/projects/${encodeURIComponent(projectId)}/coordinator/switch`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ previousId, provider, model }),
  });
  await throwIfNotOk(res, "Failed to switch coordinator");
  return await res.json() as CoordinatorRef;
}

export async function fetchTaskComments(taskId: string): Promise<import("../../shared/tasks.ts").TaskComment[]> {
  const res = await fetch(`${BASE}/tasks/${encodeURIComponent(taskId)}/comments`);
  await throwIfNotOk(res, "Failed to load comments");
  return res.json();
}
export async function postTaskComment(taskId: string, body: string): Promise<void> {
  const res = await fetch(`${BASE}/tasks/${encodeURIComponent(taskId)}/comments`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ body, authorKind: "user" }),
  });
  await throwIfNotOk(res, "Failed to post comment");
}

export async function fetchSessionUsage(
  start: number, end: number, projectId: string, signal: AbortSignal
): Promise<SessionUsage[]> {
  const params = new URLSearchParams({ start: String(start), end: String(end) });
  if (projectId) params.set("projectId", projectId);
  const res = await fetch(`${BASE}/session-usage?${params}`, { signal });
  await throwIfNotOk(res, "Failed to load session usage");
  return res.json();
}
