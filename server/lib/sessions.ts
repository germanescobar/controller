import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { tryLock } from "fs-native-extensions";
import { withLock, readJsonRegistry, RegistryParseError } from "./json-registry.js";
import { assertSafeId, isSafeId, projectStoreDir } from "./paths.js";
import { findCursorLine } from "./event-cursor-scan.js";
import { getProjects } from "./projects.js";
import { getProjectWorktrees, type Worktree } from "./worktrees.js";
import {
  findSessionCollisionsInProject,
  pickOwner,
  type CollisionCandidate,
} from "./session-collision.js";

export interface SessionState {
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
  // Optional parent session id (issue #353). Set when the session is
  // spawned from `controller sessions start --parent <id>` (or `--parent
  // self`, which the CLI resolves to the calling session via the
  // `CONTROLLER_SESSION_ID` env var the orchestrator injects). Read by
  // the `controller sessions list --parent <id>` filter and by the
  // coordinator pattern from #351. Set once at session creation; never
  // mutated afterwards. Absent when the session was started without a
  // parent (the common case for user-initiated sessions).
  parentId?: string;
  // True when this session was created by the UI's empty-message
  // branch shortcut (issue #364 + #381 P2). The session is keyed by
  // a real provider thread id (the agent spawned at branch time
  // reports it via `run.started`) but the user hasn't typed the
  // first real turn yet. While unstarted, the composer pickers
  // (provider / model / mode) stay unlocked so the user can swap
  // the agent on their first turn — the same affordance a fresh
  // `POST /sessions` provides. Cleared by `persistSessionStart` on
  // the user's first follow-up resume, after which the session
  // behaves like any other and the pickers lock.
  unstarted?: boolean;
  coordinatorHandoff?: string;
  // Provider-thread id (issue #382). Set on the first turn after a
  // branch — the branched session's `id` is a Controller-chosen UUID
  // (so the URL is stable before any agent runs), and the provider
  // picks its own thread id when the first turn starts. We capture
  // the provider's id here so subsequent turns can pass
  // `--resume <providerThreadId>` to the provider while the rest
  // of the Controller machinery (events file, URL, sidebar tree)
  // continues to key off the Controller UUID. Read by
  // `handleSessionStream`'s resume branch; absent for sessions that
  // were never branched (where `id` IS the provider thread id, as it
  // always was pre-#382).
  providerThreadId?: string;
  // Per-session override of the agent-inactivity watchdog timeout
  // (issue #386). When a session is expected to run a long blocking
  // tool call (e.g. `gh pr checks --watch` waiting on CI) the global
  // 5-minute watchdog trips well before the tool call returns. The
  // client can supply an override at session creation; it is
  // persisted here and re-applied on every resume so the user does
  // not have to re-pass it on follow-up turns. The inactivity
  // timeout is read in `handleSessionStream` at stream time and falls
  // back to the global `AGENT_INACTIVITY_TIMEOUT_MS` env var (and
  // then the 5-minute default) when absent.
  agentInactivityTimeoutMs?: number;
  /**
   * Non-owner per-worktree copies of this same session id
   * (issue #437). Populated by the read paths
   * (`getSessionSummaries`, `getSession`, `locateSessionById`)
   * when a collision is detected. Never persisted on the session
   * file — `saveSession` strips it so the file shape stays
   * provider-roundtrippable. The list omits this session's own
   * worktree and the picked owner.
   */
  duplicates?: SessionCollisionDuplicate[];
}

/**
 * A session without its `messages` history. The conversation transcript can
 * run to hundreds of KB (or megabytes) per session, so list endpoints that
 * only need metadata (the sidebar tree, the task board) return summaries to
 * keep the payload small. The full `SessionState` is still served by the
 * single-session endpoint.
 */
export type SessionSummary = Omit<SessionState, "messages" | "duplicates"> & {
  /**
   * Other per-worktree stores that hold a record for the same
   * session id (issue #437). Empty/absent when the session is
   * unique. The list omits the worktree this summary itself came
   * from and the picked owner — see `getSessionSummaries` for the
   * shape. Surfaced so the sidebar can dedupe by id
   * and show a "duplicate copy" badge on the non-owner entries.
   */
  duplicates?: SessionCollisionDuplicate[];
};

