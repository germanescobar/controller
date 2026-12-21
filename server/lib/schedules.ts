import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { lock } from "proper-lockfile";
import { readJsonRegistry, writeJsonRegistry } from "./json-registry.js";
import {
  isSafeId,
  projectSchedulesDir,
  projectScheduleFile,
  projectSchedulesIndexFile,
  projectScheduleRunsFile,
} from "./paths.js";
import {
  computeNextRunAt,
  serverTimezone,
  validateCron,
  validateTimezone,
} from "./schedule-cron.js";

/*
 * Schedule store + tick consumer (issue #243).
 *
 * A schedule is a user-created request to start a *new* session on a worktree
 * later — either once at a specific time (one-shot `runAt`) or on a recurring
 * cron expression. The two triggers are mutually exclusive. Each schedule
 * is one JSON file under `<projectStore>/schedules/<id>.json`; a sibling
 * `index.json` carries `{ id, nextRunAt, enabled }` for every schedule so a
 * cold-start tick can find due items without reading every file.
 *
 * Firing is race-protected by a per-project filesystem lock (the
 * `session-queue.ts` pattern): the consumer does lock → re-read → advance
 * `nextRunAt`/`lastRunAt` under the lock → release, and only *then* starts the
 * session as a detached promise. A second tick that arrives mid-run sees the
 * advanced `nextRunAt` (or a disabled one-shot) and skips, so two ticks racing
 * the same due schedule produce exactly one session.
 *
 * This module is the schedules consumer's home; the generic wakeup loop in
 * `scheduler.ts` knows nothing about it.
 */

export type ScheduleSource = "user" | "agent";

export interface Schedule {
  id: string;
  projectId: string;
  worktreeId: string;
  prompt: string;
  provider?: string;
  model?: string;
  mode?: "default" | "plan";

  /** Cron expression driving repeat; `null` for a one-shot schedule. */
  cron: string | null;
  /** IANA timezone the cron is evaluated in. */
  timezone: string;
  /** ISO target for one-shot schedules; `null` for recurring. */
  runAt: string | null;

  /** ISO of the next fire; advanced under the lock after each fire. */
  nextRunAt: string;
  lastRunAt: string | null;
  /** Unique even if a one-shot is re-enabled within the same clock tick. */
  lastRunId?: string;
  lastRunSessionId: string | null;
  lastError: string | null;

  source: ScheduleSource;
  enabled: boolean;
  createdAt: string;
  createdBy: string | null;
}

/** Caller-supplied fields; the store assigns ids, timestamps, and `nextRunAt`. */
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

/** A single materialized run of a schedule (for the `runs` surface). */
export interface ScheduleRun {
  firedAt: string;
  sessionId: string | null;
  error: string | null;
}

interface ScheduleIndexEntry {
  id: string;
  nextRunAt: string;
  enabled: boolean;
}

/** Options the schedules consumer needs from its host (injected at startup). */
export interface SchedulesConsumerDeps {
  /** Projects to scan each tick — `{ id, path }` is all this module needs. */
  listProjects: () => Promise<Array<{ id: string; path: string }>>;
  /** Start a new session for a fired schedule. Returns the new session id. */
  startSession: (params: StartScheduledSessionParams) => Promise<{ sessionId: string }>;
  /** Clock injection for tests; defaults to `Date.now`. */
  now?: () => Date;
}

export interface StartScheduledSessionParams {
  /* The schedule that fired; scheduled runs become tasks on the board. */
  scheduleId: string;
  projectId: string;
  worktreeId: string;
  prompt: string;
  provider?: string;
  model?: string;
  mode?: "default" | "plan";
}

// --- CRUD ---

/**
 * Create a schedule, computing its first `nextRunAt` from the cron (recurring)
 * or `runAt` (one-shot). A one-shot whose `runAt` is already in the past fires
 * on the next tick (eager catch-up) rather than being refused.
 */
