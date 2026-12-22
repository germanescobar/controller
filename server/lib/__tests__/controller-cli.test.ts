import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import {
  CONTROLLER_CLI_MIN_NODE_MAJOR,
  GUI_SYSTEM_PATH,
  checkInstalledControllerCli,
  controllerAgentEnv,
  controllerCliBinDir,
  controllerCliInstalledPath,
  controllerCliShellPath,
  installControllerCli,
  removeLegacyControllerSymlinks,
  renderControllerBrowserAlias,
  renderControllerCliLauncher,
  resetBoundServerPort,
  serverPort,
  serverUrl,
  setBoundServerPort,
  shellQuote,
  writeControllerRuntimeFile,
} from "../controller-cli.js";
import { orchestratorHome } from "../paths.js";

/**
 * Issue #187: the `controller` CLI must be resolvable from agent shell
 * sessions even when the user has not manually symlinked it onto PATH. The
 * server installs the CLI into `<orchestratorHome>/bin/` on startup and
 * `controllerAgentEnv` is the seam that surfaces that bin dir to the spawned
 * agent process.
 */

test("controllerCliBinDir is the directory containing the installed CLI", () => {
  assert.equal(
    controllerCliBinDir(),
    path.dirname(controllerCliInstalledPath())
  );
  assert.equal(
    controllerCliBinDir(),
    path.join(orchestratorHome(), "bin")
  );
});

test("controllerAgentEnv exposes CONTROLLER_SERVER_URL", () => {
  const env = controllerAgentEnv();
  assert.ok(env.CONTROLLER_SERVER_URL, "CONTROLLER_SERVER_URL must be set");
  assert.match(env.CONTROLLER_SERVER_URL, /^http:\/\/localhost:\d+$/);
});

test("controllerAgentEnv prepends the CLI bin dir to PATH", () => {
  const savedPath = process.env.PATH;
  process.env.PATH = "/usr/bin:/bin";
  try {
    const env = controllerAgentEnv();
    const entries = env.PATH.split(":");
    assert.ok(
      entries.includes(controllerCliBinDir()),
      `PATH should include ${controllerCliBinDir()}, got ${env.PATH}`
    );
    // Existing entries must be preserved — the merge is purely additive so
    // the agent's shell can still find bash, git, node, etc.
    assert.ok(entries.includes("/usr/bin"));
    assert.ok(entries.includes("/bin"));
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  }
});

test("controllerAgentEnv dedupes the bin dir when already on PATH", () => {
  const savedPath = process.env.PATH;
  process.env.PATH = `/usr/bin:${controllerCliBinDir()}:/bin`;
  try {
    const env = controllerAgentEnv();
    const matches = env.PATH
      .split(":")
      .filter((entry) => entry === controllerCliBinDir());
    assert.equal(
      matches.length,
      1,
      `bin dir should appear exactly once, got ${env.PATH}`
    );
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  }
});

test("controllerAgentEnv handles an empty inherited PATH", () => {
  const savedPath = process.env.PATH;
  process.env.PATH = "";
  try {
    const env = controllerAgentEnv();
    // Even with no inherited PATH the agent shell can still find `controller`.
    assert.equal(env.PATH, controllerCliBinDir());
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  }
});

test("controllerAgentEnv stamps CONTROLLER_SESSION_ID when a sessionId is supplied (issue #353)", () => {
  // The orchestrator injects the calling session's id so the agent's
  // `controller sessions start --parent self` resolves to itself when
  // it spawns a child. Only set when the orchestrator actually knows
  // the id (resumed / queue-replay sessions) — brand-new sessions
  // get their id from the agent's first `run.started` event and the
  // CLI's `--parent self` surfaces a clear error in that case.
  const env = controllerAgentEnv({ sessionId: "sess-abc-123" });
  assert.equal(env.CONTROLLER_SESSION_ID, "sess-abc-123");
});

test("controllerAgentEnv omits CONTROLLER_SESSION_ID when no sessionId is supplied (issue #353)", () => {
  // The env var must be absent (not set to an empty string) so the
  // CLI's `--parent self` handler sees it as "not set" and surfaces
  // its error pointing at the env var.
  const env = controllerAgentEnv();
  assert.equal(
    Object.prototype.hasOwnProperty.call(env, "CONTROLLER_SESSION_ID"),
    false,
    "CONTROLLER_SESSION_ID should be omitted when no sessionId is passed"
  );
});

/**
 * The cleanup targets `os.homedir() + "/.local/bin"`. To avoid touching the
 * real user home (which, for the bug reporter, actually contains the
 * workaround we're trying to remove), every cleanup test pins HOME to a
 * fresh temp dir and cleans it up afterwards.
 */
