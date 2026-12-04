import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";

/*
 * Centralizes every Controller-owned path on disk.
 *
 * The orchestrator's home directory lives in the platform-appropriate
 * location (issue #223):
 *
 *   1. `process.env.CONTROLLER_HOME` — canonical override (documented in README)
 *   2. Platform default:
 *        macOS  → ~/Library/Application Support/Controller
 *        Linux  → ${XDG_STATE_HOME:-~/.local/state}/Controller
 *        other  → ~/coding-orchestrator (legacy fallback; future work will
 *                 add a native convention for Windows)
 *
 * macOS's `Application Support` and Linux's `XDG_STATE_HOME` are the
 * platform-sanctioned homes for app state; neither triggers TCC prompts.
 *
 * Pre-223 installs had state in `~/coding-orchestrator/`. There is no
 * automatic migration — users with an existing install move the directory
 * to the new home by hand before starting the new build (see the README).
 * The path is computed the same way everywhere, so as long as the move
 * lands the contents at the new location, the server picks them up.
 */

/*
 * Ids used as file-name components (sessions, schedules, queues, focus and
 * goal sidecars) must never escape their store directory (issue #453).
 * Express decodes route params, so `..%2F..%2Fx` would otherwise resolve
 * outside the store. Real ids are uuids (Claude, Codex, schedules) or
 * slug-like strings, so dots and separators are rejected outright.
 */
const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** Thrown when an id is not safe to use as a file-name component. */
export class InvalidIdError extends Error {
  constructor(kind: string, id: string) {
    super(`Invalid ${kind} id: ${JSON.stringify(id)}`);
    this.name = "InvalidIdError";
  }
}

export function isSafeId(id: string): boolean {
  return SAFE_ID_PATTERN.test(id);
}

/** Throws `InvalidIdError` unless `id` is safe to embed in a file name. */
export function assertSafeId(id: string, kind = "resource"): void {
  if (!isSafeId(id)) throw new InvalidIdError(kind, id);
}

export function orchestratorHome(): string {
  const override = process.env.CONTROLLER_HOME?.trim();
  if (override) return override;
  return defaultHomeForPlatform();
}

/** Opaque identity for comparing Controller homes across local server processes. */
export function controllerHomeId(): string {
  const resolved = path.resolve(orchestratorHome());
  let identity: string;
  try {
    const stats = statSync(resolved, { bigint: true });
    if (!stats.isDirectory()) throw new Error(`Controller home is not a directory: ${resolved}`);
    identity = stats.ino > 0n
      ? `inode:${stats.dev}:${stats.ino}`
      : `path:${realpathSync.native(resolved)}`;
  } catch (error) {
    if (!isMissingPath(error)) throw error;
    const missing: string[] = [];
    let ancestor = resolved;
    for (;;) {
      try {
        identity = `path:${path.join(realpathSync.native(ancestor), ...missing)}`;
        break;
      } catch (ancestorError) {
        if (!isMissingPath(ancestorError)) throw ancestorError;
        missing.unshift(path.basename(ancestor));
        ancestor = path.dirname(ancestor);
      }
    }
  }
  return createHash("sha256").update(identity).digest("hex");
}