export async function createSchedule(
  projectPath: string,
  projectId: string,
  input: ScheduleInput
): Promise<Schedule> {
  const cron = input.cron ?? null;
  const timezone = input.timezone || serverTimezone();
  validateTimezone(timezone);

  let nextRunAt: string;
  let runAt: string | null;
  if (cron) {
    validateCron(cron);
    runAt = null;
    nextRunAt = computeNextRunAt(cron, timezone, new Date());
  } else {
    if (!input.runAt) {
      throw new Error("A schedule requires either --cron or --at");
    }
    const parsed = new Date(input.runAt);
    if (Number.isNaN(parsed.getTime())) {
      throw new Error(`Invalid --at timestamp "${input.runAt}"`);
    }
    runAt = parsed.toISOString();
    nextRunAt = runAt;
  }

  const schedule: Schedule = {
    id: randomUUID(),
    projectId,
    worktreeId: input.worktreeId,
    prompt: input.prompt,
    provider: input.provider,
    model: input.model,
    mode: input.mode,
    cron,
    timezone,
    runAt,
    nextRunAt,
    lastRunAt: null,
    lastRunSessionId: null,
    lastError: null,
    source: input.source ?? "user",
    enabled: input.enabled ?? true,
    createdAt: new Date().toISOString(),
    createdBy: input.createdBy ?? null,
  };

  await withLock(projectPath, async () => {
    await writeSchedule(projectPath, schedule);
    await upsertIndexEntry(projectPath, schedule);
  });
  return schedule;
}

/**
 * List a project's schedules, newest first. Disabled schedules are included
 * by default (a paused recurring job is common state); pass
 * `{ includeDisabled: false }` to drop them.
 */
export async function listSchedules(
  projectPath: string,
  options: { includeDisabled?: boolean } = {}
): Promise<Schedule[]> {
  const includeDisabled = options.includeDisabled ?? true;
  const ids = await readScheduleIds(projectPath);
  const schedules: Schedule[] = [];
  for (const id of ids) {
    const schedule = await readSchedule(projectPath, id);
    if (!schedule) continue;
    if (!includeDisabled && !schedule.enabled) continue;
    schedules.push(schedule);
  }
  schedules.sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
  return schedules;
}

export async function getSchedule(
  projectPath: string,
  scheduleId: string
): Promise<Schedule | null> {
  return readSchedule(projectPath, scheduleId);
}

/** Enable or disable a schedule. Returns the updated schedule, or null. */
export async function setScheduleEnabled(
  projectPath: string,
  scheduleId: string,
  enabled: boolean
): Promise<Schedule | null> {
  return withLock(projectPath, async () => {
    const schedule = await readSchedule(projectPath, scheduleId);
    if (!schedule) return null;
    // Re-enabling a recurring schedule whose `nextRunAt` is in the past would
    // fire immediately; recompute it from now so the user gets the next
    // natural occurrence instead of an instant catch-up burst.
    if (enabled && !schedule.enabled && schedule.cron) {
      schedule.nextRunAt = computeNextRunAt(
        schedule.cron,
        schedule.timezone,
        new Date()
      );
    }
    schedule.enabled = enabled;
    await writeSchedule(projectPath, schedule);
    await upsertIndexEntry(projectPath, schedule);
    return schedule;
  });
}

/** Delete a schedule and its run history. Returns true if it existed. */
export async function removeSchedule(
  projectPath: string,
  scheduleId: string
): Promise<boolean> {
  return withLock(projectPath, async () => {
    const schedule = await readSchedule(projectPath, scheduleId);
    if (!schedule) return false;
    await removeWithBackup(projectScheduleFile(projectPath, scheduleId));
    await removeWithBackup(projectScheduleRunsFile(projectPath, scheduleId));
    await removeIndexEntry(projectPath, scheduleId);
    return true;
  });
}

/** Remove a file written by `writeJsonRegistry` along with its `.bak` mirror. */
async function removeWithBackup(file: string): Promise<void> {
  await fs.rm(file, { force: true });
  await fs.rm(`${file}.bak`, { force: true });
}

/** Read the materialized run history for a schedule (newest last). */
export async function listScheduleRuns(
  projectPath: string,
  scheduleId: string
): Promise<ScheduleRun[]> {
  try {
    const content = await fs.readFile(
      projectScheduleRunsFile(projectPath, scheduleId),
      "utf-8"
    );
    const parsed = JSON.parse(content) as unknown;
    return Array.isArray(parsed) ? (parsed as ScheduleRun[]) : [];
  } catch {
    return [];
  }
}