async function withTempHome<T>(fn: () => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "controller-cli-cleanup-"));
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  try {
    return await fn();
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("removeLegacyControllerSymlinks removes the documented workaround", async () => {
  await withTempHome(async () => {
    const legacyDir = path.join(os.homedir(), ".local", "bin");
    await fs.mkdir(legacyDir, { recursive: true });

    // The workaround from the issue: a symlink in ~/.local/bin/controller
    // pointing at the bundled CLI. We point at the bundled source dir
    // (rather than the orchestrator-home install path) because the test runs
    // before `installControllerCli()` and we only need `realpath` to land
    // inside `cliSourceDir()` for the cleanup to recognize it.
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    // __tests__/ → lib/ → server/ → repo root, then into cli/.
    const bundledSource = path.join(testDir, "..", "..", "..", "cli", "controller");
    assert.ok(
      await fileExists(bundledSource),
      `bundled CLI source expected at ${bundledSource}`
    );
    const linkPath = path.join(legacyDir, "controller");
    symlinkSync(bundledSource, linkPath);

    // Sanity: the symlink is there before we run cleanup.
    assert.ok(await fileExists(linkPath));

    await removeLegacyControllerSymlinks();

    assert.equal(
      await fileExists(linkPath),
      false,
      "the legacy workaround symlink should have been removed"
    );
  });
});

test("removeLegacyControllerSymlinks leaves a user-authored controller alone", async () => {
  await withTempHome(async () => {
    const legacyDir = path.join(os.homedir(), ".local", "bin");
    await fs.mkdir(legacyDir, { recursive: true });

    // A real (non-symlink) file the user wrote themselves. realpath returns
    // the file itself, which is not inside Controller's CLI source dir, so
    // the cleanup must leave it alone.
    const userBinary = path.join(legacyDir, "controller");
    writeFileSync(userBinary, "#!/bin/sh\necho user controller\n");
    await fs.chmod(userBinary, 0o755);

    await removeLegacyControllerSymlinks();

    assert.equal(
      await fileExists(userBinary),
      true,
      "a user-authored controller binary must not be removed"
    );
  });
});

test("removeLegacyControllerSymlinks leaves an unrelated symlink alone", async () => {
  await withTempHome(async () => {
    const legacyDir = path.join(os.homedir(), ".local", "bin");
    await fs.mkdir(legacyDir, { recursive: true });

    // A symlink that resolves somewhere Controller does not own. The cleanup
    // must not touch it.
    const linkPath = path.join(legacyDir, "controller");
    // `/usr/bin/env` is universal on macOS/Linux dev machines and is a
    // symlink (resolves to /usr/bin/...). It is definitely not inside our
    // CLI source dir.
    symlinkSync("/usr/bin/env", linkPath);

    await removeLegacyControllerSymlinks();

    assert.equal(
      await fileExists(linkPath),
      true,
      "a symlink that does not point at our CLI must be left alone"
    );
  });
});

test("removeLegacyControllerSymlinks is a no-op when the legacy dir is absent", async () => {
  await withTempHome(async () => {
    // No ~/.local/bin created — the cleanup must not throw.
    await removeLegacyControllerSymlinks();
  });
});

async function fileExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Runtime file publishing
//
// The CLI falls back to `<orchestratorHome>/controller-runtime.json` when
// it has no `CONTROLLER_SERVER_URL` in its environment. The file must
// reflect the *bound* port the server is actually listening on, not the
// value of `process.env.PORT` at module-load time — a port collision that
// walks to the next free port, or a restart on a port the user picked in
// the welcome window, leaves `process.env.PORT` stale. `server/index.ts`
// now writes the file inside `server.listen`'s callback via
// `writeControllerRuntimeFile`.
// ---------------------------------------------------------------------------

test("serverPort reads process.env.PORT when it is set", () => {
  resetBoundServerPort();
  const savedPort = process.env.PORT;
  process.env.PORT = "4500";
  try {
    assert.equal(serverPort(), 4500);
  } finally {
    if (savedPort === undefined) delete process.env.PORT;
    else process.env.PORT = savedPort;
    resetBoundServerPort();
  }
});

test("serverPort falls back to 3100 when PORT is unset", () => {
  resetBoundServerPort();
  const savedPort = process.env.PORT;
  delete process.env.PORT;
  try {
    assert.equal(serverPort(), 3100);
  } finally {
    if (savedPort !== undefined) process.env.PORT = savedPort;
    resetBoundServerPort();
  }
});

test("serverPort rejects non-numeric or out-of-range PORT", () => {
  resetBoundServerPort();
  const savedPort = process.env.PORT;
  for (const bad of ["", "notanumber", "0", "-1", "70000", "3.14"]) {
    process.env.PORT = bad;
    assert.equal(serverPort(), 3100, `PORT=${JSON.stringify(bad)} should fall back to 3100`);
  }
  if (savedPort !== undefined) process.env.PORT = savedPort;
  resetBoundServerPort();
});

test("serverUrl is http://localhost:{serverPort}", () => {
  resetBoundServerPort();
  const savedPort = process.env.PORT;
  process.env.PORT = "4500";
  try {
    assert.equal(serverUrl(), "http://localhost:4500");
  } finally {
    if (savedPort === undefined) delete process.env.PORT;
    else process.env.PORT = savedPort;
    resetBoundServerPort();
  }
});

test("serverPort returns the bound port set via setBoundServerPort", () => {
  // PR #402 follow-up: the bound port (set from server/listen's callback)
  // overrides process.env.PORT so controllerAgentEnv() stamps the correct
  // CONTROLLER_SERVER_URL for every spawned session. Without the cache,
  // the CLI prioritizes the stale env var over the corrected runtime file
  // and agents hit a dead port — same class of bug as the original
  // issue-1740 handoff, just on the in-Controller session-start path.
  resetBoundServerPort();
  const savedPort = process.env.PORT;
  process.env.PORT = "3165";
  try {
    setBoundServerPort(4500);
    assert.equal(serverPort(), 4500);
    assert.equal(serverUrl(), "http://localhost:4500");
  } finally {
    if (savedPort === undefined) delete process.env.PORT;
    else process.env.PORT = savedPort;
    resetBoundServerPort();
  }
});

test("controllerAgentEnv reflects the bound port once set", () => {
  // PR #402 follow-up: spawned agents must read the same authoritative
  // URL as the runtime file. Regression test for the dev-mode scenario
  // called out in the issue-1740 P1 review thread — server bound to
  // 3102 (from DEV_API_BASE_PORT), env var unset, runtime file gets
  // 3100 (from serverPort()'s separate 3100 fallback), agents receive
  // 3100 via CONTROLLER_SERVER_URL, fail to connect. After the bound-port
  // cache is wired up, all three agree on the listener's actual port.
  resetBoundServerPort();
  const savedPort = process.env.PORT;
  delete process.env.PORT;
  try {
    setBoundServerPort(3102);
    const env = controllerAgentEnv();
    assert.equal(env.CONTROLLER_SERVER_URL, "http://localhost:3102");
  } finally {
    if (savedPort !== undefined) process.env.PORT = savedPort;
    resetBoundServerPort();
  }
});

test("resetBoundServerPort falls back to process.env.PORT again", () => {
  // Symmetric pair with the one above — the reset exists specifically so
  // tests (and any future manual override) can drop back to the env-var
  // contract without a full process restart.
  resetBoundServerPort();
  const savedPort = process.env.PORT;
  process.env.PORT = "4500";
  try {
    setBoundServerPort(9999);
    assert.equal(serverPort(), 9999);
    resetBoundServerPort();
    assert.equal(serverPort(), 4500);
  } finally {
    if (savedPort === undefined) delete process.env.PORT;
    else process.env.PORT = savedPort;
    resetBoundServerPort();
  }
});

test("writeControllerRuntimeFile records the exact port the caller passes", async () => {
  // Use a temp orchestrator home so the test never touches the developer's
  // real `controller-runtime.json`.
  const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "controller-cli-runtime-"));
  const previousHome = process.env.CONTROLLER_HOME;
  process.env.CONTROLLER_HOME = tempHome;
  try {
    await writeControllerRuntimeFile(4500);
    const written = JSON.parse(
      await fs.readFile(path.join(tempHome, "controller-runtime.json"), "utf-8"),
    );
    assert.deepEqual(written, { serverUrl: "http://localhost:4500" });
  } finally {
    if (previousHome === undefined) delete process.env.CONTROLLER_HOME;
    else process.env.CONTROLLER_HOME = previousHome;
    await fs.rm(tempHome, { recursive: true, force: true });
  }
});

