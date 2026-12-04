/*
 * Wiring that lets agents reach the unified `controller` CLI (issues #109, #130, #187).
 *
 * On startup we copy the CLI to `<orchestratorHome>/bin/controller` and the
 * same dir for `controller-browser` (deprecated alias for the old issue-#109
 * path). The absolute install path is the **robust handle**: it survives any
 * provider that strips or sanitizes env, and it stays valid across rebuilds
 * because the install step is idempotent and always rewrites the binary.
 *
 * For providers that inherit the spawned environment (Codex app-server, Anita,
 * Claude) we also prepend the install dir to `PATH`, so a bare `controller
 * skills describe <name>` invocation resolves inside the agent's shell. This
 * makes the documented workflow work as written (see issue #187) without
 * requiring a manual symlink into `~/.local/bin`. The absolute path remains
 * the documented fallback for any provider that drops PATH.
 *
 * Before installing, we also remove the legacy `~/.local/bin/controller`
 * workaround the issue originally documented — but only when the symlink
 * resolves into our own bundle. A user-authored binary named `controller`
 * somewhere on PATH is left strictly alone; the cleanup targets the documented
 * workaround, not the name.
 *
 * The server URL is published to a runtime file the CLI reads. We also inject
 * `CONTROLLER_SERVER_URL` as a fast path for agents that inherit env vars but
 * drop the runtime-file lookup (Claude, Anita); the CLI checks the env var
 * before falling back to the file.
 */

import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mergePathEntries } from "./shell-env.js";
import { orchestratorHome } from "./paths.js";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

/** Source `cli` dir, remapped out of `app.asar` to the unpacked copy when packaged. */
function cliSourceDir(): string {
  return path
    .resolve(moduleDir, "../../cli")
    .replace(/app\.asar(?!\.unpacked)/, "app.asar.unpacked");
}

/**
 * True for any source dev server, including standalone development.
 *
 * A dev instance shares `CONTROLLER_HOME` state (projects, worktrees,
 * sessions), but must not touch the app's CLI install or runtime file:
 * overwriting `bin/controller` swaps in the branch-under-development's CLI,
 * and overwriting `controller-runtime.json` points every env-less CLI
 * caller at the dev server — and at a dead port once it stops.
 */
export function isDevInstance(): boolean {
  return process.env.CONTROLLER_DEV_INSTANCE === "1";
}

/**
 * Root that holds the CLI install (`bin/`) and the runtime file. The app
 * uses the Controller home itself; each dev launch gets a distinct `dev/`
 * subdir so its CLI and URL never clobber another server's. The CLI resolves the runtime
 * file as a sibling of its own `bin/` dir first, so agents spawned by the
 * dev server (whose preamble points at `dev/bin/controller`) reach the dev
 * server even when their env is sanitized.
 */
function controllerCliRoot(): string {
  if (!isDevInstance()) return orchestratorHome();
  const checkoutId = createHash("sha256").update(path.resolve(process.cwd())).digest("hex").slice(0, 16);
  const launchId = process.env.CONTROLLER_DEV_LAUNCH_ID ?? String(process.pid);
  return path.join(orchestratorHome(), "dev", `${checkoutId}-${launchId}`);
}

/** Stable absolute path the unified CLI is installed to. */
export function controllerCliInstalledPath(): string {
  return path.join(controllerCliRoot(), "bin", "controller");
}

/**
 * The CLI's install path wrapped in single quotes for safe interpolation
 * into shell command strings — the documented "absolute-path fallback"
 * for providers that drop `PATH` (issue #187, issue #223 follow-up).
 *
 * macOS's default home is `~/Library/Application Support/Controller/`,
 * which contains a literal space. Without quoting, an agent that copies
 * the preamble's example command verbatim runs
 *   `/Users/x/Library/Application Support/Controller/bin/controller …`
 * and the shell splits at `Application`, failing before reaching the CLI.
 * Quoting here makes the same example work on every supported platform
 * and any `CONTROLLER_HOME` the user picks.
 *
 * Internal single quotes are escaped per POSIX (`'…'\''…'`) so the
 * function is safe to use regardless of what the home resolves to. Pure
 * path string — no shell metacharacters are interpreted; consumers that
 * need to *execute* the path should still do so via a shell that handles
 * quoting at the boundary (most CLI invocations through `bash -lc …` or
 * `child_process.spawn` already do).
 */
export function controllerCliShellPath(): string {
  return shellQuote(controllerCliInstalledPath());
}