/**
 * One non-owner copy of a session that has the same id in another
 * worktree's store. Carries just enough metadata to render a
 * "duplicate on worktree X, last active at Y" tooltip without
 * having to re-fetch the full session.
 */
export interface SessionCollisionDuplicate {
  worktreeId: string;
  worktreeName: string;
  lastActiveAt: string;
  eventsSize: number;
}

export interface AgentEvent {
  id: string;
  sessionId: string;
  timestamp: string;
  type: string;
  data: Record<string, unknown>;
}

export interface AttachmentMetadata {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  path: string;
  isImage: boolean;
  createdAt: string;
}

function storagePaths(projectPath: string) {
  // Controller-owned storage lives under the Controller home, not in the
  // project tree. See `projectStoreDir` for why: a project-local
  // `.coding-agent/` collides with the `anita` CLI's own session storage
  // and double-records every event.
  const base = projectStoreDir(projectPath);
  return {
    sessions: path.join(base, "sessions"),
    events: path.join(base, "events"),
    attachments: path.join(base, "attachments"),
  };
}

/** Session JSON file; rejects ids that would escape the store (issue #453). */
function sessionFilePath(projectPath: string, sessionId: string): string {
  assertSafeId(sessionId, "session");
  return path.join(storagePaths(projectPath).sessions, `${sessionId}.json`);
}

/** Session JSONL events file; rejects ids that would escape the store. */
export function eventsFilePath(projectPath: string, sessionId: string): string {
  assertSafeId(sessionId, "session");
  return path.join(storagePaths(projectPath).events, `${sessionId}.jsonl`);
}

export async function saveAttachment(
  projectPath: string,
  attachment: AttachmentMetadata,
  data: Buffer
): Promise<AttachmentMetadata> {
  const { attachments } = storagePaths(projectPath);
  const dir = path.join(attachments, attachment.id);
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, attachment.name);
  const metadataPath = path.join(dir, "metadata.json");
  const saved = { ...attachment, path: filePath };
  await fs.writeFile(filePath, data);
  await fs.writeFile(metadataPath, JSON.stringify(saved, null, 2));
  return saved;
}

export async function getAttachment(
  projectPath: string,
  attachmentId: string
): Promise<AttachmentMetadata | null> {
  if (!isSafeId(attachmentId)) return null;
  const metadataPath = path.join(
    storagePaths(projectPath).attachments,
    attachmentId,
    "metadata.json"
  );
  try {
    const content = await fs.readFile(metadataPath, "utf-8");
    return JSON.parse(content) as AttachmentMetadata;
  } catch {
    return null;
  }
}

export async function getAttachments(
  projectPath: string,
  attachmentIds: string[]
): Promise<AttachmentMetadata[]> {
  const attachments = await Promise.all(
    attachmentIds.map((id) => getAttachment(projectPath, id))
  );
  return attachments.filter((item): item is AttachmentMetadata => Boolean(item));
}

export async function getSessions(projectPath: string, includeArchived = false): Promise<SessionState[]> {
  const dir = storagePaths(projectPath).sessions;
  let files: string[];
  try {
    files = await fs.readdir(dir);
  } catch {
    return [];
  }
  const sessions: SessionState[] = [];
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const filePath = path.join(dir, file);
    let session: SessionState;
    try {
      const content = await fs.readFile(filePath, "utf-8");
      session = JSON.parse(content) as SessionState;
    } catch {
      // Skip unreadable / malformed session files so one broken
      // file doesn't take down the whole list.
      continue;
    }
    sessions.push(session);
  }
  sessions.sort(
    (a, b) =>
      new Date(b.lastActiveAt).getTime() - new Date(a.lastActiveAt).getTime()
  );
  return includeArchived ? sessions : sessions.filter((s) => s.status !== "archived");
}

/**
 * List sessions for a worktree without their conversation transcript. Used by
 * the sidebar endpoint, where shipping every transcript would
 * bloat the response to tens of megabytes for projects with many sessions.
 *
 * The summary is built from an explicit allowlist of metadata fields rather
 * than by omitting known-heavy ones: session files also carry undeclared,
 * provider-specific transcript fields (e.g. `conversationItems`) that are just
 * as large as `messages`, and an allowlist guarantees none of them leak into
 * the response as new fields are added.
 *
 * Pass `projectId` to enable the issue #437 collision diagnostic: when the
 * same session id is present in another worktree of the same project, the
 * returned summary carries a `duplicates` array listing the other copies
 * (the picked owner is omitted). When `projectId` is undefined the helper
 * behaves as before and the `duplicates` field is always absent — preserves
 * the existing call sites that don't have a project id handy.
 */