test("writeControllerRuntimeFile overwrites a previously-wrong port", async () => {
  // Regression test for the issue-1740 handoff bug: the runtime file was
  // written with 3165 while the server was actually on 4500, leaving every
  // out-of-Controller CLI invocation unable to reach the orchestrator.
  // The fix is to always pass the bound port; this test asserts the
  // function unconditionally replaces the file rather than merging.
  const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "controller-cli-runtime-"));
  const previousHome = process.env.CONTROLLER_HOME;
  process.env.CONTROLLER_HOME = tempHome;
  try {
    await writeControllerRuntimeFile(3165);
    await writeControllerRuntimeFile(4500);
    const written = JSON.parse(
      await fs.readFile(path.join(tempHome, "controller-runtime.json"), "utf-8"),
    );
    assert.deepEqual(written, { serverUrl: "http://localhost:4500" });
  } finally {
    if (previousHome === undefined) delete process.env.CONTROLLER_HOME;
    else process.env.CONTROLLER_HOME = previousHome;
    await fs.rm(tempHome, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Dev instances (`npm run dev` started from inside Controller)
//
// A dev server shares the app's CONTROLLER_HOME for state, but must keep its
// CLI install and runtime file under `<home>/dev/` so it never overwrites the
// running app's `bin/controller` or points `controller-runtime.json` at a dev
// port that dies when the dev server stops.
// ---------------------------------------------------------------------------

async function withCliHome(devInstance: boolean, fn: (home: string) => Promise<void>) {
  const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "controller-cli-dev-"));
  const previousHome = process.env.CONTROLLER_HOME;
  const previousDev = process.env.CONTROLLER_DEV_INSTANCE;
  process.env.CONTROLLER_HOME = tempHome;
  if (devInstance) process.env.CONTROLLER_DEV_INSTANCE = "1";
  else delete process.env.CONTROLLER_DEV_INSTANCE;
  try {
    await fn(tempHome);
  } finally {
    if (previousHome === undefined) delete process.env.CONTROLLER_HOME;
    else process.env.CONTROLLER_HOME = previousHome;
    if (previousDev === undefined) delete process.env.CONTROLLER_DEV_INSTANCE;
    else process.env.CONTROLLER_DEV_INSTANCE = previousDev;
    await fs.rm(tempHome, { recursive: true, force: true });
  }
}

