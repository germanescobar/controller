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
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mergePathEntries } from "./shell-env.js";
import { orchestratorHome } from "./paths.js";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const execFileAsync = promisify(execFile);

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
 * Oldest `node` the launcher accepts when the bundled runtime is unavailable.
 * The CLI needs global `fetch` and `AbortSignal.timeout` and is installed as
 * an explicit `.mjs` module, so it does not depend on ESM syntax detection.
 */
export const CONTROLLER_CLI_MIN_NODE_MAJOR = 18;

/**
 * Directories a Finder/Dock/desktop-launched app inherits on macOS and Linux
 * before any login shell runs. The startup self-check runs the installed CLI
 * with exactly this PATH, so it proves the CLI works without NVM, Homebrew, or
 * any other user-managed `node` (issue #565).
 */
/** How long a launcher waits for a concurrent AppImage extraction to finish. */
const APPIMAGE_LOCK_TIMEOUT_SECONDS = 300;

export const GUI_SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/**
 * Runtime sources bundled with this Controller build. The server runs inside
 * the Electron main process in packaged builds, so `process.execPath` is the
 * app binary, which behaves as Node under `ELECTRON_RUN_AS_NODE=1` (in dev it
 * is `node` itself and ignores the variable).
 *
 * An AppImage's `execPath` lives in a mount that disappears when the app
 * quits, so the launcher also records the stable `$APPIMAGE` file. It never
 * runs the CLI *through* the AppImage runtime: that needs FUSE, mounts the
 * image on every call, and in extract-and-run mode (no FUSE) prints every
 * extracted path to stdout ahead of the CLI's output. Instead it extracts the
 * image once, silently, into `appImage.cacheDir` and runs the extracted
 * binary directly.
 */
export interface ControllerCliRuntimeSources {
  bundledRuntime: string;
  appImage?: { file: string; executable: string; cacheDir: string };
}

export function controllerCliRuntimeSources(): ControllerCliRuntimeSources {
  const appImage = process.env.APPIMAGE?.trim();
  return {
    bundledRuntime: process.execPath,
    ...(appImage && appImage !== process.execPath
      ? {
          appImage: {
            file: appImage,
            executable: path.basename(process.execPath),
            cacheDir: path.join(controllerCliRoot(), "runtime-cache", "appimage"),
          },
        }
      : {}),
  };
}

/**
 * POSIX `sh` launcher installed as `<bin>/controller` (issue #565).
 *
 * The CLI used to be installed with a `#!/usr/bin/env node` shebang, which
 * fails with `env: node: No such file or directory` whenever the caller's
 * PATH has no `node` — the default for GUI-launched apps and sanitized agent
 * shells. The launcher runs the CLI module with the runtime bundled in the
 * Controller app first (for an AppImage: the live mount, then a cached
 * extraction of the `.AppImage` file), falls back to a supported `node` on
 * PATH, and otherwise exits 127 with a diagnostic that names what it tried
 * and how to fix it. Only the CLI writes to stdout, so JSON output stays
 * machine-readable. `controller --runtime` prints the runtime it would use.
 */