export async function getSessionSummaries(
  projectPath: string,
  projectId?: string,
  context?: {
    collisions: Map<string, CollisionCandidate[]>;
    includeArchived?: boolean;
  }
): Promise<SessionSummary[]> {
  const sessions = await getSessions(projectPath, context?.includeArchived);
  const collisions = context?.collisions ?? (projectId
    ? await findSessionCollisionsInProject(projectId)
    : new Map<string, CollisionCandidate[]>());
  return sessions.map((s) => {
    const duplicates = collisionDuplicatesFor(s, collisions);
    return {
      id: s.id,
      title: s.title,
      workingDirectory: s.workingDirectory,
      worktreeId: s.worktreeId,
      model: s.model,
      reasoningEffort: s.reasoningEffort,
      serviceTier: s.serviceTier,
      provider: s.provider,
      mode: s.mode,
      createdAt: s.createdAt,
      lastActiveAt: s.lastActiveAt,
      status: s.status,
      // `parentId` round-trips through the summary mapping so the CLI's
      // `sessions list --parent <id>` filter (issue #353) can match
      // sessions by their declared parent. Without this line the
      // allowlist would silently drop the field — `SessionSummary`
      // declares it via `Omit<SessionState, "messages">`, but the
      // implementation maps fields explicitly so the typing doesn't
      // save us here.
      parentId: s.parentId,
      // Issue #437: surface other per-worktree stores that share
      // this session id. Absent when there is no collision so the
      // happy-path payload stays byte-identical to the pre-#437
      // shape. See `collisionDuplicatesFor` for the owner-pick rule.
      ...(duplicates ? { duplicates } : {}),
    };
  });
}

/** One fresh collision snapshot for the sidebar's project-wide read. */
export async function getProjectSessionSummaries(
  projectId: string,
  worktrees: Worktree[],
  includeArchived = false,
): Promise<Record<string, SessionSummary[]>> {
  const collisions = await findSessionCollisionsInProject(projectId);
  const result: Record<string, SessionSummary[]> = {};
  // Bound filesystem fanout for projects with hundreds of worktrees.
  for (let index = 0; index < worktrees.length; index += 16) {
    const batch = await Promise.all(worktrees.slice(index, index + 16).map(async (worktree) => ({
      id: worktree.id,
      summaries: await getSessionSummaries(worktree.path, projectId, { collisions, includeArchived }),
    })));
    for (const { id, summaries } of batch) result[id] = summaries;
  }
  return result;
}

/**
 * Return every session whose `parentId` matches the supplied parent
 * (issue #351 + issue #353). Walks every project × worktree the
 * orchestrator knows about so a parent on the main worktree and a
 * child on a feature worktree are both found. The earlier
 * single-project implementation was the latent bug: a parent on the
 * Controller project's main worktree and a child on its `issue-351`
 * worktree live in different per-worktree stores
 * (`projectStoreDir(worktreePath)` keys by hash of the absolute
 * path), so scoping the search to one worktree missed the cross-
 * worktree case entirely. The `controller sessions children <id>`
 * CLI and the strict-archive rule both call into this helper, so
 * getting the walk right fixes both.
 *
 * Archived children are excluded (matching the rest of the surface).
 * The summary allowlist mirrors `getSessionSummaries` and adds
 * `parentId` so the children endpoint can echo it back to the
 * client (the sidebar's coordinator tree reads it).
 */
