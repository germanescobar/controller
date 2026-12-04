import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { getProjects } from "./projects.js";
import { getProjectWorktrees, type Worktree } from "./worktrees.js";
import { getSessions, readSessionHeader, type SessionState } from "./sessions.js";
import { createTask, listTasks, type NewTaskInput } from "./tasks.js";
import { truncateDescription } from "./task-sessions.js";
import { orchestratorHome, projectStoreDir, tasksBackfillMarkerFile } from "./paths.js";
import { isDevInstance } from "./controller-cli.js";

/*
 * One-time backfill from On radar to tasks (design §10).
 *
 * Every non-main worktree with sessions becomes one task: the earliest
 * session is the primary, the others are attached, the title is the
 * primary's title (or the worktree name), and the description is the
 * primary's first user message. A worktree any of whose sessions is on
 * radar stays active; everything else, and every removed worktree, is Done.
 * Main-worktree sessions never become tasks and coordinators are not
 * backfilled.
 *
 * Idempotent twice over: a marker file stops a second run, and a worktree
 * that already has a task is skipped. Dev instances share the real
 * Controller home with the packaged app, so they backfill (skipping
 * worktrees that already have tasks) but never write the marker or delete
 * the focus sidecars an older packaged app still reads for its radar.
 */

/** The legacy per-session radar sidecar (`<home>/focus/<sessionId>.json`). */
export interface LegacyFocus {
  focusPinnedAt?: string;
  focusDoneAt?: string;
}

export interface BackfillReport {
  ranAt: string;
  created: number;
  active: number;
  done: number;
  skippedExisting: number;
}

export interface BackfillOptions {
  now?: string;
  /* Overrides the dev-instance check (tests). */
  persistMarker?: boolean;
  log?: (message: string) => void;
}

let backfill: Promise<BackfillReport | null> | null = null;

/** Run the backfill once per process; later callers share the same promise. */
export function ensureTasksBackfilled(options: BackfillOptions = {}): Promise<BackfillReport | null> {
  backfill ??= runTasksBackfill(options).catch((error: unknown) => {
    console.error("[tasks] Backfill failed; it will retry on the next start:", error);
    backfill = null;
    return null;
  });
  return backfill;
}

/** Run the backfill unless the marker says it already ran. */
export async function runTasksBackfill(options: BackfillOptions = {}): Promise<BackfillReport | null> {
  const log = options.log ?? ((message: string) => console.log(`[tasks] ${message}`));
  if (await readMarker()) return null;
  const now = options.now ?? new Date().toISOString();
  const persistMarker = options.persistMarker ?? !isDevInstance();
  const focusById = await readLegacyFocusSidecars();
  const existingWorktreeIds = new Set((await listTasks()).map((task) => task.worktreeId));
  const report: BackfillReport = { ranAt: now, created: 0, active: 0, done: 0, skippedExisting: 0 };

  for (const project of await getProjects()) {
    const worktrees = await getProjectWorktrees(project.id, { includeRemoved: true });
    const main = worktrees.find((worktree) => worktree.isMain);
    for (const worktree of worktrees) {
      if (worktree.isMain) continue;
      if (existingWorktreeIds.has(worktree.id)) {
        report.skippedExisting += 1;
        continue;
      }
      const sessions = await getSessions(worktree.path);
      if (sessions.length === 0) continue;
      const primary = earliestSession(sessions);
      const firstMessage = await readFirstUserMessage(worktree.path, primary.id);
      // Only the primary's parent matters; look it up instead of reading
      // every main-worktree session (they can be many and large).
      const mainSessionIds = new Set<string>();
      if (main && primary.parentId && (await readSessionHeader(main.path, primary.parentId))) {
        mainSessionIds.add(primary.parentId);
      }
      const input = planBackfillTask({
        projectId: project.id,
        worktree,
        sessions,
        focusById,
        mainSessionIds,
        firstMessage,
        now,
      });
      await createTask(input);
      existingWorktreeIds.add(worktree.id);
      report.created += 1;
      if (input.doneAt) report.done += 1;
      else report.active += 1;
    }
  }

  log(
    `Backfilled ${report.created} task(s) from worktrees (${report.active} active, ${report.done} done, ` +
      `${report.skippedExisting} worktree(s) already had a task).`
  );
  if (persistMarker) {
    await fs.writeFile(tasksBackfillMarkerFile(), JSON.stringify(report, null, 2));
    await fs.rm(legacyFocusDir(), { recursive: true, force: true });
    log("Removed the legacy radar sidecars.");
  }
  return report;
}