// --- Tick consumer + firing ---

/**
 * Build the schedules tick consumer. The returned function is synchronous: it
 * detaches the project scan as a fire-and-forget promise so the wakeup loop's
 * next tick is never blocked by a session run. Register the result with
 * `scheduler.registerConsumer`.
 */
export function makeSchedulesConsumer(
  deps: SchedulesConsumerDeps,
  fireAndForget: (work: Promise<unknown>) => void
): (now: Date) => void {
  return (now: Date) => {
    fireAndForget(runDueSchedules(now, deps));
  };
}

/**
 * Scan every project for due schedules and fire them. Exported for tests so a
 * fake clock can drive it directly. Failures firing one schedule never abort
 * the scan of the others.
 */
export async function runDueSchedules(
  now: Date,
  deps: SchedulesConsumerDeps
): Promise<void> {
  const projects = await deps.listProjects();
  for (const project of projects) {
    const due = await listDueScheduleIds(project.path, now);
    await Promise.all(
      due.map((id) =>
        tryFireSchedule(project.path, project.id, id, deps).catch((error) => {
          console.error(
            `[schedules] failed firing ${id} in ${project.id}:`,
            error
          );
        })
      )
    );
  }
}

/**
 * Fire a single schedule if it is still due. Does lock → re-read → advance
 * (mark) under the lock, then starts the session outside the lock. Awaiting
 * the returned promise covers the session start, so a test can race two calls
 * and assert exactly one session is started.
 */
export async function tryFireSchedule(
  projectPath: string,
  projectId: string,
  scheduleId: string,
  deps: SchedulesConsumerDeps
): Promise<void> {
  const now = (deps.now ?? (() => new Date()))();

  // Lock → re-read → mark. The marked schedule is what we fire; returning null
  // means a racing tick already claimed it (or it's no longer due/enabled).
  const claimed = await withLock(projectPath, async () => {
    const schedule = await readSchedule(projectPath, scheduleId);
    if (!schedule || !schedule.enabled) return null;
    if (new Date(schedule.nextRunAt).getTime() > now.getTime()) return null;

    const marked = advanceAfterFire(schedule, now);
    await writeSchedule(projectPath, marked);
    await upsertIndexEntry(projectPath, marked);
    return marked;
  });
  if (!claimed) return;

  // Start the session outside the lock so a slow run doesn't hold up other
  // schedules or the next tick.
  const run: ScheduleRun = { firedAt: claimed.lastRunAt, sessionId: null, error: null };
  try {
    const { sessionId } = await deps.startSession({
      scheduleId: claimed.id,
      projectId,
      worktreeId: claimed.worktreeId,
      prompt: claimed.prompt,
      provider: claimed.provider,
      model: claimed.model,
      mode: claimed.mode,
    });
    run.sessionId = sessionId;
  } catch (error) {
    run.error = error instanceof Error ? error.message : String(error);
  }

  // Keep the launch outcome immutable across bookkeeping failures. Wait for
  // both independent writes before releasing the lock, even if one fails.
  await withLock(projectPath, async () => {
    const errors: unknown[] = [];
    let fresh: Schedule | undefined;
    try {
      const { value } = await readJsonRegistry<Schedule | undefined>(
        projectScheduleFile(projectPath, scheduleId),
        { defaultValue: undefined }
      );
      // Only ENOENT confirms removal. An unreadable summary still owns history.
      if (value === undefined) return;
      fresh = value;
    } catch (error) {
      errors.push(error);
    }

    const writes = [appendRun(projectPath, scheduleId, run)];
    if (fresh && fresh.lastRunId === claimed.lastRunId && fresh.lastRunAt === run.firedAt) {
      fresh.lastRunSessionId = run.sessionId;
      fresh.lastError = run.error;
      writes.push(writeSchedule(projectPath, fresh));
    }
    for (const result of await Promise.allSettled(writes)) {
      if (result.status === "rejected") errors.push(result.reason);
    }
    if (errors.length) {
      throw new AggregateError(errors, `Failed to record schedule ${scheduleId} at ${run.firedAt}`);
    }
  });
}

/**
 * Advance a schedule's bookkeeping for a fire at `now`. Recurring schedules
 * get a recomputed `nextRunAt`; one-shots are disabled (consumed). The
 * caller persists the result under the lock.
 */