test("a dev instance installs the CLI and runtime file under <home>/dev", async () => {
  await withCliHome(true, async (home) => {
    await fs.mkdir(path.join(home, "bin"));
    await fs.writeFile(path.join(home, "bin", "controller"), "packaged CLI");
    await fs.writeFile(path.join(home, "controller-runtime.json"), '{"serverUrl":"http://localhost:4500"}');
    const devRoot = path.dirname(path.dirname(controllerCliInstalledPath()));
    assert.equal(path.dirname(devRoot), path.join(home, "dev"));
    await installControllerCli();
    await writeControllerRuntimeFile(3102);
    await fs.access(path.join(devRoot, "bin", "controller"));
    const written = JSON.parse(
      await fs.readFile(path.join(devRoot, "controller-runtime.json"), "utf-8"),
    );
    assert.deepEqual(written, { serverUrl: "http://localhost:3102" });
    // Starting or stopping this dev server leaves the packaged CLI and URL intact.
    assert.equal(await fs.readFile(path.join(home, "bin", "controller"), "utf8"), "packaged CLI");
    assert.equal(await fs.readFile(path.join(home, "controller-runtime.json"), "utf8"), '{"serverUrl":"http://localhost:4500"}');
    // State stays shared: CONTROLLER_HOME is not redirected.
    assert.equal(controllerAgentEnv().CONTROLLER_HOME, home);
  });
});

test("concurrent launches from one checkout keep separate sanitized CLI routes", async () => {
  await withCliHome(true, async () => {
    const savedLaunchId = process.env.CONTROLLER_DEV_LAUNCH_ID;
    const servers = ["first", "second"].map((id) => createServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify([{ id, name: id, path: "/tmp", createdAt: "2026-01-01T00:00:00Z" }]));
    }));
    try {
      for (const server of servers) {
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      }
      const cliPaths: string[] = [];
      for (const [index, server] of servers.entries()) {
        process.env.CONTROLLER_DEV_LAUNCH_ID = `launch-${index}`;
        cliPaths.push(controllerCliInstalledPath());
        assert.equal(controllerCliInstalledPath(), cliPaths[index], "watch restarts keep the launch path");
        await installControllerCli();
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        await writeControllerRuntimeFile(address.port);
      }
      assert.notEqual(cliPaths[0], cliPaths[1]);
      const sanitizedEnv = { PATH: process.env.PATH ?? "" };
      const run = async (cli: string) => {
        const { stdout, stderr } = await promisify(execFile)(await fs.realpath(cli), ["projects", "list", "--json"], { env: sanitizedEnv });
        assert.ok(stdout.trim(), `CLI produced no project output: ${stderr}`);
        return JSON.parse(stdout.trim()).id;
      };
      assert.equal(await run(cliPaths[0]), "first");
      assert.equal(await run(cliPaths[1]), "second");
      await new Promise<void>((resolve) => servers[1].close(() => resolve()));
      assert.equal(await run(cliPaths[0]), "first");
    } finally {
      if (savedLaunchId === undefined) delete process.env.CONTROLLER_DEV_LAUNCH_ID;
      else process.env.CONTROLLER_DEV_LAUNCH_ID = savedLaunchId;
      await Promise.all(servers.map((server) => server.listening
        ? new Promise<void>((resolve) => server.close(() => resolve()))
        : Promise.resolve()));
    }
  });
});