export interface BackfillTaskSource {
  projectId: string;
  worktree: Pick<Worktree, "id" | "name" | "presence">;
  sessions: Pick<SessionState, "id" | "title" | "createdAt" | "parentId">[];
  focusById: Map<string, LegacyFocus>;
  mainSessionIds: Set<string>;
  firstMessage: string | null;
  now: string;
}

/** Pure mapping from one worktree's sessions to its backfilled task. */
export function planBackfillTask(source: BackfillTaskSource): NewTaskInput {
  const primary = earliestSession(source.sessions);
  const onRadar = source.sessions.some((session) => {
    const focus = source.focusById.get(session.id);
    return Boolean(focus?.focusPinnedAt) && !focus?.focusDoneAt;
  });
  const done = source.worktree.presence === "removed" || !onRadar;
  const parentId = primary.parentId;
  return {
    projectId: source.projectId,
    worktreeId: source.worktree.id,
    title: primary.title?.trim() || source.worktree.name,
    description: truncateDescription(source.firstMessage ?? ""),
    createdBy: parentId && source.mainSessionIds.has(parentId)
      ? { kind: "coordinator", sessionId: parentId }
      : { kind: "user" },
    primarySessionId: primary.id,
    sessionIds: [primary.id, ...source.sessions.filter((s) => s.id !== primary.id).map((s) => s.id)],
    createdAt: primary.createdAt,
    // Active tasks keep no `lastSeenAt` so they start unseen; each client
    // imports its radar handled timestamps once (POST /api/tasks/import-seen).
    ...(done ? { doneAt: source.now, lastSeenAt: source.now } : {}),
  };
}

function earliestSession<T extends Pick<SessionState, "createdAt">>(sessions: T[]): T {
  return sessions.reduce((earliest, session) =>
    Date.parse(session.createdAt) < Date.parse(earliest.createdAt) ? session : earliest
  );
}

function legacyFocusDir(): string {
  return path.join(orchestratorHome(), "focus");
}

async function readMarker(): Promise<boolean> {
  try {
    await fs.access(tasksBackfillMarkerFile());
    return true;
  } catch {
    return false;
  }
}

/* Unreadable sidecars count as "not on radar"; the task then becomes Done. */
async function readLegacyFocusSidecars(): Promise<Map<string, LegacyFocus>> {
  const result = new Map<string, LegacyFocus>();
  let files: string[];
  try {
    files = await fs.readdir(legacyFocusDir());
  } catch {
    return result;
  }
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(await fs.readFile(path.join(legacyFocusDir(), file), "utf-8")) as {
        sessionId?: unknown;
        focusPinnedAt?: unknown;
        focusDoneAt?: unknown;
      };
      if (typeof parsed.sessionId !== "string") continue;
      result.set(parsed.sessionId, {
        ...(typeof parsed.focusPinnedAt === "string" ? { focusPinnedAt: parsed.focusPinnedAt } : {}),
        ...(typeof parsed.focusDoneAt === "string" ? { focusDoneAt: parsed.focusDoneAt } : {}),
      });
    } catch (error) {
      console.warn(`[tasks] Skipping unreadable radar sidecar ${file}: ${(error as Error).message}`);
    }
  }
  return result;
}

/* Stream the transcript until the first user message; transcripts can be large. */
async function readFirstUserMessage(worktreePath: string, sessionId: string): Promise<string | null> {
  const file = path.join(projectStoreDir(worktreePath), "events", `${sessionId}.jsonl`);
  try {
    await fs.access(file);
  } catch {
    return null;
  }
  const lines = createInterface({ input: createReadStream(file, "utf-8"), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.includes('"user_message"')) continue;
      try {
        const event = JSON.parse(line) as { type?: string; data?: { text?: unknown } };
        if (event.type === "user_message" && typeof event.data?.text === "string") return event.data.text;
      } catch {
        // A malformed line does not end the search.
      }
    }
    return null;
  } finally {
    lines.close();
  }
}