function advanceAfterFire(schedule: Schedule, now: Date) {
  const next = {
    ...schedule,
    lastRunAt: now.toISOString(),
    lastRunId: randomUUID(),
    lastRunSessionId: null,
    lastError: null,
  };
  if (schedule.cron) {
    next.nextRunAt = computeNextRunAt(schedule.cron, schedule.timezone, now);
  } else {
    // One-shot: consumed. Keep `nextRunAt` in the past but disable so a later
    // tick can't re-fire it.
    next.enabled = false;
  }
  return next;
}

// --- Storage primitives ---

/*
 * Run history is rewritten whole on every fire, so a schedule firing every
 * minute would otherwise grow its runs file (and each rewrite) without bound.
 * Only the newest runs are kept.
 */
export const MAX_SCHEDULE_RUNS = 200;

const INDEX_FILE_NAME = "index.json";
const RUNS_FILE_SUFFIX = ".runs.json";

/*
 * Index reads take the project lock so a rebuilt index (see
 * `readReconciledIndex`) is persisted without racing a concurrent
 * read-modify-write.
 */
async function listDueScheduleIds(projectPath: string, now: Date): Promise<string[]> {
  // Avoid creating a directory and lock on every tick for unscheduled projects.
  try {
    await fs.access(projectSchedulesDir(projectPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const index = await withLock(projectPath, () => readReconciledIndex(projectPath));
  return index
    .filter((entry) => entry.enabled && new Date(entry.nextRunAt).getTime() <= now.getTime())
    .map((entry) => entry.id);
}

export async function readSchedule(
  projectPath: string,
  scheduleId: string
): Promise<Schedule | null> {
  try {
    const content = await fs.readFile(
      projectScheduleFile(projectPath, scheduleId),
      "utf-8"
    );
    return JSON.parse(content) as Schedule;
  } catch {
    return null;
  }
}

async function writeSchedule(projectPath: string, schedule: Schedule): Promise<void> {
  await writeJsonRegistry(projectScheduleFile(projectPath, schedule.id), schedule);
}

async function appendRun(
  projectPath: string,
  scheduleId: string,
  run: ScheduleRun
): Promise<void> {
  // Caller holds the project lock. Never overwrite unreadable history
  // with an empty list, and apply retention by fire time, not completion.
  const file = projectScheduleRunsFile(projectPath, scheduleId);
  const { value: runs } = await readJsonRegistry<ScheduleRun[]>(file, { defaultValue: [] });
  runs.push(run);
  runs.sort((a, b) => a.firedAt.localeCompare(b.firedAt));
  await writeJsonRegistry(file, runs.slice(-MAX_SCHEDULE_RUNS));
}

async function readScheduleIds(projectPath: string): Promise<string[]> {
  const index = await withLock(projectPath, () => readReconciledIndex(projectPath));
  return index.map((entry) => entry.id);
}

/*
 * Index for the list and due-check reads. The index is only a cache of the
 * `<id>.json` files, so its ids are checked against a directory listing (a
 * cheap readdir) and, if they differ, it is rebuilt from the files. That
 * repairs an index the pre-#470 code truncated to a subset of the schedules
 * after a failed read, and drops entries whose file is gone. Every tick runs
 * this, so a stale index self-heals within one tick. Must be called under
 * the project lock.
 */
async function readReconciledIndex(projectPath: string): Promise<ScheduleIndexEntry[]> {
  const index = await readIndex(projectPath);
  const fileIds = await scanScheduleIds(projectPath);
  if (sameIds(index, fileIds)) return index;
  return rebuildIndex(projectPath, "out of sync with the schedule files");
}

function sameIds(index: ScheduleIndexEntry[], fileIds: string[]): boolean {
  if (index.length !== fileIds.length) return false;
  const files = new Set(fileIds);
  return index.every((entry) => files.has(entry.id));
}

/*
 * Index as stored, for read-modify-write updates. A missing index falls back
 * to the directory scan and an unreadable one is rebuilt from it — never
 * treated as empty, which let the next upsert write back an index holding
 * only one entry and silently drop every other schedule (issue #470). Must
 * be called under the project lock.
 */
async function readIndex(projectPath: string): Promise<ScheduleIndexEntry[]> {
  const file = projectSchedulesIndexFile(projectPath);
  let content: string;
  try {
    content = await fs.readFile(file, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // No index yet (first schedule being created) or it was deleted: the
    // scan is authoritative and the caller's next write persists it.
    return indexFromScheduleFiles(projectPath);
  }
  try {
    return parseIndex(JSON.parse(content));
  } catch (error) {
    return rebuildIndex(projectPath, `unreadable (${(error as Error).message})`);
  }
}

/** Throws unless `value` is an array of well-formed index entries. */
function parseIndex(value: unknown): ScheduleIndexEntry[] {
  if (!Array.isArray(value) || !value.every(isIndexEntry)) {
    throw new Error("index is not an array of schedule entries");
  }
  return value;
}

function isIndexEntry(value: unknown): value is ScheduleIndexEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.id === "string" &&
    typeof entry.nextRunAt === "string" &&
    typeof entry.enabled === "boolean"
  );
}

async function indexFromScheduleFiles(projectPath: string): Promise<ScheduleIndexEntry[]> {
  const index: ScheduleIndexEntry[] = [];
  for (const id of await scanScheduleIds(projectPath)) {
    const schedule = await readSchedule(projectPath, id);
    if (schedule) index.push(toIndexEntry(schedule));
  }
  return index;
}

/*
 * Persist the rebuilt index so every subsequent tick doesn't rescan the
 * directory and log the same problem again.
 */
async function rebuildIndex(
  projectPath: string,
  reason: string
): Promise<ScheduleIndexEntry[]> {
  const index = await indexFromScheduleFiles(projectPath);
  console.warn(
    `[schedules] index ${projectSchedulesIndexFile(projectPath)} was ${reason}; rebuilt it from ${index.length} schedule file(s)`
  );
  await writeIndex(projectPath, index);
  return index;
}

/** Schedule ids from the `<id>.json` files in the schedules directory. */
async function scanScheduleIds(projectPath: string): Promise<string[]> {
  let files: string[];
  try {
    files = await fs.readdir(projectSchedulesDir(projectPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return files
    .filter(
      (file) =>
        file.endsWith(".json") &&
        file !== INDEX_FILE_NAME &&
        !file.endsWith(RUNS_FILE_SUFFIX)
    )
    .map((file) => file.slice(0, -".json".length))
    .filter(isSafeId);
}

function toIndexEntry(schedule: Schedule): ScheduleIndexEntry {
  return {
    id: schedule.id,
    nextRunAt: schedule.nextRunAt,
    enabled: schedule.enabled,
  };
}

async function upsertIndexEntry(projectPath: string, schedule: Schedule): Promise<void> {
  const index = await readIndex(projectPath);
  const entry = toIndexEntry(schedule);
  const idx = index.findIndex((e) => e.id === schedule.id);
  if (idx === -1) index.push(entry);
  else index[idx] = entry;
  await writeIndex(projectPath, index);
}

async function removeIndexEntry(projectPath: string, scheduleId: string): Promise<void> {
  const index = await readIndex(projectPath);
  const next = index.filter((entry) => entry.id !== scheduleId);
  await writeIndex(projectPath, next);
}

async function writeIndex(projectPath: string, index: ScheduleIndexEntry[]): Promise<void> {
  await writeJsonRegistry(projectSchedulesIndexFile(projectPath), index, {
    validate: parseIndex,
  });
}

// Queue local callers to avoid contention, then serialize with other
// Controller processes editing the same schedules directory.
const locks = new Map<string, Promise<unknown>>();

function withLock<T>(projectPath: string, run: () => Promise<T>): Promise<T> {
  const dir = projectSchedulesDir(projectPath);
  const previous = locks.get(dir) ?? Promise.resolve();
  const next = previous.then(async () => {
    await fs.mkdir(dir, { recursive: true });
    const release = await lock(dir, {
      stale: 30_000,
      update: 5_000,
      retries: { retries: 50, minTimeout: 20, maxTimeout: 100 },
    });
    try {
      return await run();
    } finally {
      await release();
    }
  });
  locks.set(
    dir,
    next.then(
      () => undefined,
      () => undefined
    )
  );
  return next;
}