export async function listChildSessions(
  parentId: string
): Promise<SessionSummary[]> {
  const projects = await getProjects();
  const seen = new Set<string>();
  const collected: SessionState[] = [];
  for (const project of projects) {
    const worktrees = await getProjectWorktrees(project.id).catch(() => []);
    for (const worktree of worktrees) {
      // Per-worktree session store. `getSessions` already filters
      // archived sessions, so the strict-archive caller doesn't have to
      // repeat the filter.
      const sessions = await getSessions(worktree.path).catch(() => []);
      for (const session of sessions) {
        if (session.parentId !== parentId) continue;
        if (seen.has(session.id)) continue;
        seen.add(session.id);
        collected.push(session);
      }
    }
  }
  // Sort by last-active descending so the sidebar / CLI list reads
  // naturally. `getSessions` already sorts per-worktree, but a
  // cross-worktree merge can interleave, so re-sort.
  collected.sort(
    (a, b) =>
      new Date(b.lastActiveAt).getTime() - new Date(a.lastActiveAt).getTime()
  );
  return collected.map((s) => ({
    id: s.id,
    title: s.title,
    workingDirectory: s.workingDirectory,
    worktreeId: s.worktreeId,
    model: s.model,
    reasoningEffort: s.reasoningEffort,
    serviceTier: s.serviceTier,
    provider: s.provider,
    mode: s.mode,
    createdAt: s.createdAt,
    lastActiveAt: s.lastActiveAt,
    status: s.status,
    parentId: s.parentId,
  }));
}

export async function getSession(
  projectPath: string,
  sessionId: string,
  projectId?: string
): Promise<SessionState | null> {
  const filePath = sessionFilePath(projectPath, sessionId);
  // Read and parse in the same try block. The session file can
  // be rewritten mid-run (e.g. for legacy resumed sessions the
  // agent still co-writes it via the `.coding-agent/sessions/`
  // fallback), so a request can race the writer and observe an
  // empty or partially written file; both the read and the parse
  // must be non-fatal so the routes (e.g. `GET /sessions/:sessionId`,
  // `GET .../runtime`) keep returning a clean 404 instead of
  // turning a transient bad read into a 500.
  let session: SessionState;
  try {
    const content = await fs.readFile(filePath, "utf-8");
    session = JSON.parse(content) as SessionState;
  } catch {
    return null;
  }
  const merged = session;
  // Issue #437: when the caller hands us a project id, also
  // surface other per-worktree stores that hold the same session
  // id. The `duplicates` array excludes this session's own
  // worktree and the picked owner (the owner is implicit — it's
  // the worktree the caller already asked for).
  if (projectId) {
    const collisions = await findSessionCollisionsInProject(projectId);
    const duplicates = collisionDuplicatesFor(merged, collisions);
    if (duplicates) merged.duplicates = duplicates;
  }
  return merged;
}

/** Metadata the task views need from a session file. */
export interface SessionHeader {
  id: string;
  providerThreadId?: string;
  model?: string;
  title?: string;
  provider?: string;
  worktreeId?: string;
  parentId?: string;
  createdAt: string;
  lastActiveAt: string;
  status: string;
}

const sessionHeaderCache = new Map<string, { mtimeMs: number; size: number; header: SessionHeader }>();

/**
 * Read a session's metadata, re-parsing the file only when its mtime or size
 * changed. The task board polls every task's sessions, and session files
 * embed provider transcripts, so parsing them on every poll is wasteful.
 * Returns null when the file is missing or unreadable.
 */
export async function readSessionHeader(
  projectPath: string,
  sessionId: string
): Promise<SessionHeader | null> {
  if (!isSafeId(sessionId)) return null;
  const filePath = sessionFilePath(projectPath, sessionId);
  try {
    const stat = await fs.stat(filePath);
    const cached = sessionHeaderCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.header;
    }
    const session = JSON.parse(await fs.readFile(filePath, "utf-8")) as SessionState;
    const header: SessionHeader = {
      id: session.id,
      providerThreadId: session.providerThreadId,
      title: session.title,
      provider: session.provider,
      model: session.model,
      worktreeId: session.worktreeId,
      parentId: session.parentId,
      createdAt: session.createdAt,
      lastActiveAt: session.lastActiveAt,
      status: session.status,
    };
    sessionHeaderCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, header });
    return header;
  } catch {
    // Missing, or mid-rewrite by a provider; the next poll retries.
    return null;
  }
}