export function renderControllerCliLauncher(
  options: { cliModule: string } & ControllerCliRuntimeSources
): string {
  const min = CONTROLLER_CLI_MIN_NODE_MAJOR;
  const appImage = options.appImage;
  const appImageBlock = appImage
    ? `
# AppImage fallback: extract the image once (output discarded), keyed by its
# size and mtime, and run the extracted binary directly.
APPIMAGE_FILE=${shellQuote(appImage.file)}
APPIMAGE_CACHE=${shellQuote(appImage.cacheDir)}
APPIMAGE_EXE=${shellQuote(appImage.executable)}
appimage_status="missing; was Controller moved, updated, or deleted?"
# Runs while holding the cache lock: nothing else writes the cache, so drop
# stale copies and crashed stagings, extract, and publish to the absent target.
extract_appimage() {
  [ -x "$extracted" ] && return 0
  for old in "$APPIMAGE_CACHE"/* "$APPIMAGE_CACHE"/.staging-*; do
    [ -e "$old" ] && rm -rf "$old"
  done
  staging="$APPIMAGE_CACHE/.staging-$$"
  if mkdir "$staging" &&
    (cd "$staging" && "$APPIMAGE_FILE" --appimage-extract </dev/null >/dev/null 2>&1) &&
    [ -x "$staging/squashfs-root/$APPIMAGE_EXE" ]; then
    mv "$staging" "$APPIMAGE_CACHE/$stamp"
  fi
  rm -rf "$staging"
}
if [ -f "$APPIMAGE_FILE" ]; then
  stamp=$(stat -c '%s-%Y' "$APPIMAGE_FILE" 2>/dev/null || stat -f '%z-%m' "$APPIMAGE_FILE" 2>/dev/null)
  extracted="$APPIMAGE_CACHE/$stamp/squashfs-root/$APPIMAGE_EXE"
  if [ -n "$stamp" ] && ! [ -x "$extracted" ] && mkdir -p "$APPIMAGE_CACHE"; then
    # One extraction at a time, so concurrent cold starts wait for the winner
    # and reuse its copy instead of each publishing ~the unpacked app size.
    # flock (util-linux) is released by the kernel if a holder dies; without
    # it, an atomic mkdir lock naming its owner's pid is the fallback.
    if command -v flock >/dev/null 2>&1; then
      (
        flock -w ${APPIMAGE_LOCK_TIMEOUT_SECONDS} 9 || exit 1
        extract_appimage
      ) 9>"$APPIMAGE_CACHE/.lock"
    else
      lock="$APPIMAGE_CACHE/.lock.d"
      waited=0
      locked=
      while :; do
        if mkdir "$lock" 2>/dev/null; then
          locked=1
          break
        fi
        owner=$(cat "$lock/pid" 2>/dev/null)
        if [ -n "$owner" ] && ! kill -0 "$owner" 2>/dev/null; then
          rm -rf "$lock"
          continue
        fi
        [ -x "$extracted" ] || [ "$waited" -ge ${APPIMAGE_LOCK_TIMEOUT_SECONDS} ] && break
        sleep 1
        waited=$((waited + 1))
      done
      if [ -n "$locked" ]; then
        echo $$ > "$lock/pid"
        extract_appimage
        rm -rf "$lock"
      fi
    fi
  fi
  if [ -n "$stamp" ] && [ -f "$extracted" ] && [ -x "$extracted" ]; then
    if [ "$1" = "--runtime" ]; then
      printf 'bundled %s (extracted from %s)\\n' "$extracted" "$APPIMAGE_FILE"
      exit 0
    fi
    ELECTRON_RUN_AS_NODE=1 exec "$extracted" "$CLI_MODULE" "$@"
  fi
  appimage_status="could not be extracted to $APPIMAGE_CACHE"
fi
`
    : "";
  const appImageReport = appImage
    ? `  echo "  AppImage: $APPIMAGE_FILE ($appimage_status)"\n`
    : "";
  return `#!/bin/sh
# Controller CLI launcher, generated by Controller on every startup (issue #565).
# Local edits are overwritten. Run 'controller --runtime' to see which
# JavaScript runtime it uses.
CLI_MODULE=${shellQuote(options.cliModule)}
BUNDLED_RUNTIME=${shellQuote(options.bundledRuntime)}

if [ -f "$BUNDLED_RUNTIME" ] && [ -x "$BUNDLED_RUNTIME" ]; then
  if [ "$1" = "--runtime" ]; then
    printf 'bundled %s\\n' "$BUNDLED_RUNTIME"
    exit 0
  fi
  ELECTRON_RUN_AS_NODE=1 exec "$BUNDLED_RUNTIME" "$CLI_MODULE" "$@"
fi
${appImageBlock}
node_status="not found on PATH"
if command -v node >/dev/null 2>&1; then
  node_version=$(node -p 'process.versions.node' 2>/dev/null)
  node_major=\${node_version%%.*}
  case "$node_major" in
    ''|*[!0-9]*) node_status="found at $(command -v node) but did not report a version" ;;
    *)
      if [ "$node_major" -ge ${min} ]; then
        if [ "$1" = "--runtime" ]; then
          printf 'node %s v%s\\n' "$(command -v node)" "$node_version"
          exit 0
        fi
        exec node "$CLI_MODULE" "$@"
      fi
      node_status="v$node_version at $(command -v node) is older than the required v${min}"
      ;;
  esac
fi

{
  echo "Error: the Controller CLI could not find a JavaScript runtime."
  echo "  Bundled runtime: $BUNDLED_RUNTIME (missing; was Controller moved, updated, or uninstalled?)"
${appImageReport}  echo "  node: $node_status"
  echo "Fix: open Controller once from its current location so it rewrites this launcher,"
  echo "or install Node.js ${min} or newer and make sure node is on PATH."
} >&2
exit 127
`;
}