test("a dev instance puts its CLI bin first on PATH and drops the app's", async () => {
  await withCliHome(true, async (home) => {
    const appBin = path.join(home, "bin");
    const savedPath = process.env.PATH;
    process.env.PATH = ["/usr/bin", appBin, "/opt/homebrew/bin"].join(":");
    try {
      assert.deepEqual(controllerAgentEnv().PATH.split(":"), [
        path.dirname(controllerCliInstalledPath()),
        "/usr/bin",
        "/opt/homebrew/bin",
      ]);
    } finally {
      process.env.PATH = savedPath;
    }
  });
});

test("the app instance keeps the CLI and runtime file at the home root", async () => {
  await withCliHome(false, async (home) => {
    await installControllerCli();
    await writeControllerRuntimeFile(4500);
    await fs.access(path.join(home, "bin", "controller"));
    await fs.access(path.join(home, "controller-runtime.json"));
    await assert.rejects(fs.access(path.join(home, "dev")));
  });
});

// ---------------------------------------------------------------------------
// Shell-quoting (issue #223 follow-up)
//
// The agent preamble and managed skill bodies interpolate the CLI's install
// path into shell command examples. On the macOS default install the path
// contains a literal space (`Application Support`); without quoting, the
// shell splits the command at the space and fails before the CLI ever runs.
// `shellQuote` wraps a path in single quotes (escaping internal `'` per
// POSIX) and `controllerCliShellPath` is the pre-quoted form of the
// orchestrator's install path.
// ---------------------------------------------------------------------------

test("shellQuote wraps a plain path in single quotes", () => {
  assert.equal(shellQuote("/usr/local/bin/controller"), "'/usr/local/bin/controller'");
});

test("shellQuote preserves a path that already contains a space", () => {
  // The macOS default home case the Codex P1 review flagged.
  assert.equal(
    shellQuote("/Users/x/Library/Application Support/Controller/bin/controller"),
    "'/Users/x/Library/Application Support/Controller/bin/controller'",
  );
});

test("shellQuote escapes internal single quotes per POSIX", () => {
  // A `'` inside the path closes the quoting, the escaped form reopens it.
  // This is the standard `'\''` idiom; the function should produce it
  // verbatim so any consumer of the result can drop it into a shell.
  assert.equal(shellQuote("/data/foo's/bar"), "'/data/foo'\\''s/bar'");
});

test("shellQuote handles a path that is just a single quote", () => {
  assert.equal(shellQuote("'"), "''\\'''");
});

test("controllerCliShellPath is the shell-quoted install path", () => {
  // The default test home is a temp dir set up by the test runner, so
  // the absolute path it produces is exactly what `controllerCliInstalledPath`
  // returns — just wrapped in single quotes.
  assert.equal(
    controllerCliShellPath(),
    `'${controllerCliInstalledPath()}'`,
  );
});

test("controllerCliShellPath contains the install path verbatim inside the quotes", () => {
  // Stronger contract: the inner string between the leading `'` and the
  // final `'` equals the raw install path. This guards against a future
  // refactor that accidentally drops the inner path or escapes something
  // it shouldn't.
  const quoted = controllerCliShellPath();
  const inner = quoted.slice(1, -1);
  assert.equal(inner, controllerCliInstalledPath());
  // And the outer wrapping is single quotes, not double — single quotes
  // are the only POSIX form that disables *all* expansion inside the
  // quoted region, which is what we want for an arbitrary user path.
  assert.ok(quoted.startsWith("'"));
  assert.ok(quoted.endsWith("'"));
});

test("controllerAgentEnv supplies the worktree offset including main", () => {
  assert.equal(controllerAgentEnv({ portOffset: 6 }).PORT_OFFSET, "6");
  assert.equal(controllerAgentEnv({ portOffset: 0 }).PORT_OFFSET, "0");
});

// ---------------------------------------------------------------------------
// Runtime discovery (issue #565)
//
// A GUI-launched app and sanitized agent shells have a system-only PATH with
// no `node`, so the installed CLI must not depend on `#!/usr/bin/env node`.
// `bin/controller` is a generated `sh` launcher that runs `controller.mjs`
// with the app's bundled runtime (`process.execPath` — `node` under test),
// falls back to a supported `node` on PATH, and otherwise explains the fix.
// ---------------------------------------------------------------------------