// Lock a stable inode separate from the JSON file we replace. Never unlink
// the lock file: waiters may already have it open. The kernel keeps the lock
// while the writer is stopped and releases it on close or process exit.
async function withSessionFile<T>(
  projectPath: string,
  sessionId: string,
  run: (file: string, current: SessionState | null) => Promise<T>
): Promise<T> {
  const file = sessionFilePath(projectPath, sessionId);
  return withLock(file, async () => {
    const lockDir = path.join(projectStoreDir(projectPath), "session-locks");
    await fs.mkdir(lockDir, { recursive: true });
    const handle = await fs.open(path.join(lockDir, sessionId + ".lock"), "a+", 0o600);
    try {
      const deadline = performance.now() + 12000;
      while (!tryLock(handle.fd)) {
        if (performance.now() >= deadline) throw new Error("Session metadata lock busy");
        await delay(25 + Math.random() * 50);
      }
      const { value } = await readJsonRegistry<SessionState | null>(file, {
        defaultValue: null,
        validate(value) {
          if (!value || typeof value !== "object" || !("id" in value) || value.id !== sessionId) {
            throw new Error("Invalid session metadata");
          }
          return value as SessionState;
        },
      });
      return await run(file, value);
    } finally {
      await handle.close();
    }
  });
}

async function replaceSession(file: string, session: SessionState) {
  const { duplicates, ...persisted } = session;
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + randomUUID();
  try {
    await fs.writeFile(tmp, JSON.stringify(persisted, null, 2), {
      flag: "wx", mode: 0o600, flush: true,
    });
    await fs.rename(tmp, file);
    sessionHeaderCache.delete(file);
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw error;
  }
}

async function updateSession(
  projectPath: string,
  sessionId: string,
  mutate: (session: SessionState) => void
): Promise<SessionState | null> {
  try {
    return await withSessionFile(projectPath, sessionId, async (file, current) => {
      if (!current) return null;
      mutate(current);
      await replaceSession(file, current);
      return current;
    });
  } catch (error) {
    // Preserve the missing-session response for malformed legacy files.
    if (error instanceof RegistryParseError) return null;
    throw error;
  }
}

export async function updateSessionActivity(projectPath: string, sessionId: string) {
  await updateSession(projectPath, sessionId, (session) => {
    session.lastActiveAt = new Date().toISOString();
  });
}

export async function archiveSession(
  projectPath: string,
  sessionId: string
): Promise<boolean> {
  return !!(await updateSession(projectPath, sessionId, (session) => {
    session.status = "archived";
  }));
}

/**
 * Persist a user-supplied title for a session, overriding the title that
 * was auto-generated from the first user message. An empty/whitespace
 * title clears the field so the UI falls back to its placeholder. Returns
 * the updated session, or `null` if the session does not exist.
 */
export async function updateSessionTitle(
  projectPath: string,
  sessionId: string,
  title: string
): Promise<SessionState | null> {
  return updateSession(projectPath, sessionId, (session) => {
    const trimmed = title.trim();
    if (trimmed) session.title = trimmed;
    else delete session.title;
  });
}

interface EventHistory {
  events: AgentEvent[];
  /** Only covers records scanned, which may be a suffix for paginated reads. */
  incomplete: boolean;
}

// Blank separators are harmless. Even valid JSON can be a damaged record
// (e.g. null), so validate the event envelope before exposing it to callers.
function decodeEvent(line: string, history: EventHistory): AgentEvent | undefined {
  if (!line.trim()) return;
  try {
    const event = JSON.parse(line);
    if (typeof event?.id === "string" && event.id &&
        typeof event.sessionId === "string" && typeof event.timestamp === "string" &&
        typeof event.type === "string" && event.type &&
        event.data && typeof event.data === "object" && !Array.isArray(event.data)) {
      return event;
    }
  } catch {
    // A torn write affects only this line. Keep scanning for later records.
  }
  history.incomplete = true;
}