/**
 * Wrap a path in single quotes for safe interpolation into a shell
 * command. Internal `'` are escaped as `'\''` per POSIX. Exported for
 * testing and for any future caller that needs the same treatment.
 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Directory the CLI is installed to. Prepending it to PATH makes the bare
 *  `controller` command resolvable from agent and terminal shells (issue #187). */
export function controllerCliBinDir(): string {
  return path.dirname(controllerCliInstalledPath());
}

function controllerRuntimeFile(): string {
  return path.join(controllerCliRoot(), "controller-runtime.json");
}

/**
 * Authoritative port the server is bound to, set from `server.listen`'s
 * callback in `server/index.ts`. When defined, every reader of the server
 * URL (`serverPort()`, `serverUrl()`, `controllerAgentEnv()`, the runtime
 * file writer) sees the same value, so a port that drifted from
 * `process.env.PORT` — collision walk, restart on a different port — can't
 * leave the runtime file, the agent env, and the actual listener all
 * pointing at different numbers. Pre-listen it stays `undefined` and
 * `serverPort()` falls back to `process.env.PORT` (or 3100).
 *
 * Module-scoped intentionally: the same Node process owns the listener and
 * every spawned agent, so a single source of truth is correct.
 */
let boundServerPort: number | undefined;

export function serverPort(): number {
  if (boundServerPort !== undefined) return boundServerPort;
  const parsed = Number(process.env.PORT);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 3100;
}

export function serverUrl(): string {
  return `http://localhost:${serverPort()}`;
}

/**
 * Set the actual port the server is bound to. Called from
 * `server/index.ts`'s `server.listen` callback so every subsequent reader
 * (the runtime file, every `controllerAgentEnv()` invocation, future callers)
 * agrees on the same authoritative URL. Exported alongside `serverPort()`
 * so tests can drive the cache explicitly.
 */
export function setBoundServerPort(port: number): void {
  boundServerPort = port;
}

/**
 * Clear the bound-port cache. Test-only escape hatch — the cache is meant
 * to be set once per process, but tests for `serverPort()` need to reset
 * it back to the env-var fallback so the existing assertions stay
 * meaningful regardless of which test ran first.
 */
export function resetBoundServerPort(): void {
  boundServerPort = undefined;
}

/**
 * Write the runtime file the CLI reads when its `CONTROLLER_SERVER_URL`
 * env var is unset. Always uses the *actual* bound port the caller passes
 * in, not `process.env.PORT`, so a port that drifted from the env var
 * (auto-walk on collision, restart on a different port, …) doesn't leave
 * the file pointing at a dead URL — that bug bit the issue-1740 handoff
 * when the file was written with a stale 3165 while the server was
 * actually listening on 4500.
 */
export async function writeControllerRuntimeFile(port: number): Promise<void> {
  await fs.writeFile(
    controllerRuntimeFile(),
    `${JSON.stringify({ serverUrl: `http://localhost:${port}` }, null, 2)}\n`,
    "utf-8"
  );
}

/**
 * Copy the unified CLI (and the `controller-browser` alias) to their stable
 * install paths and publish the server URL. Idempotent; safe on every startup.
 *
 * The runtime file is now written *inside* `server.listen`'s callback with
 * the actual bound port (see `writeControllerRuntimeFile`); this entry
 * point still publishes `serverUrl()` so any pre-listen agent env that
 * wants to reach the server has a usable URL. After listen binds, the
 * callback overwrites it with the authoritative port.
 */
export async function installControllerCli(): Promise<void> {
  const binDir = path.dirname(controllerCliInstalledPath());
  await fs.mkdir(binDir, { recursive: true });

  for (const name of ["controller", "controller-browser"]) {
    const dest = path.join(binDir, name);
    await fs.copyFile(path.join(cliSourceDir(), name), dest);
    await fs.chmod(dest, 0o755);
  }

  // Best-effort: remove the `~/.local/bin/controller` workaround the issue
  // originally documented. Only targets symlinks/files whose `realpath` lands
  // inside our own bundle, so a user-authored binary named `controller` is
  // left strictly alone.
  await removeLegacyControllerSymlinks().catch(() => {});

  await writeControllerRuntimeFile(serverPort());
}

/**
 * Directories to scan for the legacy `controller` workaround. Kept narrow on
 * purpose — only the directories the issue itself suggested. We deliberately
 * do not walk the whole `PATH` because the cleanup is "remove the
 * documented workaround", not "police the user's PATH".
 */
function legacySymlinkDirs(): string[] {
  return [path.join(os.homedir(), ".local", "bin")];
}