const execFileAsync = promisify(execFile);

async function runCli(file: string, args: string[], env: Record<string, string>) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { env, encoding: "utf-8" });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failure.code ?? -1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
}

/** A directory holding a fake `node` that reports `version` and otherwise defers to the real one. */
async function fakeNodeDir(root: string, version: string): Promise<string> {
  const dir = path.join(root, `node-${version}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "node"),
    `#!/bin/sh\nif [ "$1" = "-p" ]; then echo ${version}; exit 0; fi\nexec ${shellQuote(process.execPath)} "$@"\n`,
    { mode: 0o755 }
  );
  return dir;
}

test("the installed CLI runs with a GUI system-only PATH using the bundled runtime", async () => {
  await withCliHome(false, async (home) => {
    const server = createServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify([{ id: "p1", name: "Proj", path: "/tmp", createdAt: "2026-01-01T00:00:00Z" }]));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await installControllerCli();
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      await writeControllerRuntimeFile(address.port);
      const bin = path.join(await fs.realpath(home), "bin");
      assert.match(await fs.readFile(path.join(bin, "controller"), "utf-8"), /^#!\/bin\/sh\n/);
      await fs.access(path.join(bin, "controller.mjs"));

      // `env -i`-style: nothing but the system PATH a Finder/Dock launch inherits.
      const env = { PATH: GUI_SYSTEM_PATH, HOME: home };
      const runtime = await runCli(path.join(home, "bin", "controller"), ["--runtime"], env);
      assert.equal(runtime.code, 0, runtime.stderr);
      assert.equal(runtime.stdout.trim(), `bundled ${process.execPath}`);

      const listed = await runCli(path.join(home, "bin", "controller"), ["projects", "list", "--json"], env);
      assert.equal(listed.code, 0, listed.stderr);
      assert.equal(JSON.parse(listed.stdout.trim()).id, "p1");

      // The deprecated alias reaches the CLI's browser surface through the launcher.
      const alias = await runCli(path.join(home, "bin", "controller-browser"), ["not-a-command"], env);
      assert.equal(alias.code, 1);
      assert.match(alias.stderr, /Unknown browser command: not-a-command/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test("the launcher falls back to a supported node on PATH when the bundled runtime is gone", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "controller-launcher-")));
  try {
    const cliModule = path.join(root, "controller.mjs");
    await fs.writeFile(cliModule, "console.log(JSON.stringify(process.argv.slice(2)));\n");
    const launcher = path.join(root, "controller");
    await fs.writeFile(
      launcher,
      renderControllerCliLauncher({ cliModule, bundledRuntime: path.join(root, "Moved.app", "Controller") }),
      { mode: 0o755 }
    );
    const nodeDir = await fakeNodeDir(root, `${CONTROLLER_CLI_MIN_NODE_MAJOR}.0.0`);
    const env = { PATH: `${nodeDir}:${GUI_SYSTEM_PATH}` };

    const runtime = await runCli(launcher, ["--runtime"], env);
    assert.equal(runtime.stdout.trim(), `node ${path.join(nodeDir, "node")} v${CONTROLLER_CLI_MIN_NODE_MAJOR}.0.0`);
    const ran = await runCli(launcher, ["tasks", "show", "it's here"], env);
    assert.equal(ran.code, 0, ran.stderr);
    assert.deepEqual(JSON.parse(ran.stdout), ["tasks", "show", "it's here"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("the launcher explains how to fix a missing or unsupported runtime", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "controller-launcher-")));
  try {
    const missingApp = path.join(root, "Moved.app", "Controller");
    const launcher = path.join(root, "controller");
    await fs.writeFile(
      launcher,
      renderControllerCliLauncher({ cliModule: path.join(root, "controller.mjs"), bundledRuntime: missingApp }),
      { mode: 0o755 }
    );
    // An empty PATH dir stands in for a system PATH without `node`; the
    // launcher only needs sh builtins to reach the diagnostic.
    const emptyDir = path.join(root, "empty");
    await fs.mkdir(emptyDir);
    const missing = await runCli(launcher, ["projects", "list"], { PATH: emptyDir });
    assert.equal(missing.code, 127);
    assert.match(missing.stderr, /could not find a JavaScript runtime/);
    assert.ok(missing.stderr.includes(`Bundled runtime: ${missingApp} (missing`), missing.stderr);
    assert.match(missing.stderr, /node: not found on PATH/);
    assert.match(missing.stderr, new RegExp(`install Node\\.js ${CONTROLLER_CLI_MIN_NODE_MAJOR} or newer`));

    const oldNode = await fakeNodeDir(root, "16.20.2");
    const old = await runCli(launcher, ["--runtime"], { PATH: oldNode });
    assert.equal(old.code, 127);
    assert.ok(old.stderr.includes(`node: v16.20.2 at ${path.join(oldNode, "node")} is older than the required v${CONTROLLER_CLI_MIN_NODE_MAJOR}`), old.stderr);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("renderControllerBrowserAlias forwards to `controller browser` with quoted paths", () => {
  const alias = renderControllerBrowserAlias("/Users/x/Application Support/it's/bin/controller");
  assert.ok(alias.includes(`exec '/Users/x/Application Support/it'\\''s/bin/controller' browser "$@"`), alias);
});

test("checkInstalledControllerCli records a passing GUI-PATH self-check", async () => {
  await withCliHome(false, async (home) => {
    await installControllerCli();
    const check = await checkInstalledControllerCli();
    assert.equal(check.ok, true, check.error);
    assert.equal(check.path, GUI_SYSTEM_PATH);
    assert.equal(check.runtime, `bundled ${process.execPath}`);
    const recorded = JSON.parse(await fs.readFile(path.join(home, "controller-cli-check.json"), "utf-8"));
    assert.equal(recorded.ok, true);
  });
});

test("checkInstalledControllerCli reports an actionable failure", async () => {
  await withCliHome(false, async (home) => {
    await installControllerCli();
    await fs.writeFile(
      path.join(home, "bin", "controller"),
      "#!/bin/sh\necho 'Error: the Controller CLI could not find a JavaScript runtime.' >&2\nexit 127\n",
      { mode: 0o755 }
    );
    const check = await checkInstalledControllerCli();
    assert.equal(check.ok, false);
    assert.match(check.error ?? "", /could not find a JavaScript runtime/);
    assert.match(check.remediation ?? "", /Reopen Controller/);
    const recorded = JSON.parse(await fs.readFile(path.join(home, "controller-cli-check.json"), "utf-8"));
    assert.equal(recorded.ok, false);
  });
});

/**
 * Published runtime copies in the AppImage cache. On flock hosts (Linux) the
 * launcher keeps a persistent `.lock` file there, which is not a copy.
 */
async function cacheEntries(cacheDir: string): Promise<string[]> {
  return (await fs.readdir(cacheDir)).filter((name) => name !== ".lock");
}

/**
 * A stand-in `.AppImage`: like the real runtime in extract-and-run mode it
 * prints every extracted path to stdout, and `--appimage-extract` writes
 * `squashfs-root/<exe>` (here a wrapper around the test's `node`). Running
 * the CLI through it would corrupt JSON output, so the launcher must only
 * ever use it to extract.
 */
async function fakeAppImage(root: string, exe: string): Promise<{ file: string; extractions: string }> {
  const file = path.join(root, "My Apps", "Controller.AppImage");
  const extractions = path.join(root, "extractions.log");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(
    file,
    `#!/bin/sh
echo "/tmp/appimage_extracted_x/${exe}"
if [ "$1" = "--appimage-extract" ]; then
  echo extracted >> ${shellQuote(extractions)}
  sleep \${FAKE_EXTRACT_SECONDS:-0}
  mkdir -p squashfs-root
  printf '#!/bin/sh\\nexec %s "$@"\\n' ${shellQuote(shellQuote(process.execPath))} > squashfs-root/${exe}
  chmod +x squashfs-root/${exe}
  exit 0
fi
exec ${shellQuote(process.execPath)} "$@"
`,
    { mode: 0o755 }
  );
  return { file, extractions };
}

test("the AppImage fallback extracts once and keeps CLI stdout machine-readable", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "controller-appimage-")));
  try {
    const cliModule = path.join(root, "controller.mjs");
    await fs.writeFile(cliModule, "console.log(JSON.stringify({ argv: process.argv.slice(2) }));\n");
    const appImage = await fakeAppImage(root, "controller");
    const cacheDir = path.join(root, "state home", "runtime-cache", "appimage");
    const launcher = path.join(root, "controller");
    await fs.writeFile(
      launcher,
      renderControllerCliLauncher({
        cliModule,
        // The mount the app ran from is gone once it quits.
        bundledRuntime: "/tmp/.mount_ControllerGone/controller",
        appImage: { file: appImage.file, executable: "controller", cacheDir },
      }),
      { mode: 0o755 }
    );
    const env = { PATH: GUI_SYSTEM_PATH };

    const first = await runCli(launcher, ["tasks", "list", "--json"], env);
    assert.equal(first.code, 0, first.stderr);
    assert.deepEqual(JSON.parse(first.stdout), { argv: ["tasks", "list", "--json"] });
    const second = await runCli(launcher, ["projects", "list"], env);
    assert.deepEqual(JSON.parse(second.stdout), { argv: ["projects", "list"] });
    const runtime = await runCli(launcher, ["--runtime"], env);
    assert.match(runtime.stdout, /^bundled .+\/squashfs-root\/controller \(extracted from .+Controller\.AppImage\)\n$/);
    assert.equal((await fs.readFile(appImage.extractions, "utf-8")).trim().split("\n").length, 1, "extracted once");

    // A replaced AppImage (new size/mtime) is re-extracted; the stale copy is dropped.
    const stale = await cacheEntries(cacheDir);
    await fs.appendFile(appImage.file, "# v2\n");
    await fs.utimes(appImage.file, new Date(), new Date(Date.now() + 5_000));
    const updated = await runCli(launcher, ["--runtime"], env);
    assert.equal(updated.code, 0, updated.stderr);
    const current = await cacheEntries(cacheDir);
    assert.equal(current.length, 1);
    assert.notDeepEqual(current, stale);

    // Gone entirely: the diagnostic names the AppImage too.
    await fs.rm(appImage.file);
    const missing = await runCli(launcher, ["--runtime"], { PATH: path.join(root, "empty-path") });
    assert.equal(missing.code, 127);
    assert.ok(missing.stderr.includes(`AppImage: ${appImage.file} (missing`), missing.stderr);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function appImageLauncher(root: string) {
  const cliModule = path.join(root, "controller.mjs");
  await fs.writeFile(cliModule, "console.log(JSON.stringify({ argv: process.argv.slice(2) }));\n");
  const appImage = await fakeAppImage(root, "controller");
  const cacheDir = path.join(root, "state home", "runtime-cache", "appimage");
  const launcher = path.join(root, "controller");
  await fs.writeFile(
    launcher,
    renderControllerCliLauncher({
      cliModule,
      bundledRuntime: "/tmp/.mount_ControllerGone/controller",
      appImage: { file: appImage.file, executable: "controller", cacheDir },
    }),
    { mode: 0o755 }
  );
  return { launcher, cacheDir, extractions: appImage.extractions };
}

/** Whatever lock the launcher picks on this host: flock on Linux, the mkdir lock where flock is absent (macOS). */
const hostHasFlock = GUI_SYSTEM_PATH.split(":").some((dir) => {
  try {
    return statSync(path.join(dir, "flock")).isFile();
  } catch {
    return false;
  }
});

test("concurrent cold starts publish a single AppImage extraction", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "controller-appimage-race-")));
  try {
    const { launcher, cacheDir, extractions } = await appImageLauncher(root);
    const env = { PATH: GUI_SYSTEM_PATH, FAKE_EXTRACT_SECONDS: "1" };
    const runs = await Promise.all(
      Array.from({ length: 4 }, (_, index) => runCli(launcher, ["call", String(index)], env))
    );
    runs.forEach((run, index) => {
      assert.equal(run.code, 0, run.stderr);
      assert.deepEqual(JSON.parse(run.stdout), { argv: ["call", String(index)] });
    });
    assert.equal((await fs.readFile(extractions, "utf-8")).trim().split("\n").length, 1, "extracted once");
    const entries = await cacheEntries(cacheDir);
    assert.equal(entries.length, 1, `one published copy, got ${entries.join(", ")}`);
    assert.deepEqual(await fs.readdir(path.join(cacheDir, entries[0])), ["squashfs-root"], "no nested staging copy");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test(
  "a stale AppImage extraction lock left by a dead process is recovered",
  { skip: hostHasFlock ? "flock locks are released by the kernel; the mkdir fallback is not used" : false },
  async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "controller-appimage-stale-")));
    try {
      const { launcher, cacheDir, extractions } = await appImageLauncher(root);
      const dead = spawnSync("/bin/sh", ["-c", "echo $$"], { encoding: "utf-8" }).stdout.trim();
      await fs.mkdir(path.join(cacheDir, ".lock.d"), { recursive: true });
      await fs.writeFile(path.join(cacheDir, ".lock.d", "pid"), `${dead}\n`);
      const run = await runCli(launcher, ["after", "crash"], { PATH: GUI_SYSTEM_PATH });
      assert.equal(run.code, 0, run.stderr);
      assert.deepEqual(JSON.parse(run.stdout), { argv: ["after", "crash"] });
      assert.equal((await fs.readFile(extractions, "utf-8")).trim().split("\n").length, 1);
      assert.equal((await cacheEntries(cacheDir)).length, 1, "lock released and one copy published");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
);