export async function readEventHistory(projectPath: string, sessionId: string): Promise<EventHistory> {
  const history: EventHistory = { events: [], incomplete: false };
  let content: string;
  try {
    content = await fs.readFile(eventsFilePath(projectPath, sessionId), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return history;
    throw error;
  }
  for (const line of content.split("\n")) {
    const event = decodeEvent(line, history);
    if (event) history.events.push(event);
  }
  return history;
}

export async function getEvents(projectPath: string, sessionId: string): Promise<AgentEvent[]> {
  return (await readEventHistory(projectPath, sessionId)).events;
}

// A readable receipt is conclusive even if another record is damaged.
// Absence is only evidence of non-delivery in a complete transcript.
export async function hasDeliveryReceipt(projectPath: string, sessionId: string, id: string): Promise<boolean> {
  const history = await readEventHistory(projectPath, sessionId);
  if (history.events.some(event => event.id === id)) return true;
  if (history.incomplete) throw new Error("Session history is incomplete. Cannot determine notification delivery.");
  return false;
}

type TailOptions = { limit?: number; before?: string };

export async function getEventsTail(
  projectPath: string, sessionId: string, options: TailOptions = {}
): Promise<AgentEvent[]> {
  return (await readEventHistoryTail(projectPath, sessionId, options)).events;
}

/**
 * Scan backwards until we have limit readable events older than the optional
 * anchor. The anchor is located in a worker by its top-level id (#561); only
 * the returned page is decoded here, so `incomplete` covers just that page.
 * A missing or stale anchor yields an empty page.
 */
export async function readEventHistoryTail(
  projectPath: string, sessionId: string, { limit = 0, before }: TailOptions
): Promise<EventHistory> {
  if (limit <= 0) throw new Error("getEventsTail requires a positive limit");
  if (before === "") throw new Error("getEventsTail `before` must be a non-empty event id");
  const history: EventHistory = { events: [], incomplete: false };
  const filePath = eventsFilePath(projectPath, sessionId);
  let file;
  try {
    file = await fs.open(filePath, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return history;
    throw error;
  }

  async function readExactly(position: number, size: number): Promise<Buffer> {
    const chunk = Buffer.allocUnsafe(size);
    const { bytesRead } = await file!.read(chunk, 0, size, position);
    if (bytesRead !== size) throw new Error("Short read of session history");
    return chunk;
  }

  function consume(bytes: Buffer) {
    const event = decodeEvent(bytes.toString("utf8"), history);
    if (event) history.events.push(event);
  }

  try {
    let position = (await file.stat()).size;
    if (before !== undefined) {
      const anchor = await locateAnchor(filePath, position, before, readExactly);
      if (!anchor) return history;
      position = anchor;
    }
    let pending: Buffer = Buffer.alloc(0);
    while (position > 0 && history.events.length < limit) {
      const size = Math.min(position, 64 * 1024);
      position -= size;
      // Join partial lines before decoding so a split UTF-8 character survives.
      const bytes = Buffer.concat([await readExactly(position, size), pending]);
      let end = bytes.length;
      while (end > 0 && history.events.length < limit) {
        const newline = bytes.lastIndexOf(0x0a, end - 1);
        if (newline < 0) break;
        consume(bytes.subarray(newline + 1, end));
        end = newline;
      }
      pending = bytes.subarray(0, end);
    }
    if (history.events.length < limit) consume(pending);
  } finally {
    await file.close();
  }
  history.events.reverse();
  return history;
}

/* Start offset of the newest valid event whose top-level id is `before`. */
async function locateAnchor(
  filePath: string, end: number, before: string,
  readExactly: (position: number, size: number) => Promise<Buffer>
): Promise<number | undefined> {
  while (end > 0) {
    let line;
    try {
      line = await findCursorLine(filePath, end, before);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (!line) return;
    // The worker matched the id; the envelope must also be a valid event.
    const bytes = await readExactly(line.start, line.end - line.start);
    if (decodeEvent(bytes.toString("utf8"), { events: [], incomplete: false })?.id === before) return line.start;
    end = line.start;
  }
}

/**
 * Create a session or apply only turn-owned fields to the latest record.
 * Title (including a cleared title), archive status, provider payloads and
 * creation options belong to the stored session once it exists.
 */
export async function saveSession(
  projectPath: string,
  turn: Omit<SessionState, "model"> & { model?: string }
) {
  return withSessionFile(projectPath, turn.id, async (file, existing) => {
    const session: SessionState = existing ? {
      ...existing,
      workingDirectory: turn.workingDirectory,
      worktreeId: turn.worktreeId ?? existing.worktreeId,
      model: turn.model ?? existing.model,
      reasoningEffort: turn.reasoningEffort ?? existing.reasoningEffort,
      serviceTier: turn.serviceTier ?? existing.serviceTier,
      provider: turn.provider ?? existing.provider,
      providerThreadId: turn.providerThreadId ?? existing.providerThreadId,
      mode: turn.mode ?? existing.mode,
      // A turn can wait behind a more recent activity update.
      lastActiveAt: Date.parse(existing.lastActiveAt) > Date.parse(turn.lastActiveAt)
        ? existing.lastActiveAt
        : turn.lastActiveAt,
    } : { ...turn, model: turn.model ?? "" };
    if (!turn.unstarted) {
      delete session.unstarted;
      delete session.coordinatorHandoff;
    }
    await replaceSession(file, session);
    return { existing, title: session.title };
  });
}

/**
 * Create an empty, unstarted session (no agent runs until the first
 * message). Provider and model stay unset so the composer lets the user pick
 * the agent; `unstarted` makes the first turn start a fresh provider thread
 * keyed back to this Controller id. Used for coordinators and for "New
 * session on this task". Returns the new session id.
 */
export async function createUnstartedSession(
  worktree: { id: string; path: string },
  title: string,
  options: Pick<SessionState, "provider" | "model" | "coordinatorHandoff"> = { model: "" },
  sessionId: string = randomUUID()
): Promise<string> {
  const now = new Date().toISOString();
  await saveSession(worktree.path, {
    id: sessionId,
    title,
    workingDirectory: worktree.path,
    worktreeId: worktree.id,
    ...options,
    messages: [],
    createdAt: now,
    lastActiveAt: now,
    status: "active",
    unstarted: true,
  });
  return sessionId;
}

/* Used only to roll back an unpublished replacement; never remove a started session. */
export async function removeUnstartedSession(projectPath: string, sessionId: string): Promise<void> {
  await withSessionFile(projectPath, sessionId, async (file, session) => {
    if (session?.unstarted) await fs.rm(file, { force: true });
  });
}

/** Append a single event to the JSONL events file. */
export async function appendEvent(
  projectPath: string,
  sessionId: string,
  event: AgentEvent
): Promise<void> {
  const filePath = eventsFilePath(projectPath, sessionId);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  // Preserve an unterminated record verbatim, whether complete or torn.
  // Append the separator and event together so concurrent writers can at
  // worst introduce an extra blank line.
  const file = await fs.open(filePath, "a+");
  try {
    const { size } = await file.stat();
    const last = Buffer.alloc(1);
    if (size) await file.read(last, 0, 1, size - 1);
    const separator = size && last[0] !== 0x0a ? "\n" : "";
    await fs.appendFile(file, separator + JSON.stringify(event) + "\n");
  } finally {
    await file.close();
  }
}

/**
 * Build the `duplicates` array a session summary should carry when
 * `sessionId` is present in another worktree's store (issue #437).
 *
 * Semantics:
 *   - The picked owner sees `duplicates` listing the non-owner
 *     copies — the owner is the implicit "one true entry" and the
 *     list names the other stores that have the same id.
 *   - A non-owner copy sees `duplicates` listing every other copy
 *     (the owner + the other non-owners), so the user is told
 *     "this session is also on worktrees X, Y, Z" and can
 *     navigate to the owner.
 *
 * The caller (the sidebar / single-session endpoint) decides what
 * to do with the field — render a "duplicate" badge, surface a
 * repair hint, etc. Both shapes carry the same information: the
 * set of stores holding the id, minus the worktree this summary
 * itself came from.
 *
 * Returns `undefined` when there is no collision at all, so the
 * happy-path payload stays byte-identical to the pre-#437 shape.
 */
function collisionDuplicatesFor(
  session: SessionState,
  collisions: Map<string, CollisionCandidate[]>
): SessionCollisionDuplicate[] | undefined {
  const candidates = collisions.get(session.id);
  if (!candidates || candidates.length < 2) return undefined;
  const ownWorktreeId = session.worktreeId ?? "";
  const others = candidates.filter((c) => c.worktreeId !== ownWorktreeId);
  if (others.length === 0) {
    // A non-owner copy whose worktree id is missing from the
    // collision map (e.g. a brand-new session whose worktree
    // hasn't been registered yet). Nothing to surface.
    return undefined;
  }
  return others.map((c) => ({
    worktreeId: c.worktreeId,
    worktreeName: c.worktreeName,
    lastActiveAt: c.session.lastActiveAt,
    eventsSize: c.eventsSize,
  }));
}