/** `controller-browser` is a deprecated alias that forwards to `controller browser`. */
export function renderControllerBrowserAlias(controllerLauncher: string): string {
  return `#!/bin/sh
# Deprecated alias for \`controller browser\` (issue #109), generated by Controller.
exec ${shellQuote(controllerLauncher)} browser "$@"
`;
}

/** Replace `dest` atomically so an agent running the CLI never sees a half-written file. */
async function writeFileAtomic(dest: string, content: string | Buffer, mode: number): Promise<void> {
  const temp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(temp, content, { mode });
    await fs.chmod(temp, mode);
    await fs.rename(temp, dest);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Install the unified CLI to its stable path and publish the server URL.
 * Idempotent; safe on every startup.
 *
 * The CLI module lands at `<bin>/controller.mjs` (an explicit ES module, so
 * it never depends on Node's syntax detection) next to the `sh` launcher at
 * `<bin>/controller` that agents invoke, plus the `controller-browser` alias.
 * The module stays in `bin/` because the CLI resolves its runtime file as a
 * sibling of its own directory.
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
  // Resolve symlinks (macOS `/var` → `/private/var`, a symlinked home) so the
  // path the launcher passes matches `import.meta.url`, which the CLI compares
  // against `argv[1]` to decide whether it is the entry point.
  const realBinDir = await fs.realpath(binDir);
  const cliModule = path.join(realBinDir, "controller.mjs");
  const launcher = path.join(realBinDir, "controller");

  await writeFileAtomic(cliModule, await fs.readFile(path.join(cliSourceDir(), "controller")), 0o644);
  await writeFileAtomic(
    launcher,
    renderControllerCliLauncher({ cliModule, ...controllerCliRuntimeSources() }),
    0o755
  );
  await writeFileAtomic(path.join(realBinDir, "controller-browser"), renderControllerBrowserAlias(launcher), 0o755);

  // Best-effort: remove the `~/.local/bin/controller` workaround the issue
  // originally documented. Only targets symlinks/files whose `realpath` lands
  // inside our own bundle, so a user-authored binary named `controller` is
  // left strictly alone.
  await removeLegacyControllerSymlinks().catch(() => {});

  await writeControllerRuntimeFile(serverPort());
}

export interface ControllerCliCheck {
  ok: boolean;
  checkedAt: string;
  launcher: string;
  /** PATH the check ran with: what a GUI-launched app inherits. */
  path: string;
  /** `bundled <path>` or `node <path> v<version>`, as printed by `controller --runtime`. */
  runtime?: string;
  error?: string;
  remediation?: string;
}

function controllerCliCheckFile(): string {
  return path.join(controllerCliRoot(), "controller-cli-check.json");
}

/**
 * Startup self-check (issue #565): run the installed launcher the way a
 * GUI-launched agent would — system-only PATH, no `CONTROLLER_*` env — and
 * confirm it finds a runtime and loads the CLI. The result is logged and
 * written to `<home>/controller-cli-check.json` so a failure is diagnosable
 * after the fact. Never throws.
 */
export async function checkInstalledControllerCli(
  options: { timeoutMs?: number } = {}
): Promise<ControllerCliCheck> {
  const launcher = controllerCliInstalledPath();
  const env: Record<string, string> = { PATH: GUI_SYSTEM_PATH };
  if (process.env.HOME) env.HOME = process.env.HOME;
  const run = (args: string[]) =>
    execFileAsync(launcher, args, { env, timeout: options.timeoutMs ?? 15_000, encoding: "utf-8" });
  const result: ControllerCliCheck = {
    ok: false,
    checkedAt: new Date().toISOString(),
    launcher,
    path: GUI_SYSTEM_PATH,
  };
  try {
    result.runtime = (await run(["--runtime"])).stdout.trim();
    const help = await run(["--help"]);
    if (!help.stdout.startsWith("Usage:")) {
      throw new Error(`unexpected \`controller --help\` output: ${help.stdout.slice(0, 200)}`);
    }
    result.ok = true;
  } catch (error) {
    const failure = error as { stderr?: string; message?: string };
    result.error = (failure.stderr?.trim() || failure.message || String(error)).slice(0, 2000);
    result.remediation =
      `Agents cannot run ${launcher}. Reopen Controller from its installed location so it ` +
      `rewrites the launcher, or install Node.js ${CONTROLLER_CLI_MIN_NODE_MAJOR}+ so \`node\` is ` +
      `on PATH. See "The controller CLI runtime" in the Installation docs.`;
  }
  await fs
    .writeFile(controllerCliCheckFile(), `${JSON.stringify(result, null, 2)}\n`, "utf-8")
    .catch(() => {});
  return result;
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