function legacySymlinkNames(): string[] {
  return ["controller", "controller-browser"];
}

/**
 * Remove the `controller` / `controller-browser` workaround files the issue
 * originally pointed users at, but only when they actually resolve into our
 * own CLI bundle. A user-authored `controller` binary the user wrote
 * themselves is left alone — we compare the candidate's `realpath` against
 * the bundled source dir, not just the name.
 *
 * Best-effort by design: any failure is swallowed. Never blocks startup.
 * Exposed for testing.
 */
export async function removeLegacyControllerSymlinks(): Promise<void> {
  const sourceDir = cliSourceDir();
  for (const dir of legacySymlinkDirs()) {
    for (const name of legacySymlinkNames()) {
      const candidate = path.join(dir, name);
      let resolved: string;
      try {
        resolved = await fs.realpath(candidate);
      } catch {
        // Missing or unreadable — nothing to clean up here.
        continue;
      }
      // Only remove candidates that ultimately point at our bundled CLI. A
      // user-authored `controller` somewhere on `PATH` is left strictly
      // alone; the cleanup targets the documented workaround, not the name.
      if (resolved !== sourceDir && !resolved.startsWith(sourceDir + path.sep)) {
        continue;
      }
      try {
        await fs.unlink(candidate);
      } catch {
        // Best-effort: permission issues, races, etc. are not fatal.
      }
    }
  }
}

/** Best-effort environment for agents that inherit it (Claude, Anita, Codex).
 *
 *  Layers four things on top of the inherited env:
 *  - `CONTROLLER_SERVER_URL` so the CLI can skip the runtime-file lookup.
 *  - `CONTROLLER_HOME` with the resolved Controller home, so the CLI (and
 *    any future tool) can locate state without re-implementing the
 *    platform-aware resolution from `paths.ts` (issue #223).
 *  - `PATH` with `<orchestratorHome>/bin` prepended so a bare `controller`
 *    invocation resolves inside the agent's shell (issue #187). Existing
 *    entries are kept first and the bin dir is appended only if missing,
 *    matching the dedup behavior of `mergePathEntries`.
 *  - `CONTROLLER_SESSION_ID` (optional, issue #353) so the agent's own
 *    CLI invocations can use `--parent self` to refer to itself when
 *    spawning child sessions. Only set when the orchestrator knows the
 *    session id at spawn time — i.e. resumed / queue-replay sessions
 *    where the id comes from the persisted `resumeSessionId`. Brand-new
 *    sessions get their id from the agent's first `run.started` event,
 *    so the env var is empty for them; the CLI surfaces a clear error
 *    telling the agent to use `controller sessions list` to find its
 *    own id instead.
 *
 *  Providers that sanitize env vars are still expected to invoke the CLI by
 *  its absolute install path; that path is what the agent preamble and the
 *  managed browser skill document.
 */
export function controllerAgentEnv(
  options?: { sessionId?: string; taskId?: string; portOffset?: number }
): Record<string, string> {
  const basePath = process.env.PATH ?? "";
  // A dev instance usually inherits a PATH that already holds the app's
  // `<home>/bin` (it was started from an app agent or terminal). Put the dev
  // bin first and drop the app's, so a bare `controller` runs the branch's
  // CLI instead of the app's. The app instance keeps the append-if-missing
  // behavior.
  const mergedPath = isDevInstance()
    ? mergePathEntries(
        controllerCliBinDir(),
        basePath
          .split(":")
          .filter((entry) => entry.trim() !== path.join(orchestratorHome(), "bin"))
          .join(":")
      )
    : mergePathEntries(basePath, controllerCliBinDir());
  const env: Record<string, string> = {
    CONTROLLER_SERVER_URL: serverUrl(),
    CONTROLLER_HOME: orchestratorHome(),
    PATH: mergedPath,
  };
  // `CONTROLLER_SESSION_ID` is set only when the orchestrator knows the
  // id at spawn time. Stamping an empty value would make the CLI think
  // the env was set but to an invalid id, so we omit the key entirely
  // for brand-new sessions and let the CLI's `--parent self` handler
  // surface a clear "the env var is not set" error.
  if (options?.sessionId) {
    env.CONTROLLER_SESSION_ID = options.sessionId;
  }
  // `CONTROLLER_TASK_ID` lets `controller tasks ... self` resolve on a task
  // session's first turn, before the session id is known.
  if (options?.taskId) env.CONTROLLER_TASK_ID = options.taskId;
  if (options?.portOffset !== undefined) env.PORT_OFFSET = String(options.portOffset);
  return env;
}