function isMissingPath(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * Platform-appropriate default home. macOS gets `Application Support`,
 * Linux follows `XDG_STATE_HOME`, everything else falls back to the
 * legacy top-level dot-less directory so the change is contained.
 */
export function defaultHomeForPlatform(): string {
  const platform = process.platform;
  if (platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Controller");
  }
  if (platform === "linux") {
    const xdgState = process.env.XDG_STATE_HOME?.trim();
    const base = xdgState && xdgState !== "" ? xdgState : path.join(os.homedir(), ".local", "state");
    return path.join(base, "Controller");
  }
  return path.join(os.homedir(), "coding-orchestrator");
}

/** Ensure the orchestrator home directory exists. */
export async function ensureOrchestratorHome(): Promise<void> {
  const { mkdir } = await import("node:fs/promises");
  await mkdir(orchestratorHome(), { recursive: true });
}

// --- Projects ---

export function projectsFile(): string {
  return path.join(orchestratorHome(), "projects.json");
}

// --- API Keys ---

export function apiKeysFile(): string {
  return path.join(orchestratorHome(), "api-keys.json");
}

// --- Agents ---

export function agentSettingsFile(): string {
  return path.join(orchestratorHome(), "agents.json");
}

// --- Integrations ---

/** Non-secret connection registry (names, modes, config). */
export function integrationsFile(): string {
  return path.join(orchestratorHome(), "integrations.json");
}

/** Encrypted-at-rest store for connection secrets (tokens, passwords, keys). */
export function integrationSecretsFile(): string {
  return path.join(orchestratorHome(), "integration-secrets.json");
}

// --- Worktrees ---

export function worktreesRoot(): string {
  return path.join(orchestratorHome(), "worktrees");
}

export function projectWorktreesDir(projectId: string): string {
  return path.join(worktreesRoot(), projectId);
}

export function worktreePath(projectId: string, name: string): string {
  return path.join(projectWorktreesDir(projectId), name);
}

export function worktreesRegistryFile(): string {
  return path.join(orchestratorHome(), "worktrees.json");
}

// --- Session Focus ---

/**
 * Directory holding per-session focus sidecars. Controller-owned
 * focus-queue state lives here, keyed by the provider-generated
 * (globally unique) session id, rather than on the
 * orchestrator-owned `.coding-agent/sessions/<id>.json` file. The
 * separation survives any future provider that re-introduces an
 * on-disk writer (it would silently drop unknown top-level
 * fields) and legacy resumed sessions the agent still
 * co-writes via the `.coding-agent/sessions/` fallback. See
 * #139 / #165.
 */
export function sessionFocusDir(): string {
  return path.join(orchestratorHome(), "focus");
}

/** Per-session focus sidecar, keyed by the session id. */
export function sessionFocusFile(sessionId: string): string {
  assertSafeId(sessionId, "session");
  return path.join(sessionFocusDir(), `${sessionId}.json`);
}

// --- Tasks ---

/** Directory holding one JSON record per task (`<taskId>.json`). */
export function tasksDir(): string {
  return path.join(orchestratorHome(), "tasks");
}

/** Per-task record, keyed by the task id. */
export function taskFile(taskId: string): string {
  assertSafeId(taskId, "task");
  return path.join(tasksDir(), `${taskId}.json`);
}

/**
 * Marker written once the one-time radar → tasks backfill has run, so it
 * never runs twice. Lives outside `tasksDir()` so listing tasks never sees it.
 */
export function tasksBackfillMarkerFile(): string {
  return path.join(orchestratorHome(), "tasks-backfill.json");
}

// --- Session Goals (issue #339) ---

/**
 * Directory holding per-session goal sidecars. Goals are the
 * condition-driven complement to the focus queue (issue #339): the
 * session can carry a `condition` + cap (`maxTurns` / `expiresAt`) that
 * the `GoalEvaluator` consumer evaluates after every turn. Goals live
 * in a sibling directory to `focus` so the two Controller-owned sidecars
 * never share a file path — a focus write must never clobber a goal
 * (or vice versa) and a malformed goal file must not break focus reads.
 */
export function sessionGoalsDir(): string {
  return path.join(orchestratorHome(), "goals");
}

/** Per-session goal sidecar, keyed by the session id. */
export function sessionGoalFile(sessionId: string): string {
  assertSafeId(sessionId, "session");
  return path.join(sessionGoalsDir(), `${sessionId}.json`);
}

// --- Session & Event Storage ---

/**
 * Per-project storage root for Controller-owned session, event, and
 * attachment files. Lives under the Controller home — NOT in the
 * project working tree.
 *
 * Controller previously stored these in `<project>/.coding-agent/`, but
 * that is exactly the directory the `anita` CLI falls back to for its
 * own session storage when no `.anita/sessions/` exists (see the CLI's
 * `resolveStorageBase`). With both processes writing
 * `.coding-agent/events/<sessionId>.jsonl`, every transcript event was
 * recorded twice — once in the CLI's native shape, once in
 * Controller's normalized shape. Owning a directory outside the project
 * tree removes the shared namespace entirely.
 *
 * Keyed by a hash of the absolute project path so each project/worktree
 * gets an isolated, stable directory and `getSessions` keeps returning
 * only that location's sessions.
 */
export function projectStoreDir(projectPath: string): string {
  const resolved = path.resolve(projectPath);
  const key = createHash("sha256").update(resolved).digest("hex").slice(0, 16);
  return path.join(orchestratorHome(), "projects", `${path.basename(resolved)}-${key}`);
}

// --- Schedules ---

/**
 * Directory holding a project's schedule files. Lives alongside the
 * project's session/event storage under the Controller home (keyed by a
 * hash of the absolute project path), NOT in the project working tree.
 * See `projectStoreDir` for the keying rationale.
 */
export function projectSchedulesDir(projectPath: string): string {
  return path.join(projectStoreDir(projectPath), "schedules");
}

/** Per-schedule JSON file, keyed by the schedule's uuid. */
export function projectScheduleFile(projectPath: string, scheduleId: string): string {
  assertSafeId(scheduleId, "schedule");
  return path.join(projectSchedulesDir(projectPath), `${scheduleId}.json`);
}

/**
 * Index file listing `{ id, nextRunAt, enabled }` for every schedule so a
 * cold-start tick can find due schedules without reading every file.
 */
export function projectSchedulesIndexFile(projectPath: string): string {
  return path.join(projectSchedulesDir(projectPath), "index.json");
}

/** Per-schedule run history (materialized sessions), keyed by schedule id. */
export function projectScheduleRunsFile(projectPath: string, scheduleId: string): string {
  assertSafeId(scheduleId, "schedule");
  return path.join(projectSchedulesDir(projectPath), `${scheduleId}.runs.json`);
}

// --- Terminal Tabs ---

export function terminalTabsRegistryFile(): string {
  return path.join(orchestratorHome(), "terminal-tabs.json");
}

// --- Session Message Queues ---

/** Directory holding per-session enqueued-message files. */
export function sessionQueuesDir(): string {
  return path.join(orchestratorHome(), "queues");
}

/** Per-session queue file, keyed by the provider-generated session id. */
export function sessionQueueFile(sessionId: string): string {
  assertSafeId(sessionId, "session");
  return path.join(sessionQueuesDir(), `${sessionId}.json`);
}

// --- Session Collision Quarantine (issue #437) ---

/**
 * Directory holding quarantined copies of legacy duplicate session
 * records. The collision-detection helper walks every per-worktree
 * store; when the same session id lives in more than one, the user
 * can pick one owner and have the others archived into a
 * timestamped folder under here so the unique transcript data is
 * preserved on disk instead of being silently dropped. Each repair
 * run produces its own subdirectory so multiple repairs over time
 * don't clobber each other.
 */
export function sessionCollisionQuarantineDir(): string {
  return path.join(orchestratorHome(), "session-collisions");
}

/** Manifest describing one quarantine run. */
export function sessionCollisionQuarantineFile(runId: string): string {
  return path.join(sessionCollisionQuarantineDir(), `${runId}.json`);
}

// --- Shortcut Bindings ---

/**
 * Persisted keyboard shortcut overrides for the focus-queue. Lives in the
 * Controller home so it survives across browsers on the same machine
 * (issue #235). The defaults are baked into the client; this file only
 * stores user overrides keyed by action id.
 */
export function shortcutBindingsFile(): string {
  return path.join(orchestratorHome(), "shortcuts.json");
}

// --- Unified Skills ---

/** Directory holding the app-owned unified skill catalog. */
export function unifiedSkillsDir(): string {
  return path.join(orchestratorHome(), "skills");
}

/** Per-skill directory under the unified catalog. */
export function unifiedSkillDir(skillName: string): string {
  return path.join(unifiedSkillsDir(), skillName);
}

/** Path to a unified skill's SKILL.md file. */
export function unifiedSkillFile(skillName: string): string {
  return path.join(unifiedSkillDir(skillName), "SKILL.md");
}

// --- Memory (issue #350) ---

/**
 * Root directory holding the Controller-owned memory layer. Notes
 * live under `<root>/<scope>/notes/<slug>.md` and the per-scope
 * always-on snippet lives at `<root>/<scope>/pinned.md`. The
 * two scopes are `global` (shared across every session) and
 * `projects/<projectId>` (scoped to one onboarded project). Slugs
 * are generated as `<YYYY-MM-DDTHH-MM>-<kebab-title>` at write time
 * so writes never collide and ordering is preserved by filename.
 */
export function memoryDir(): string {
  return path.join(orchestratorHome(), "memory");
}

/** Directory for one memory scope (`global` or `projects/<projectId>`). */
export function memoryScopeDir(scope: "global" | "project", projectId?: string): string {
  if (scope === "global") return path.join(memoryDir(), "global");
  if (!projectId) {
    throw new Error("memoryScopeDir: project scope requires a projectId");
  }
  return path.join(memoryDir(), "projects", projectId);
}

/** Path to a memory note's `.md` file. */
export function memoryNoteFile(
  scope: "global" | "project",
  slug: string,
  projectId?: string,
): string {
  return path.join(memoryScopeDir(scope, projectId), "notes", `${slug}.md`);
}

/** Path to a memory scope's `pinned.md` file. */
export function memoryPinnedFile(
  scope: "global" | "project",
  projectId?: string,
): string {
  return path.join(memoryScopeDir(scope, projectId), "pinned.md");
}
